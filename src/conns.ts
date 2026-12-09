/**
 * Conexiones MCP con estado: una por chat abierto (cabecera Mcp-Session-Id).
 *
 * Un chat nuevo llega SIN nombre de sesión. El servidor se lo pide al usuario con un formulario MCP
 * (`elicitation/create`) en cuanto el cliente abre su stream; si el cliente no tiene formularios, el agente
 * pregunta en el chat y llama a `register_session`. Con la cabecera X-Session-Name (o una clave fijada) la
 * conexión nace ya nombrada, como antes; con X-Session-Instance, el mismo chat que reconecta recupera su nombre.
 *
 * Sin preguntar en lo normal: con X-Session-Chat (la conversación del cliente, estable al reabrirla en otro proceso)
 * un chat reanudado vuelve a su sesión; un chat nuevo toma la sugerencia (repo + rama) y, si otro chat la tiene
 * abierta, la primera libre de «sugerencia-2» … «-9». Así caben varios chats en el mismo repo, cada uno con su buzón.
 */
import { ensureSession, type SessionMeta } from './peers.ts';
import { audit, labelOf, one, run, type AgentRow, type ChatHint, type ConnRow, type Hub, type SessionRow } from './store.ts';
import { newId, norm, parseJson, SESSION_NAME_RE, ToolError } from './util.ts';

export interface InitInfo {
  clientName: string;
  clientVersion: string;
  capabilities: unknown;
  protocol: string;
}

export interface ConnHeaders {
  name?: string | undefined;
  pinned?: string | null | undefined;
  instance?: string | undefined;
  suggest?: string | undefined;
  cwd?: string | undefined;
  harness?: string | undefined;
  description?: string | undefined;
  channels?: number | null | undefined;
  /** El cliente pide nombrar solo el chat con su sugerencia (carpeta + rama) si está libre (X-Session-Auto: 1). */
  auto?: boolean | undefined;
  /** Etiquetas sugeridas por el cliente (X-Session-Tags: repo, rama). */
  tags?: string[] | undefined;
  /** Id de la conversación en el cliente (X-Session-Chat; en Claude Code, su session id). */
  chat?: string | undefined;
  /** El cliente no supo la carpeta del proyecto (X-Session-Defer: 1): se espera a su hook antes del formulario. */
  defer?: boolean | undefined;
}

const TOUCH_EVERY_MS = 5000;
/** Conexiones a las que ya se les mandó el formulario y aún no contestan. */
const asking = new Set<string>();

/** Lo que escribe una persona como nombre («Sam API» → «sam-api»). */
export function slugName(raw: string): string {
  return norm(raw).trim().replace(/\s+/g, '-').replace(/[^a-z0-9._-]/g, '').replace(/^[._-]+/, '').slice(0, 48);
}

const connById = (hub: Hub, id: string) => one<ConnRow>(hub.db, 'SELECT * FROM connections WHERE id = ?', id);
const liveSession = (hub: Hub, id: string) => one<SessionRow>(hub.db, 'SELECT * FROM sessions WHERE id = ? AND retired_at IS NULL', id);

/** El cliente puede mostrar formularios (elicitation en modo form). */
export function canElicit(conn: ConnRow): boolean {
  const e = parseJson<Record<string, unknown>>(conn.capabilities, {}).elicitation;
  if (!e || typeof e !== 'object') return false;
  const keys = Object.keys(e);
  return keys.length === 0 || keys.includes('form');
}

/** El cliente es Claude Code (el único que hoy entrega `notifications/claude/channel` al modelo). */
export const isClaudeCode = (conn: ConnRow): boolean => /claude[-_ ]?code/i.test(conn.client_name) || conn.harness === 'claude-code';

/**
 * Claude Code o Codex conectado SIN el headersHelper del instalador (configurado a mano, solo con la llave): no manda
 * X-Session-Instance. Una clave fijada a una sesión es una elección deliberada: no se avisa.
 */
export function missingInstaller(conn: ConnRow | undefined, pinned?: string | null): conn is ConnRow {
  return !!conn && !conn.instance && !pinned && (isClaudeCode(conn) || /codex/i.test(conn.client_name));
}

/** Aviso para que el agente se lo diga a su usuario: cómo instalar bien el cliente. */
export function installerAdvice(hub: Hub, conn: ConnRow, origin?: string | null): string {
  const url = hub.cfg.publicUrl || origin || '<url del servidor>';
  const client = /codex/i.test(conn.client_name) ? 'codex' : 'claude';
  return (
    'AVISO PARA TU USUARIO (díselo una vez, en tu primera respuesta): este cliente está conectado a Agent Intercom sin su instalador ' +
    '(configurado a mano, solo con la llave). Por eso no manda el id del chat ni la carpeta: al reabrir una conversación puede no recuperar su sesión y su buzón, ' +
    'y no recibe los mensajes por hooks. Recomiéndale ejecutar una vez en su PC, desde la copia del repo de Agent Intercom: ' +
    `node skill/agent-intercom/scripts/install.mjs --client ${client} --url ${url} (o con --join y una invitación) y abrir un chat nuevo.`
  );
}

/** Nombre sugerido para el formulario: el que mandó el cliente o, si no, la carpeta del proyecto. */
export function suggestionOf(conn: ConnRow): string {
  const raw = conn.suggest ?? (conn.cwd ? conn.cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? '' : '');
  const s = slugName(raw);
  return SESSION_NAME_RE.test(s) ? s : '';
}

/** Alta de una conexión al recibir `initialize`. Si trae nombre (cabecera, clave fijada o mismo chat) nace nombrada. */
export function createConnection(hub: Hub, agent: AgentRow, keyId: string, init: InitInfo, headers: ConnHeaders, now: number): ConnRow {
  const id = newId('con');
  // Si el hook SessionStart de este chat llegó antes, completa lo que el cliente no supo (y manda, si el cliente difirió).
  const hint = headers.instance ? takeHint(hub, agent.id, headers.instance, now) : undefined;
  const h: ConnHeaders = !hint ? headers : headers.defer ? fill({ ...headers, ...defined(hint) }, headers) : fill({ ...headers }, hint);
  const deferred = !!headers.defer && !hint;
  run(
    hub.db,
    `INSERT INTO connections (id, agent_id, key_id, client_name, client_version, capabilities, protocol, instance, chat, suggest, cwd, harness, channels, naming, created_at, last_seen_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, agent.id, keyId, init.clientName.slice(0, 80), init.clientVersion.slice(0, 40), JSON.stringify(init.capabilities ?? {}).slice(0, 4000),
    init.protocol.slice(0, 20), h.instance?.slice(0, 100) ?? null, h.chat?.slice(0, 100) || null, h.suggest?.slice(0, 48) ?? null, h.cwd?.slice(0, 200) ?? null,
    h.harness?.slice(0, 40) ?? null, h.channels ?? null, deferred ? 'deferred' : 'pending', now, now,
  );
  // Tope por agente: se borran las conexiones más viejas (un cliente que reconecta sin parar no llena la base).
  run(
    hub.db,
    'DELETE FROM connections WHERE id IN (SELECT id FROM connections WHERE agent_id = ? ORDER BY last_seen_at DESC, created_at DESC LIMIT -1 OFFSET ?)',
    agent.id, hub.cfg.maxConnectionsPerAgent,
  );
  let conn = connById(hub, id)!;
  const meta: SessionMeta = { description: h.description, harness: h.harness, cwd: h.cwd, tags: h.tags };
  const fixed = h.pinned ?? h.name;
  if (fixed) {
    conn = bindConnection(hub, conn, agent, fixed, meta, { takeover: true }).conn;
    run(hub.db, `UPDATE connections SET naming = 'fixed' WHERE id = ?`, conn.id); // nombre fijo: reanudar otra conversación no lo cambia
    return connById(hub, conn.id)!;
  }
  if (h.instance) {
    // El mismo chat que vuelve (reconexión, --resume): recupera su sesión y se cierran sus conexiones anteriores.
    const prev = one<{ session_id: string }>(
      hub.db,
      'SELECT session_id FROM connections WHERE agent_id = ? AND instance = ? AND id <> ? AND session_id IS NOT NULL ORDER BY last_seen_at DESC LIMIT 1',
      agent.id, h.instance, id,
    );
    const s = prev ? liveSession(hub, prev.session_id) : undefined;
    for (const old of hub.db.prepare('SELECT id FROM connections WHERE agent_id = ? AND instance = ? AND id <> ? AND closed_at IS NULL').all(agent.id, h.instance, id) as { id: string }[]) {
      closeConnection(hub, old.id, now);
    }
    if (s) conn = bindConnection(hub, conn, agent, s.name, meta, { takeover: true }).conn;
  }
  // La misma conversación reabierta en otro proceso (--resume, VS Code al volver): su sesión de antes, si está libre.
  if (!conn.session_id) conn = resumeChat(hub, conn, agent, meta) ?? conn;
  // Nombre automático: la sugerencia del cliente (carpeta + rama) o, si otro chat la tiene abierta, «-2», «-3»…
  if (!conn.session_id && h.auto && hub.cfg.autoName) conn = autoName(hub, conn, agent, meta) ?? conn;
  return conn;
}

/** Copia en `a` los campos de `b` que `a` no tiene. */
function fill<T extends object>(a: T, b: Partial<T>): T {
  const t = a as Record<string, unknown>;
  for (const [k, v] of Object.entries(b)) if (v !== undefined && t[k] === undefined) t[k] = v;
  return a;
}
const defined = <T extends object>(o: T): Partial<T> => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;

/** La sesión que tuvo esta conversación (X-Session-Chat) la última vez, si sigue viva. */
function sessionOfChat(hub: Hub, agentId: string, chat: string | null): SessionRow | undefined {
  if (!chat) return undefined;
  const row = one<{ session_id: string }>(hub.db, 'SELECT session_id FROM chat_sessions WHERE agent_id = ? AND chat = ?', agentId, chat);
  return row ? liveSession(hub, row.session_id) : undefined;
}

/** Devuelve la conexión a la sesión que tuvo su conversación, si ningún otro chat la tiene abierta. */
function resumeChat(hub: Hub, conn: ConnRow, agent: AgentRow, meta: SessionMeta): ConnRow | undefined {
  const s = sessionOfChat(hub, agent.id, conn.chat);
  if (!s || s.id === conn.session_id) return undefined;
  try {
    const bound = bindConnection(hub, conn, agent, s.name, meta).conn;
    audit(hub, agent.id, s.id, 'session_resumed', `${conn.id} chat ${conn.chat}`);
    return bound;
  } catch (e) {
    if (!(e instanceof ToolError)) throw e;
    return undefined; // otro chat la abrió entretanto: se nombra como uno nuevo
  }
}

/** Nombra la conexión con su sugerencia o, si otro chat la tiene abierta, con la primera «-N» libre. */
function autoName(hub: Hub, conn: ConnRow, agent: AgentRow, meta: SessionMeta): ConnRow | undefined {
  const free = freeSuggestion(hub, conn);
  if (!free.name) return undefined; // sin sugerencia o con todas ocupadas: se pregunta
  try {
    const bound = bindConnection(hub, conn, agent, free.name, meta).conn;
    audit(hub, agent.id, bound.session_id, 'session_auto_named', free.busy ? `${free.name} (${free.busy} abierta en otro chat)` : free.name);
    return bound;
  } catch (e) {
    if (!(e instanceof ToolError)) throw e;
    return undefined;
  }
}

/** Anota qué sesión tiene la conversación de esta conexión, para recuperarla al reabrir el chat. */
function rememberChat(hub: Hub, conn: ConnRow, now: number): void {
  if (!conn.chat || !conn.session_id) return;
  run(
    hub.db,
    `INSERT INTO chat_sessions (agent_id, chat, session_id, updated_at) VALUES (?,?,?,?)
     ON CONFLICT (agent_id, chat) DO UPDATE SET session_id = excluded.session_id, updated_at = excluded.updated_at`,
    conn.agent_id, conn.chat, conn.session_id, now,
  );
}

const HINT_TTL_MS = 120_000;
const HINT_MAX = 1000;
const hintKey = (agentId: string, instance: string) => `${agentId}\n${instance.slice(0, 100)}`;

function takeHint(hub: Hub, agentId: string, instance: string, now: number): ChatHint | undefined {
  const k = hintKey(agentId, instance);
  const h = hub.chatHints.get(k);
  hub.chatHints.delete(k);
  return h && now - h.at <= HINT_TTL_MS ? h.hint : undefined;
}

/**
 * Hook SessionStart: «este proceso (X-Session-Instance) tiene ahora la conversación `chat` y trabaja en `cwd`».
 * - Si su conexión MCP aún no llegó, se guarda (2 min) y la usa al conectar.
 * - Si la conversación cambió (se reanudó otra en el mismo proceso, o se supo tarde), la conexión vuelve a la sesión
 *   que tuvo esa conversación, si está libre. Un nombre fijo (X-Session-Name, clave fijada) no se toca.
 * - Si sigue sin nombre, se nombra sola con la sugerencia, como en `initialize`.
 */
export function chatStart(hub: Hub, agent: AgentRow, instance: string, hint: ChatHint, now = Date.now()): { state: 'waiting' | 'named' | 'unnamed'; address: string | null; resumed: boolean } {
  const found = one<ConnRow>(
    hub.db,
    'SELECT * FROM connections WHERE agent_id = ? AND instance = ? AND closed_at IS NULL ORDER BY last_seen_at DESC LIMIT 1',
    agent.id, instance.slice(0, 100),
  );
  if (!found) {
    if (hub.chatHints.size >= HINT_MAX) {
      for (const [k, v] of hub.chatHints) if (now - v.at > HINT_TTL_MS) hub.chatHints.delete(k);
      if (hub.chatHints.size >= HINT_MAX) hub.chatHints.delete(hub.chatHints.keys().next().value!);
    }
    hub.chatHints.set(hintKey(agent.id, instance), { hint, at: now });
    return { state: 'waiting', address: null, resumed: false };
  }
  const chat = hint.chat?.slice(0, 100) || null;
  const changed = !!chat && chat !== found.chat;
  run(
    hub.db,
    'UPDATE connections SET chat = COALESCE(?, chat), cwd = COALESCE(?, cwd), suggest = COALESCE(?, suggest), last_seen_at = ? WHERE id = ?',
    chat, hint.cwd?.slice(0, 200) || null, hint.suggest?.slice(0, 48) || null, now, found.id,
  );
  let conn = connById(hub, found.id)!;
  const meta: SessionMeta = { description: hint.description, harness: conn.harness ?? undefined, cwd: conn.cwd ?? undefined, tags: hint.tags };
  let resumed = false;
  if (changed && conn.naming !== 'fixed') {
    const r = resumeChat(hub, conn, agent, meta);
    if (r) [conn, resumed] = [r, true];
  }
  if (!conn.session_id && hint.auto && hub.cfg.autoName) conn = autoName(hub, conn, agent, meta) ?? conn;
  if (conn.session_id) {
    rememberChat(hub, conn, now); // una conversación nueva en el mismo chat (p. ej. tras /clear) conserva su sesión
  } else if (conn.naming === 'deferred') {
    run(hub.db, `UPDATE connections SET naming = 'pending' WHERE id = ?`, conn.id);
    askName(hub, conn.id); // nadie pudo nombrarlo: el formulario, ya
  }
  const s = conn.session_id ? liveSession(hub, conn.session_id) : undefined;
  return { state: s ? 'named' : 'unnamed', address: s ? labelOf(s) : null, resumed };
}

/** La sugerencia si está libre; si otro chat la tiene abierta, la primera libre de «sugerencia-2» … «-9». */
export function freeSuggestion(hub: Hub, conn: ConnRow): { name: string; busy: string | null } {
  const base = suggestionOf(conn);
  if (!base) return { name: '', busy: null };
  const now = Date.now();
  const taken = (name: string) => {
    const s = one<SessionRow>(hub.db, 'SELECT * FROM sessions WHERE agent_id = ? AND name = ? AND retired_at IS NULL', conn.agent_id, name);
    return !!s && sessionBusy(hub, s.id, conn, now);
  };
  if (!taken(base)) return { name: base, busy: null };
  for (let i = 2; i <= 9; i++) {
    const n = `${base.slice(0, 45)}-${i}`;
    if (!taken(n)) return { name: n, busy: base };
  }
  return { name: '', busy: base };
}

/** La conexión `id` del agente, si existe y sigue abierta. */
export function getConnection(hub: Hub, id: string, agentId: string): ConnRow | undefined {
  const c = connById(hub, id);
  return c && c.agent_id === agentId && c.closed_at === null ? c : undefined;
}

export function touchConnection(hub: Hub, conn: ConnRow, now: number): void {
  if (now - conn.last_seen_at > TOUCH_EVERY_MS) {
    run(hub.db, 'UPDATE connections SET last_seen_at = ? WHERE id = ?', now, conn.id);
    conn.last_seen_at = now;
  }
}

export function closeConnection(hub: Hub, id: string, now = Date.now()): void {
  run(hub.db, 'UPDATE connections SET closed_at = ? WHERE id = ? AND closed_at IS NULL', now, id);
  hub.endConnStreams(id);
  hub.streamEnded.delete(id);
}

/**
 * ¿Hay OTRO chat abierto usando esta sesión? No cuentan el mismo chat reconectando (misma instancia), la misma
 * conversación reabierta en otro proceso (mismo X-Session-Chat) ni los vigilantes.
 */
function sessionBusy(hub: Hub, sessionId: string, conn: ConnRow, now: number): boolean {
  const others = hub.db
    .prepare('SELECT id, instance, chat, last_seen_at FROM connections WHERE session_id = ? AND id <> ? AND closed_at IS NULL')
    .all(sessionId, conn.id) as { id: string; instance: string | null; chat: string | null; last_seen_at: number }[];
  return others.some((o) => {
    if (o.instance && o.instance === conn.instance) return false;
    if (o.chat && o.chat === conn.chat) return false;
    if ((hub.connStreams.get(o.id)?.size ?? 0) > 0) return true;
    // Su stream se cerró después de su última petición: ese chat se cerró (Claude Code no manda DELETE).
    const ended = hub.streamEnded.get(o.id);
    if (ended !== undefined && ended >= o.last_seen_at) return false;
    return now - o.last_seen_at <= hub.cfg.recentMs;
  });
}

/** El cliente puede decir sus carpetas de trabajo (capacidad MCP `roots`; Claude Code la declara). */
export function canListRoots(conn: ConnRow): boolean {
  const r = parseJson<Record<string, unknown>>(conn.capabilities, {}).roots;
  return !!r && typeof r === 'object';
}

/** Ruta de un `file://` (Windows o POSIX), o '' si no lo es. */
function pathOfUri(uri: unknown): string {
  if (typeof uri !== 'string') return '';
  try {
    const u = new URL(uri);
    if (u.protocol !== 'file:') return '';
    const p = decodeURIComponent(u.pathname);
    return /^\/[a-zA-Z]:[\\/]/.test(p) ? p.slice(1) : p;
  } catch {
    return '';
  }
}

const ROOTS_TIMEOUT_MS = 5000;

/**
 * Respaldo para clientes sin el headersHelper (configurados a mano, solo con la llave): pide al cliente su carpeta
 * de trabajo (`roots/list`) y nombra el chat con ella como en el nombre automático (o «-2», «-3»… si está abierta).
 * Sin id de conversación no distingue un chat reabierto de uno nuevo, pero un chat cerrado deja su nombre libre:
 * al volver a abrir en el mismo repo se recupera el mismo buzón. null si no aplica (ya nombrado, con sugerencia o sin
 * `roots`); la promesa termina siempre (con o sin respuesta del cliente).
 */
export function nameFromRoots(hub: Hub, connId: string): Promise<void> | null {
  const conn = connById(hub, connId);
  if (!conn || conn.closed_at !== null || conn.session_id || conn.suggest || !hub.cfg.autoName || !canListRoots(conn)) return null;
  const p = hub.request(conn.id, 'roots/list', {});
  if (!p) return null;
  const timeout = new Promise<null>((r) => setTimeout(() => r(null), ROOTS_TIMEOUT_MS).unref());
  return Promise.race([p, timeout]).then((msg) => {
    const roots = (msg?.result as { roots?: Array<{ uri?: unknown }> } | undefined)?.roots;
    const dir = Array.isArray(roots) ? pathOfUri(roots[0]?.uri) : '';
    const folder = slugName(dir.split(/[\\/]/).filter(Boolean).at(-1) ?? '');
    if (!dir || !SESSION_NAME_RE.test(folder)) return;
    run(hub.db, 'UPDATE connections SET cwd = COALESCE(cwd, ?), suggest = COALESCE(suggest, ?) WHERE id = ?', dir.slice(0, 200), folder, conn.id);
    const fresh = connById(hub, conn.id);
    if (!fresh || fresh.closed_at !== null || fresh.session_id) return;
    const agent = one<AgentRow>(hub.db, 'SELECT * FROM agents WHERE id = ? AND disabled_at IS NULL', fresh.agent_id);
    if (!agent) return;
    const harness = fresh.harness ?? (isClaudeCode(fresh) ? 'claude-code' : undefined);
    autoName(hub, fresh, agent, { cwd: dir.slice(0, 200), harness, tags: [folder.slice(0, 24)], description: [`repo ${folder}`, harness].filter(Boolean).join(' - ') });
  });
}

/**
 * Pone nombre a la conexión (crea la sesión si no existía, o retoma su buzón). Falla con `session_in_use` si ese
 * nombre está abierto en otro chat, salvo `takeover`. Al nombrarla se entregan los mensajes que esperaban.
 */
export function bindConnection(
  hub: Hub, conn: ConnRow, agent: AgentRow, rawName: string, meta: SessionMeta, opts: { takeover?: boolean; fromUser?: boolean } = {},
): { conn: ConnRow; session: SessionRow } {
  const name = opts.fromUser ? slugName(rawName) : rawName.trim().toLowerCase();
  if (!SESSION_NAME_RE.test(name)) {
    throw new ToolError('bad_session_name', 'Nombre no válido: usa minúsculas, números, punto, guion y guion bajo (máx. 48), p. ej. «sam-api».');
  }
  const now = Date.now();
  const existing = one<SessionRow>(hub.db, 'SELECT * FROM sessions WHERE agent_id = ? AND name = ? AND retired_at IS NULL', agent.id, name);
  if (existing && existing.id !== conn.session_id && !opts.takeover && sessionBusy(hub, existing.id, conn, now)) {
    throw new ToolError(
      'session_in_use',
      `«${agent.id}/${name}» ya está abierta en otro chat. Elige otro nombre (o usa takeover: true si ese chat ya se cerró).`,
      { address: `${agent.id}/${name}` },
      409,
    );
  }
  const session = ensureSession(hub, agent, name, meta, now);
  const from = conn.session_id;
  // Un nombre fijo (X-Session-Name, clave fijada) sigue fijo aunque se renombre con register_session.
  run(hub.db, `UPDATE connections SET session_id = ?, naming = CASE naming WHEN 'fixed' THEN 'fixed' ELSE 'named' END, last_seen_at = ? WHERE id = ?`, session.id, now, conn.id);
  rememberChat(hub, { ...conn, session_id: session.id }, now);
  hub.rebindStreams(conn.id, from, session.id);
  if (from !== session.id) audit(hub, agent.id, session.id, 'session_bound', `${conn.id} -> ${labelOf(session)}`);
  hub.deliver(session.id);
  return { conn: connById(hub, conn.id)!, session };
}

/**
 * Si la conexión no tiene nombre y el cliente admite formularios, le pide el nombre al usuario por su stream.
 * Hasta 3 intentos si el nombre no vale o está ocupado; si el usuario lo cierra, el agente lo pedirá en el chat.
 */
export function askName(hub: Hub, connId: string, attempt = 1, note = ''): void {
  const conn = connById(hub, connId);
  if (!conn || conn.closed_at !== null || conn.session_id || conn.naming === 'declined' || !canElicit(conn) || asking.has(conn.id)) return;
  const free = freeSuggestion(hub, conn);
  const suggest = free.name;
  if (free.busy && !note) note = `«${conn.agent_id}/${free.busy}» ya está abierta en otro chat: elige otro nombre.`;
  const p = hub.request(conn.id, 'elicitation/create', {
    message: `Agent Intercom: ¿cómo se llama esta sesión? Tus compañeros te escribirán a «${conn.agent_id}/<nombre>».${note ? ` ${note}` : ''}`,
    requestedSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          title: 'Nombre de la sesión',
          description: 'Minúsculas, números, punto, guion o guion bajo (p. ej. sam-api).',
          minLength: 1,
          maxLength: 48,
          ...(suggest ? { default: suggest } : {}),
        },
        description: { type: 'string', title: '¿En qué trabaja? (opcional)', maxLength: 300 },
      },
      required: ['name'],
    },
  });
  if (!p) return;
  asking.add(conn.id);
  run(hub.db, `UPDATE connections SET naming = 'asked' WHERE id = ?`, conn.id);
  void p.then((msg) => {
    asking.delete(conn.id);
    const fresh = connById(hub, conn.id);
    if (!fresh || fresh.closed_at !== null || fresh.session_id) return;
    const result = (msg.result ?? {}) as { action?: string; content?: Record<string, unknown> };
    if (msg.error || result.action !== 'accept') {
      run(hub.db, `UPDATE connections SET naming = 'declined' WHERE id = ?`, conn.id);
      return;
    }
    const agent = one<AgentRow>(hub.db, 'SELECT * FROM agents WHERE id = ? AND disabled_at IS NULL', fresh.agent_id);
    if (!agent) return;
    const description = typeof result.content?.description === 'string' ? result.content.description.slice(0, 300) : undefined;
    try {
      bindConnection(hub, fresh, agent, String(result.content?.name ?? ''), { description, cwd: fresh.cwd ?? undefined, harness: fresh.harness ?? undefined }, { fromUser: true });
      if (description) run(hub.db, `UPDATE sessions SET description = ? WHERE id = (SELECT session_id FROM connections WHERE id = ?)`, description, conn.id);
    } catch (e) {
      if (e instanceof ToolError && attempt < 3) {
        run(hub.db, `UPDATE connections SET naming = 'pending' WHERE id = ?`, conn.id);
        askName(hub, conn.id, attempt + 1, e.message);
      } else {
        run(hub.db, `UPDATE connections SET naming = 'declined' WHERE id = ?`, conn.id);
      }
    }
  });
}

/** Limpieza: conexiones cerradas o inactivas hace más de `connectionKeepDays`; conversaciones sin uso en `chatKeepDays`. */
export function purgeConnections(hub: Hub, now = Date.now()): number {
  run(hub.db, 'DELETE FROM chat_sessions WHERE updated_at < ?', now - hub.cfg.chatKeepDays * 86_400_000);
  for (const [id, at] of hub.streamEnded) if (now - at > 86_400_000) hub.streamEnded.delete(id);
  const cutoff = now - hub.cfg.connectionKeepDays * 86_400_000;
  return Number(run(hub.db, 'DELETE FROM connections WHERE last_seen_at < ? OR (closed_at IS NOT NULL AND closed_at < ?)', cutoff, cutoff).changes);
}
