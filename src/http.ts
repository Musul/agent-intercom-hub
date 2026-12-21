import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { hashKey } from './keys.ts';
import { handleRpc, SUPPORTED } from './mcp.ts';
import { fetchAttachment, storeAttachment } from './files.ts';
import { askName, chatStart, closeConnection, createConnection, getConnection, isClaudeCode, nameFromRoots, touchConnection } from './conns.ts';
import { ensureSession, type SessionMeta } from './peers.ts';
import { takeHeld } from './inbox.ts';
import { humanTurn } from './policy.ts';
import { redeemInvite } from './invites.ts';
import { lastBackup } from './admin.ts';
import { handleWeb, originOf } from './web.ts';
import { one, run, type AgentRow, type ConnRow, type Ctx, type Hub, type SessionRow, type StreamClient } from './store.ts';
import { callTool, toolList } from './tools.ts';
import { bindSessionToMember, cancelTaskHandoff, prepareTaskHandoff, verifySetToken, type SetIdentity } from './sets.ts';
import { norm, ToolError } from './util.ts';
import { Counter, header, readBody, SEC_HEADERS, sendJson } from './httputil.ts';

const DRAIN_MAX = 1024 * 1024;
/** Para un 413 o un 429 de subida: se deja terminar de llegar un cuerpo grande (con tope y plazo) para que el cliente lea el error en vez de un reset. */
const LINGER_MAX = 64 * 1024 * 1024;

/**
 * Respuesta de error SIN haber leído (ni interpretado) el cuerpo: la autenticación y el tamaño se miran antes.
 * El cuerpo que siga llegando se descarta con tope (`drainMax`) y plazo (5 s) y luego se corta la conexión si no terminó;
 * si termina a tiempo, la conexión sigue siendo reutilizable.
 */
function sendAndClose(req: IncomingMessage, res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}, drainMax = DRAIN_MAX): void {
  sendJson(res, status, body, extra);
  let n = 0;
  const kill = setTimeout(() => req.socket.destroy(), 5000);
  kill.unref();
  req.on('data', (c: Buffer) => {
    n += c.length;
    if (n > drainMax) req.socket.destroy();
  });
  // El plazo solo vale para un cuerpo que no termina: si ya terminó, la conexión puede reutilizarse.
  req.on('end', () => clearTimeout(kill));
  req.on('close', () => clearTimeout(kill));
}

interface Auth {
  agent: AgentRow;
  keyId: string;
  pinned: string | null;
}

function authenticate(hub: Hub, req: IncomingMessage): Auth | null {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '');
  if (!m) return null;
  const row = one<AgentRow & { key_id: string; pinned_session: string | null }>(
    hub.db,
    `SELECT k.id AS key_id, k.pinned_session AS pinned_session, a.*
       FROM api_keys k JOIN agents a ON a.id = k.agent_id
      WHERE k.key_hash = ? AND k.revoked_at IS NULL AND a.disabled_at IS NULL`,
    hashKey(m[1]!),
  );
  if (!row) return null;
  const { key_id, pinned_session, ...agent } = row;
  return { agent, keyId: key_id, pinned: pinned_session };
}

/** Nombre de la sesión de la conexión MCP más reciente y abierta de ese chat (X-Session-Instance) del agente. */
function sessionOfInstance(hub: Hub, agentId: string, instance: string): string {
  const c = one<{ session_id: string | null }>(
    hub.db,
    'SELECT session_id FROM connections WHERE agent_id = ? AND instance = ? AND closed_at IS NULL ORDER BY last_seen_at DESC LIMIT 1',
    agentId, instance.slice(0, 100),
  );
  if (!c) throw new ToolError('unknown_instance', 'No hay un chat abierto con ese X-Session-Instance.', undefined, 404);
  const s = c.session_id ? one<{ name: string }>(hub.db, 'SELECT name FROM sessions WHERE id = ?', c.session_id) : undefined;
  if (!s) throw new ToolError('session_unnamed', 'Ese chat aún no tiene nombre de sesión.', undefined, 409);
  return s.name;
}

async function buildCtx(hub: Hub, req: IncomingMessage, url: URL, auth: Auth, res: ServerResponse, setAuth?: SetIdentity): Promise<Ctx> {
  const asked = (header(req, 'x-session-name') ?? url.searchParams.get('session') ?? undefined)?.toLowerCase();
  let name: string;
  const instance = header(req, 'x-session-instance');
  if (auth.pinned) {
    if (asked && asked !== auth.pinned) throw new ToolError('session_pinned', `Esta clave está fijada a la sesión «${auth.pinned}»; no puede usar «${asked}».`);
    name = auth.pinned;
  } else if (!asked && instance) {
    // Un hook o plugin del mismo chat: la sesión es la que tiene la conexión MCP de ese chat (mismo X-Session-Instance).
    name = sessionOfInstance(hub, auth.agent.id, instance);
  } else name = asked ?? 'default';
  const description = header(req, 'x-session-description');
  const harness = header(req, 'x-session-harness');
  const cwd = header(req, 'x-session-cwd');
  const tags = tagsHeader(req);
  const meta: SessionMeta = {
    ...(description !== undefined ? { description: description.slice(0, 300) } : {}),
    ...(harness !== undefined ? { harness: harness.slice(0, 40) } : {}),
    ...(cwd !== undefined ? { cwd: cwd.slice(0, 200) } : {}),
    ...(tags ? { tags } : {}),
  };
  const now = Date.now();
  const session = ensureSession(hub, auth.agent, name, meta, now);
  run(hub.db, 'UPDATE api_keys SET last_used_at = ? WHERE id = ?', now, auth.keyId);
  const warnings: string[] = [];
  if (name === 'default' && !auth.pinned) {
    warnings.push('Sesión sin nombre: usa el header X-Session-Name para que tus compañeros te distingan de otras sesiones de la misma clave.');
  }
  let set: Ctx['set'];
  if (setAuth) {
    const member = bindSessionToMember(hub, setAuth, session.id, now);
    set = { set: setAuth.set, member };
  }
  const ac = new AbortController();
  res.on('close', () => ac.abort());
  return { hub, agent: auth.agent, session, keyId: auth.keyId, warnings, now, signal: ac.signal, origin: originOf(hub, req), set };
}

/** X-Session-Tags: «repo, rama» que propone el cliente (máx. 10, normalizadas como las de set_session_info). */
function tagsHeader(req: IncomingMessage): string[] | undefined {
  const raw = header(req, 'x-session-tags');
  if (!raw) return undefined;
  const tags = [...new Set(raw.split(',').map((t) => norm(t).trim().slice(0, 24)).filter((t) => /^[a-z0-9][a-z0-9._:-]*$/.test(t)))].slice(0, 10);
  return tags.length ? tags : undefined;
}

/**
 * Salud para el monitoreo (solo en loopback: el proxy no expone /healthz). La base responde y, si hay copias
 * automáticas, cuándo fue la última: `backupStale` si pasó más del doble del intervalo.
 */
function health(hub: Hub) {
  let db = 'ok';
  try {
    one(hub.db, 'SELECT 1 AS x');
  } catch (e) {
    db = (e as Error).message;
  }
  const last = hub.cfg.backupDir ? lastBackup(hub) : null;
  const ageH = last ? (Date.now() - last.at) / 3_600_000 : null;
  return {
    ok: db === 'ok',
    scope: hub.cfg.scope,
    db,
    ...(hub.cfg.backupDir
      ? { lastBackupAt: last ? new Date(last.at).toISOString() : null, backupStale: ageH === null || ageH > 2 * Math.max(1, hub.cfg.backupEveryHours) + 1 }
      : {}),
  };
}

/** IP del cliente. Detrás de un proxy de confianza se toma la entrada que añadió ÉL (la de la derecha), nunca la que el cliente pueda haber puesto. */
function clientIp(hub: Hub, req: IncomingMessage): string {
  if (hub.cfg.trustProxy) {
    const parts = (header(req, 'x-forwarded-for') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    const ip = parts[parts.length - hub.cfg.trustProxyHops];
    if (ip) return ip;
  }
  return req.socket.remoteAddress || 'unknown';
}

/** Tipos que se devuelven tal cual en una descarga; el resto sale como binario (nunca HTML ni SVG que un navegador ejecute). */
const DOWNLOAD_TYPES = new Set(['text/plain', 'text/markdown', 'text/csv', 'application/json', 'application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp']);

function restFail(req: IncomingMessage, res: ServerResponse, e: unknown): void {
  if (e instanceof ToolError) return sendAndClose(req, res, e.status, { ok: false, error: { code: e.code, message: e.message, ...(e.data ?? {}) } }, {}, e.status === 413 ? LINGER_MAX : DRAIN_MAX);
  throw e;
}

async function handle(hub: Hub, req: IncomingMessage, res: ServerResponse, rate: Counter, fails: Counter): Promise<void> {
  let url: URL;
  try {
    url = new URL(req.url ?? '/', 'http://localhost');
  } catch {
    return sendAndClose(req, res, 400, { error: 'bad_url' });
  }
  const path = url.pathname;
  const cfg = hub.cfg;

  if (path === '/healthz') return sendJson(res, 200, health(hub));
  // Panel web de las personas y página de invitación (su propia autenticación: cookie de sesión).
  if (path === '/web' || path.startsWith('/web/') || path === '/join' || path.startsWith('/join/')) return handleWeb(hub, req, res, url, clientIp(hub, req), fails);
  if (path !== '/mcp' && !path.startsWith('/v1/')) return sendJson(res, 404, { error: 'not_found' });

  const origin = header(req, 'origin');
  if (origin && !cfg.allowedOrigins.includes(origin)) return sendAndClose(req, res, 403, { error: 'origin_not_allowed' });

  const ip = clientIp(hub, req);
  // Canje de una invitación de un solo uso (sin llave: la invitación ES la credencial). Cuenta como intento fallido si no vale.
  if (path === '/v1/join') {
    if (req.method !== 'POST') return sendAndClose(req, res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' });
    const wait = fails.over(ip, cfg.authFailPerMinute);
    if (wait) return sendAndClose(req, res, 429, { error: 'too_many_auth_failures' }, { 'Retry-After': String(wait) });
    let token = '';
    try {
      const b = JSON.parse((await readBody(req, 4096)).toString('utf8')) as { token?: unknown };
      token = typeof b.token === 'string' ? b.token.trim() : '';
    } catch {
      /* token vacío: no vale */
    }
    try {
      const r = redeemInvite(hub, token, ip);
      return sendJson(res, 200, { ok: true, result: { ...r, url: originOf(hub, req), scope: cfg.scope } });
    } catch (e) {
      if (!(e instanceof ToolError)) throw e;
      fails.hit(ip, cfg.authFailPerMinute);
      return sendJson(res, e.status, { ok: false, error: { code: e.code, message: e.message } });
    }
  }
  // Dos cabeceras Authorization son ambiguas (Node se queda con la primera, otro proxy podría quedarse con la última): se rechazan.
  const duplicatedAuth = req.rawHeaders.filter((h, i) => i % 2 === 0 && h.toLowerCase() === 'authorization').length > 1;
  const auth = duplicatedAuth ? null : authenticate(hub, req);
  if (!auth) {
    const wait = fails.over(ip, cfg.authFailPerMinute);
    if (wait) return sendAndClose(req, res, 429, { error: 'too_many_auth_failures' }, { 'Retry-After': String(wait) });
    fails.hit(ip, cfg.authFailPerMinute);
    return sendAndClose(req, res, 401, { error: 'invalid_api_key' }, { 'WWW-Authenticate': 'Bearer realm="agent-intercom"' });
  }
  const limited = rate.hit(auth.keyId, cfg.ratePerMinute);
  if (limited) return sendAndClose(req, res, 429, { error: 'rate_limited' }, { 'Retry-After': String(limited) });

  // Identidad de set por cabecera (nunca por argumentos). Cabecera duplicada = ambigua y se rechaza.
  const setTokenCount = req.rawHeaders.filter((h, i) => i % 2 === 0 && h.toLowerCase() === 'x-intercom-set-token').length;
  if (setTokenCount > 1) return sendAndClose(req, res, 400, { error: 'duplicate_set_token', message: 'La cabecera X-Intercom-Set-Token está duplicada.' });
  let setAuth: SetIdentity | undefined;
  if (setTokenCount === 1) {
    try {
      setAuth = verifySetToken(hub, header(req, 'x-intercom-set-token') ?? '', auth.agent.id);
    } catch (e) {
      if (e instanceof ToolError) return sendAndClose(req, res, e.status, { error: e.code, message: e.message });
      throw e;
    }
  }

  let ctx: Ctx;
  if (path === '/mcp') {
    try {
      return await handleMcp(hub, req, res, url, auth, setAuth);
    } catch (e) {
      if (e instanceof ToolError) return sendAndClose(req, res, e.status, { error: e.code, message: e.message });
      throw e;
    }
  }

  // Inicio de un chat (hook SessionStart): qué conversación tiene ahora ese proceso (X-Session-Chat) y en qué carpeta
  // trabaja. Un chat reanudado vuelve a su sesión; uno sin nombre se nombra solo. Sin estado: no necesita sesión.
  if (path === '/v1/chat-start' && req.method === 'POST') {
    const instance = header(req, 'x-session-instance');
    if (!instance) return sendAndClose(req, res, 400, { ok: false, error: { code: 'bad_request', message: 'Falta X-Session-Instance.' } });
    const hint = {
      chat: header(req, 'x-session-chat'), cwd: header(req, 'x-session-cwd'), suggest: header(req, 'x-session-suggest'),
      description: header(req, 'x-session-description')?.slice(0, 300), tags: tagsHeader(req), auto: header(req, 'x-session-auto') === '1',
    };
    return sendJson(res, 200, { ok: true, result: chatStart(hub, auth.agent, instance, hint) });
  }

  try {
    ctx = await buildCtx(hub, req, url, auth, res, setAuth);
  } catch (e) {
    if (e instanceof ToolError) return sendAndClose(req, res, e.status, { error: e.code, message: e.message });
    throw e;
  }

  // Turno humano (hook UserPromptSubmit del cliente): la persona escribió en este chat. Se reanudan las conversaciones
  // pausadas por el freno de bucles y se entregan los mensajes retenidos (hold, tope, remitente no permitido).
  if (path === '/v1/human-turn' && req.method === 'POST') {
    if (ctx.session.name === 'default' && !auth.pinned && !header(req, 'x-session-name')) {
      return sendJson(res, 409, { ok: false, error: { code: 'session_unnamed', message: 'Indica la sesión con X-Session-Instance o X-Session-Name.' } });
    }
    const resumed = humanTurn(hub, ctx.session.id);
    return sendJson(res, 200, { ok: true, result: { address: `${ctx.agent.id}/${ctx.session.name}`, resumedConversations: resumed, ...takeHeld(ctx, 20) } });
  }
  // Espejo REST de las herramientas, para curl y scripts: GET /v1/tools · POST /v1/tools/<nombre>
  if (path === '/v1/tools' && req.method === 'GET') {
    return sendJson(res, 200, { tools: toolList() });
  }
  // Adjuntos grandes por REST (hasta MAX_UPLOAD_BYTES): POST con el archivo en bruto y GET para bajarlo.
  if (path === '/v1/attachments' && req.method === 'POST') {
    if (hub.activeUploads >= cfg.maxConcurrentUploads) {
      return sendAndClose(req, res, 429, { ok: false, error: { code: 'too_many_uploads', message: 'Hay demasiadas subidas a la vez; reintenta en unos segundos.' } }, { 'Retry-After': '2' }, LINGER_MAX);
    }
    hub.activeUploads++;
    try {
      const data = await readBody(req, cfg.maxUploadBytes);
      let name = header(req, 'x-file-name') ?? url.searchParams.get('name') ?? 'archivo';
      try {
        name = decodeURIComponent(name);
      } catch {
        /* se deja tal cual */
      }
      return sendJson(res, 201, { ok: true, result: storeAttachment(ctx, name, data, header(req, 'content-type'), cfg.maxUploadBytes) });
    } catch (e) {
      return restFail(req, res, e);
    } finally {
      hub.activeUploads--;
    }
  }
  const dl = /^\/v1\/attachments\/(att_[0-9a-f]{24})$/.exec(path);
  if (dl && req.method === 'GET') {
    if (hub.activeDownloads >= cfg.maxConcurrentDownloads) {
      return sendJson(res, 429, { ok: false, error: { code: 'too_many_downloads', message: 'Hay demasiadas descargas a la vez; reintenta en unos segundos.' } }, { 'Retry-After': '2' });
    }
    hub.activeDownloads++;
    res.on('close', () => hub.activeDownloads--);
    try {
      const { meta, data } = fetchAttachment(ctx, dl[1]!);
      res.writeHead(200, {
        'Content-Type': DOWNLOAD_TYPES.has(meta.media_type) ? meta.media_type : 'application/octet-stream',
        'Content-Length': data.length,
        'Content-Disposition': 'attachment; filename="download"; filename*=UTF-8\'\'' + encodeURIComponent(meta.name),
        'Content-Security-Policy': "default-src 'none'; sandbox",
        ...SEC_HEADERS,
      });
      return void res.end(data);
    } catch (e) {
      return restFail(req, res, e);
    }
  }
  // Traspaso de tareas de set por REST (requiere clave de agente + X-Intercom-Set-Token).
  const ho = /^\/v1\/tasks\/([A-Za-z0-9_-]{1,100})\/handoff(\/cancel)?$/.exec(path);
  if (ho && req.method === 'POST') {
    let args: unknown = {};
    try {
      const raw = (await readBody(req, cfg.maxBodyBytes)).toString('utf8');
      if (raw.trim()) args = JSON.parse(raw);
    } catch (e) {
      if (e instanceof ToolError) return sendAndClose(req, res, e.status, { ok: false, error: { code: e.code, message: e.message } }, {}, e.status === 413 ? LINGER_MAX : DRAIN_MAX);
      return sendJson(res, 400, { ok: false, error: { code: 'invalid_json', message: 'JSON inválido.' } });
    }
    try {
      const result = ho[2] ? cancelTaskHandoff(ctx, ho[1]!, args) : prepareTaskHandoff(ctx, ho[1]!, args);
      return sendJson(res, 200, { ok: true, result });
    } catch (e) {
      if (e instanceof ToolError) return sendJson(res, e.status, { ok: false, error: { code: e.code, message: e.message, ...(e.data ?? {}) } });
      throw e;
    }
  }
  const m = /^\/v1\/tools\/([a-z_]+)$/.exec(path);
  if (m && req.method === 'POST') {
    let args: unknown = {};
    try {
      const raw = (await readBody(req, cfg.maxBodyBytes)).toString('utf8');
      if (raw.trim()) args = JSON.parse(raw);
    } catch (e) {
      if (e instanceof ToolError) return sendAndClose(req, res, e.status, { ok: false, error: { code: e.code, message: e.message } }, {}, e.status === 413 ? LINGER_MAX : DRAIN_MAX);
      return sendJson(res, 400, { ok: false, error: { code: 'invalid_json', message: 'JSON inválido.' } });
    }
    const r = await callTool(ctx, m[1]!, args);
    return r.ok ? sendJson(res, 200, { ok: true, result: r.result }) : sendJson(res, r.error.status, { ok: false, error: r.error });
  }
  return sendJson(res, 404, { error: 'not_found' });
}

/**
 * GET /mcp con Accept: text/event-stream: el stream que dura lo que dura el chat. Con él la sesión puede estar
 * «online»: si el cliente recibe en automático (Claude Code con canal, vigilante, extensión de pi) se le entrega
 * por aquí cada mensaje nuevo y lo que esperaba en el buzón. A un chat sin nombre se le pide el nombre por aquí.
 */
function openStream(hub: Hub, ctx: Ctx, req: IncomingMessage, res: ServerResponse): void {
  const sessionId = ctx.pending ? null : ctx.session.id;
  const open = ctx.conn ? hub.connStreams.get(ctx.conn.id)?.size ?? 0 : sessionId ? hub.streams.get(sessionId)?.size ?? 0 : 0;
  if (open >= hub.cfg.maxStreamsPerSession) {
    return sendJson(res, 429, { error: 'too_many_streams', message: 'Esta sesión ya tiene demasiadas conexiones SSE abiertas.' });
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', ...SEC_HEADERS, Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write(': connected\n\n');
  // Vigilante o extensión que avisa al agente (X-Intercom-Listener: 1); Claude Code recibe por canal salvo que diga que no lo tiene.
  const listener = !ctx.conn && (header(req, 'x-intercom-listener') === '1' || header(req, 'x-session-harness') === 'intercom-watch');
  const channel = !!ctx.conn && isClaudeCode(ctx.conn) && ctx.conn.channels !== 0;
  const client: StreamClient = { write: (s: string) => void res.write(s), end: () => void res.end(), connId: ctx.conn?.id ?? null, push: listener || channel, channel };
  hub.addStream(sessionId, client);
  const timer = setInterval(() => res.write(': ping\n\n'), hub.cfg.sseKeepaliveMs);
  timer.unref();
  res.on('close', () => {
    clearInterval(timer);
    const now = Date.now();
    for (const sid of hub.removeStream(client)) {
      run(hub.db, 'UPDATE sessions SET last_seen_at = ? WHERE id = ?', now, sid);
      hub.lastTouch.set(sid, now);
    }
  });
  if (sessionId) hub.deliver(sessionId, client); // lo que esperaba en el buzón (una sola vez por chat)
  else if (ctx.conn) {
    const id = ctx.conn.id;
    // Si el cliente no supo la carpeta, su hook SessionStart suele nombrar el chat enseguida: se le da más margen.
    const ask = () => setTimeout(() => askName(hub, id), ctx.conn!.naming === 'deferred' ? hub.cfg.askNameDeferMs : hub.cfg.askNameDelayMs).unref();
    // Sin sugerencia (cliente sin headersHelper): primero se le pide su carpeta de trabajo; el formulario, solo si no basta.
    const roots = nameFromRoots(hub, id);
    if (roots) void roots.catch(() => {}).finally(ask);
    else ask();
  }
}

const NULL_SESSION = (agentId: string, now: number): SessionRow => ({
  id: '', agent_id: agentId, name: '', description: '', tags: '[]', harness: null, cwd: null, status_text: '', lifecycle: 'idle', created_at: now, last_seen_at: now, retired_at: null,
  inbound: 'auto', wake_per_hour: null, allow_from: '[]',
});

/** Contexto de una petición que llega por una conexión MCP con estado (Mcp-Session-Id). */
function connCtx(hub: Hub, auth: Auth, conn: ConnRow, res: ServerResponse, req: IncomingMessage, setAuth?: SetIdentity): Ctx {
  const now = Date.now();
  touchConnection(hub, conn, now);
  const ac = new AbortController();
  res.on('close', () => ac.abort());
  const base = { hub, agent: auth.agent, conn, keyId: auth.keyId, now, signal: ac.signal, pinned: auth.pinned, origin: originOf(hub, req) };
  const row = conn.session_id ? one<SessionRow>(hub.db, 'SELECT * FROM sessions WHERE id = ?', conn.session_id) : undefined;
  if (row) {
    const session = ensureSession(hub, auth.agent, row.name, {}, now);
    const set = setAuth ? { set: setAuth.set, member: bindSessionToMember(hub, setAuth, session.id, now) } : undefined;
    return { ...base, session, ...(set ? { set } : {}), warnings: [] };
  }
  return { ...base, session: NULL_SESSION(auth.agent.id, now), pending: true, ...(setAuth ? { set: { set: setAuth.set, member: setAuth.member } } : {}), warnings: ['Este chat aún no tiene nombre de sesión: pregunta al usuario y llama a register_session.'] };
}


/**
 * /mcp. `initialize` sin Mcp-Session-Id abre una conexión con estado (un chat) y devuelve su id en esa cabecera;
 * con la cabecera, cada petición se atribuye a esa conexión. DELETE la cierra (chat cerrado). Sin cabecera y sin
 * `initialize` funciona como siempre: sin estado, la sesión sale de X-Session-Name.
 */
async function handleMcp(hub: Hub, req: IncomingMessage, res: ServerResponse, url: URL, auth: Auth, setAuth?: SetIdentity): Promise<void> {
  const sid = header(req, 'mcp-session-id');
  let conn: ConnRow | undefined;
  if (sid) {
    conn = getConnection(hub, sid, auth.agent.id);
    if (!conn) return sendAndClose(req, res, 404, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Sesión MCP desconocida o cerrada: vuelve a inicializar.' } });
  }
  if (req.method === 'DELETE') {
    if (!conn) return sendAndClose(req, res, 405, { error: 'method_not_allowed' }, { Allow: 'GET, POST, DELETE' });
    closeConnection(hub, conn.id);
    res.writeHead(204, SEC_HEADERS);
    return void res.end();
  }
  if (req.method === 'GET' && (header(req, 'accept') ?? '').includes('text/event-stream')) {
    return openStream(hub, conn ? connCtx(hub, auth, conn, res, req, setAuth) : await buildCtx(hub, req, url, auth, res, setAuth), req, res);
  }
  if (req.method !== 'POST') return sendAndClose(req, res, 405, { error: 'method_not_allowed' }, { Allow: 'GET, POST, DELETE' });
  let body: unknown;
  try {
    body = JSON.parse((await readBody(req, hub.cfg.maxBodyBytes)).toString('utf8'));
  } catch (e) {
    if (e instanceof ToolError) return sendAndClose(req, res, e.status, { error: e.code, message: e.message }, {}, e.status === 413 ? LINGER_MAX : DRAIN_MAX);
    return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON inválido.' } });
  }
  let created = false;
  if (!conn && body && typeof body === 'object' && !Array.isArray(body) && (body as { method?: unknown }).method === 'initialize') {
    const p = ((body as { params?: unknown }).params ?? {}) as { protocolVersion?: unknown; capabilities?: unknown; clientInfo?: { name?: unknown; version?: unknown } };
    const asked = (header(req, 'x-session-name') ?? url.searchParams.get('session') ?? undefined)?.toLowerCase();
    if (auth.pinned && asked && asked !== auth.pinned) throw new ToolError('session_pinned', `Esta clave está fijada a la sesión «${auth.pinned}»; no puede usar «${asked}».`);
    const ch = header(req, 'x-intercom-channels');
    conn = createConnection(
      hub, auth.agent, auth.keyId,
      {
        clientName: typeof p.clientInfo?.name === 'string' ? p.clientInfo.name : '',
        clientVersion: typeof p.clientInfo?.version === 'string' ? p.clientInfo.version : '',
        capabilities: p.capabilities ?? {},
        protocol: typeof p.protocolVersion === 'string' && SUPPORTED.includes(p.protocolVersion) ? p.protocolVersion : SUPPORTED[1]!,
      },
      {
        name: asked, pinned: auth.pinned, instance: header(req, 'x-session-instance'), suggest: header(req, 'x-session-suggest'),
        cwd: header(req, 'x-session-cwd'), harness: header(req, 'x-session-harness'), description: header(req, 'x-session-description'),
        channels: ch === '1' ? 1 : ch === '0' ? 0 : null, auto: header(req, 'x-session-auto') === '1', tags: tagsHeader(req),
        chat: header(req, 'x-session-chat'), defer: header(req, 'x-session-defer') === '1',
      },
      Date.now(),
    );
    created = true;
  }
  const ctx = conn ? connCtx(hub, auth, conn, res, req, setAuth) : await buildCtx(hub, req, url, auth, res, setAuth);
  const { payload } = await handleRpc(ctx, body);
  const extra: Record<string, string> = created && conn ? { 'Mcp-Session-Id': conn.id } : {};
  if (payload === undefined) {
    res.writeHead(202, { ...SEC_HEADERS, ...extra });
    return void res.end();
  }
  return sendJson(res, 200, payload, extra);
}

export function createHttpServer(hub: Hub): http.Server {
  const rate = new Counter();
  const fails = new Counter();
  // Node comprueba headersTimeout/requestTimeout solo cada `connectionsCheckingInterval` (30 s por defecto): se acorta.
  const checkEvery = Math.max(500, Math.min(5000, Math.floor(hub.cfg.requestTimeoutMs / 3)));
  const server = http.createServer({ connectionsCheckingInterval: checkEvery }, (req, res) => {
    // Con una petición en curso (espera larga, SSE) el socket puede callar; los plazos de arriba ya cubren los cuerpos que gotean.
    req.socket.setTimeout(0);
    handle(hub, req, res, rate, fails).catch((e) => {
      console.error('[http]', e);
      if (!res.headersSent) sendJson(res, 500, { error: 'internal_error' });
      else res.end();
    });
  });
  // Una conexión que abre el socket y no envía NADA nunca llega a headersTimeout: se cierra por inactividad.
  server.on('connection', (socket) => {
    socket.setTimeout(hub.cfg.requestTimeoutMs);
  });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = Math.min(20_000, hub.cfg.requestTimeoutMs);
  server.requestTimeout = hub.cfg.requestTimeoutMs; // un cuerpo que gotea no retiene la conexión indefinidamente
  server.maxConnections = hub.cfg.maxConnections;
  server.maxHeadersCount = 100; // una petición legítima trae menos de 20 cabeceras
  return server;
}
