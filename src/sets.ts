/**
 * Coordinación por sets: identidad acotada por miembro (`aim_…` por cabecera X-Intercom-Set-Token), mensajería
 * interna con aviso («pointer») en el buzón normal de la sesión vinculada, tareas asignadas con traspaso atómico,
 * propuestas que decide una persona por CLI y consultas entre sets activos.
 *
 * Ninguna herramienta acepta identidad (set, miembro, sesión) por argumentos: sale siempre del token y de la
 * conexión autenticada. Las operaciones de un set nunca ven datos de otro set.
 */
import { generateSetToken, hashKey } from './keys.ts';
import { decide, heldNote, loopStep, systemNotice, type HeldReason } from './policy.ts';
import { all, audit, labelOf, one, run, type Ctx, type Hub, type SetMemberRow, type SetRow, type SessionRow } from './store.ts';
import { clip, iso, newId, ToolError } from './util.ts';

export const SET_ROLES = ['lead', 'member', 'subagent'] as const;
export const SET_TOKEN_RE = /^aim_[A-Za-z0-9_-]{20,200}$/;
export const MAX_TASK_CHARS = 16000;
export const SET_MESSAGE_KINDS = ['message', 'decision', 'blocker', 'result'] as const;

export interface SetIdentity {
  set: SetRow;
  member: SetMemberRow;
}

interface SetMessageRow {
  id: string;
  set_id: string;
  sender_member_id: string;
  recipient_member_id: string | null;
  reply_to: string | null;
  kind: string;
  body: string;
  idempotency_key: string | null;
  created_at: number;
  delivered_at: number | null;
  notified_at: number | null;
  notify_status: string | null;
  held_reason: string | null;
  pointer_message_id: string | null;
  pointer_session_id: string | null;
}

interface SetMessageReadRow extends SetMessageRow {
  sender_name: string;
  recipient_name: string | null;
  has_reply: number | null;
  reply_body: string | null;
}

interface SetRequestRow {
  id: string;
  from_set_id: string;
  from_member_id: string;
  to_set_id: string;
  to_member_id: string;
  reply_to: string | null;
  body: string;
  status: string;
  delivery_mode: string;
  idempotency_key: string | null;
  notify_status: string | null;
  held_reason: string | null;
  notification_id: string | null;
  notified_at: number | null;
  created_at: number;
  answered_at: number | null;
}

interface SetTaskRow {
  id: string;
  title: string;
  description: string;
  state: string;
  deps: string;
  created_by: string;
  claimed_by: string | null;
  claimed_session: string | null;
  result: string | null;
  created_at: number;
  claimed_at: number | null;
  completed_at: number | null;
  tags: string;
  created_session: string | null;
  set_id: string | null;
  assignee_member_id: string | null;
  created_member_id: string | null;
  instructions: string | null;
  status: string | null;
  idempotency_key: string | null;
  updated_at: number | null;
  generation: number;
}

interface TaskEventRow {
  id: number;
  set_id: string;
  task_id: string;
  actor_kind: string;
  actor_member_id: string | null;
  event_kind: string;
  old_status: string | null;
  new_status: string | null;
  old_assignee_id: string | null;
  new_assignee_id: string | null;
  note: string | null;
  created_at: number;
}

interface TaskHandoffRow {
  id: string;
  set_id: string;
  task_id: string;
  source_member_id: string;
  destination_member_id: string;
  source_session_id: string | null;
  generation: number;
  idempotency_key: string | null;
  status: string;
  notification_id: string | null;
  notify_status: string | null;
  held_reason: string | null;
  created_at: number;
  updated_at: number;
  confirmed_at: number | null;
}

interface ProposalRow {
  id: string;
  set_id: string;
  author_member_id: string;
  idempotency_key: string | null;
  kind: string;
  title: string;
  body: string;
  status: string;
  decided_by: string | null;
  decided_at: number | null;
  created_at: number;
  author_name?: string;
  set_name?: string;
}

interface PointerContextItem {
  kind: string;
  title: string;
  text?: string;
  uri?: string;
}

interface PointerOpts {
  setId: string;
  fromSessionId: string | null;
  fromLabel: string;
  targetMember: SetMemberRow;
  body: string;
  context: PointerContextItem[];
  solicited?: boolean;
  loopGuard?: boolean;
  throwOnOff?: boolean;
  now: number;
}

interface PointerResult {
  status: 'queued' | 'held' | 'no_session' | 'inbox_full' | 'blocked';
  notificationId: string | null;
  wake: boolean;
  heldReason: string | null;
  sessionId: string | null;
  targetLabel: string | null;
}

// ───────────────────────── administración (CLI) ─────────────────────────

export function createSet(hub: Hub, rawName: string): SetRow {
  const name = rawName.trim();
  if (!name || name.length > 100 || /[\x00-\x1f]/.test(name)) throw new ToolError('bad_request', 'Nombre de set inválido (1..100 caracteres, sin controles).');
  if (one(hub.db, 'SELECT 1 FROM sets WHERE name = ?', name)) throw new ToolError('set_exists', `Ya existe un set llamado «${name}».`, undefined, 409);
  const id = newId('set');
  const now = Date.now();
  run(hub.db, 'INSERT INTO sets (id, name, status, created_at) VALUES (?, ?, \'active\', ?)', id, name, now);
  audit(hub, null, null, 'set_created', `${id} ${name}`);
  return one<SetRow>(hub.db, 'SELECT * FROM sets WHERE id = ?', id)!;
}

function findSet(hub: Hub, ref: string): SetRow {
  const row = one<SetRow>(hub.db, 'SELECT * FROM sets WHERE id = ? OR name = ?', ref, ref);
  if (!row) throw new ToolError('unknown_set', `No existe el set «${ref}».`, undefined, 404);
  return row;
}

export function listSetsAdmin(hub: Hub) {
  return all<SetRow & { members: number; leads: number }>(
    hub.db,
    `SELECT r.*,
       (SELECT COUNT(*) FROM set_members m WHERE m.set_id = r.id AND m.retired_at IS NULL AND m.role != 'subagent') AS members,
       (SELECT COUNT(*) FROM set_members m WHERE m.set_id = r.id AND m.retired_at IS NULL AND m.role = 'lead') AS leads
     FROM sets r ORDER BY r.created_at, r.id`,
  ).map((r) => ({
    id: r.id, name: r.name, status: r.status, members: r.members, leads: r.leads,
    createdAt: iso(r.created_at), closedAt: iso(r.closed_at),
  }));
}

export function closeSet(hub: Hub, ref: string): { set: SetRow; alreadyClosed: boolean } {
  const set = findSet(hub, ref);
  if (set.status === 'closed') return { set, alreadyClosed: true };
  const now = Date.now();
  run(hub.db, `UPDATE sets SET status = 'closed', closed_at = ? WHERE id = ? AND status = 'active'`, now, set.id);
  audit(hub, null, null, 'set_closed', `${set.id} ${set.name}`);
  return { set: one<SetRow>(hub.db, 'SELECT * FROM sets WHERE id = ?', set.id)!, alreadyClosed: false };
}

export interface AddMemberOpts {
  name?: string;
  role?: string;
  parentMemberId?: string;
  harness?: string;
  repo?: string;
}

export function addSetMember(hub: Hub, setRef: string, agentId: string, opts: AddMemberOpts = {}): { member: SetMemberRow; token: string; set: SetRow } {
  const set = findSet(hub, setRef);
  if (set.status !== 'active') throw new ToolError('set_closed', 'El set está cerrado; no admite miembros nuevos.', undefined, 409);
  if (!one(hub.db, 'SELECT 1 FROM agents WHERE id = ? AND disabled_at IS NULL', agentId)) throw new ToolError('unknown_agent', `No existe el agente activo «${agentId}».`, undefined, 404);
  const role = opts.role ?? 'member';
  if (!(SET_ROLES as readonly string[]).includes(role)) throw new ToolError('bad_request', 'role debe ser lead, member o subagent.');
  const name = (opts.name ?? agentId).trim();
  if (!name || name.length > 100 || /[\x00-\x1f]/.test(name)) throw new ToolError('bad_request', 'Nombre de miembro inválido (1..100, sin controles).');
  if (one(hub.db, 'SELECT 1 FROM set_members WHERE set_id = ? AND name = ?', set.id, name)) throw new ToolError('member_exists', `El set ya tiene un miembro llamado «${name}».`, undefined, 409);
  let parent: SetMemberRow | undefined;
  if (opts.parentMemberId) {
    parent = one<SetMemberRow>(hub.db, 'SELECT * FROM set_members WHERE id = ? AND set_id = ? AND retired_at IS NULL', opts.parentMemberId, set.id);
    if (!parent) throw new ToolError('unknown_member', `No existe el miembro ${opts.parentMemberId} en este set.`, undefined, 404);
  }
  const ordinal = one<{ n: number }>(hub.db, 'SELECT COALESCE(MAX(ordinal), -1) + 1 AS n FROM set_members WHERE set_id = ?', set.id)!.n;
  const id = newId('mem');
  const token = generateSetToken();
  const hash = hashKey(token);
  const now = Date.now();
  run(
    hub.db,
    `INSERT INTO set_members (id, set_id, agent_id, name, role, parent_member_id, token_hash, ordinal, harness, repo, activity, activity_at, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,'idle',?,?)`,
    id, set.id, agentId, name, role, parent?.id ?? null, hash, ordinal, opts.harness ?? null, opts.repo ?? null, now, now,
  );
  // El token y su hash NUNCA van a la auditoría; solo el id del miembro.
  audit(hub, null, null, 'set_member_added', `${set.id}/${id}`);
  return { member: one<SetMemberRow>(hub.db, 'SELECT * FROM set_members WHERE id = ?', id)!, token, set };
}

export function listSetMembers(hub: Hub, setRef?: string) {
  const filter = setRef ? findSet(hub, setRef) : null;
  const rows = all<SetMemberRow>(
    hub.db,
    `SELECT * FROM set_members ${filter ? 'WHERE set_id = ?' : ''} ORDER BY set_id, ordinal, id`,
    ...(filter ? [filter.id] : []),
  );
  const setNames = new Map(all<{ id: string; name: string }>(hub.db, 'SELECT id, name FROM sets').map((s) => [s.id, s.name]));
  // Columnas explícitas: nunca token_hash ni token.
  return rows.map((m) => ({
    id: m.id, setId: m.set_id, setName: setNames.get(m.set_id) ?? m.set_id, agentId: m.agent_id, name: m.name, role: m.role,
    parentMemberId: m.parent_member_id, ordinal: m.ordinal, sessionId: m.session_id, harness: m.harness, repo: m.repo,
    activity: m.activity, activityAt: iso(m.activity_at), retired: m.retired_at !== null, createdAt: iso(m.created_at),
  }));
}

export function listProposalsAdmin(hub: Hub, state?: string) {
  if (state !== undefined && !['pending', 'approved', 'rejected'].includes(state)) throw new ToolError('bad_request', 'state debe ser pending, approved o rejected.');
  const rows = all<ProposalRow>(
    hub.db,
    `SELECT p.*, m.name AS author_name, s.name AS set_name
       FROM proposals p JOIN set_members m ON m.id = p.author_member_id JOIN sets s ON s.id = p.set_id
      ${state ? 'WHERE p.status = ?' : ''} ORDER BY p.created_at, p.id`,
    ...(state ? [state] : []),
  );
  return rows.map((p) => ({
    id: p.id, proposalId: p.id, setId: p.set_id, setName: p.set_name, kind: p.kind, title: p.title, proposal: p.body,
    status: p.status, authorMemberId: p.author_member_id, author: p.author_name, decidedBy: p.decided_by,
    createdAt: iso(p.created_at), decidedAt: iso(p.decided_at),
  }));
}

export function decideProposal(hub: Hub, id: string, decision: 'approved' | 'rejected', decidedBy = 'cli') {
  const p = one<ProposalRow>(hub.db, 'SELECT * FROM proposals WHERE id = ?', id);
  if (!p) throw new ToolError('unknown_proposal', `No existe la propuesta ${id}.`, undefined, 404);
  if (p.status !== 'pending') throw new ToolError('proposal_already_decided', `La propuesta ${id} ya fue decidida (${p.status}).`, undefined, 409);
  const now = Date.now();
  const changed = Number(run(hub.db, `UPDATE proposals SET status = ?, decided_by = ?, decided_at = ? WHERE id = ? AND status = 'pending'`, decision, decidedBy, now, id).changes);
  if (!changed) throw new ToolError('proposal_already_decided', `La propuesta ${id} ya fue decidida.`, undefined, 409);
  audit(hub, null, null, 'proposal_decided', `${id} ${decision}`);
  return { proposalId: id, status: decision, decidedBy };
}

// ───────────────────────── autenticación y vínculo de sesión ─────────────────────────

export function verifySetToken(hub: Hub, token: string, agentId: string): SetIdentity {
  if (!SET_TOKEN_RE.test(token)) throw new ToolError('invalid_set_token', 'Token de set inválido.', undefined, 401);
  const row = one<SetRow & SetMemberRow & { set_id2: string; set_name: string; set_status: string; set_created_at: number; set_closed_at: number | null }>(
    hub.db,
    `SELECT m.*, s.id AS set_id2, s.name AS set_name, s.status AS set_status, s.created_at AS set_created_at, s.closed_at AS set_closed_at
       FROM set_members m JOIN sets s ON s.id = m.set_id
      WHERE m.token_hash = ?`,
    hashKey(token),
  );
  if (!row || row.retired_at !== null) throw new ToolError('invalid_set_token', 'Token de set desconocido o retirado.', undefined, 401);
  if (row.agent_id !== agentId) throw new ToolError('set_agent_mismatch', 'Este token de set pertenece a otro agente.', undefined, 403);
  if (row.set_status !== 'active') throw new ToolError('set_closed', 'El set está cerrado.', undefined, 403);
  const set: SetRow = { id: row.set_id, name: row.set_name, status: row.set_status, created_at: row.set_created_at, closed_at: row.set_closed_at };
  const { set_name: _n, set_status: _s, set_created_at: _c, set_closed_at: _cl, set_id2: _i, ...member } = row;
  return { set, member: member as SetMemberRow };
}

/** Vincula una sesión a un miembro de un set activo; una sesión no puede estar en dos sets activos. */
export function bindSessionToMember(hub: Hub, ident: SetIdentity, sessionId: string, now = Date.now()): SetMemberRow {
  const quick = one<{ session_id: string; set_id: string; member_id: string }>(hub.db, 'SELECT * FROM set_member_sessions WHERE session_id = ?', sessionId);
  if (quick && quick.set_id === ident.set.id && quick.member_id === ident.member.id && ident.member.session_id === sessionId) {
    return one<SetMemberRow>(hub.db, 'SELECT * FROM set_members WHERE id = ?', ident.member.id)!;
  }
  return hub.tx(() => {
    const cur = one<{ session_id: string; set_id: string; member_id: string }>(hub.db, 'SELECT * FROM set_member_sessions WHERE session_id = ?', sessionId);
    const fresh = cur && cur.set_id === ident.set.id && cur.member_id === ident.member.id;
    if (cur && !fresh) {
      const oldSet = one<SetRow>(hub.db, 'SELECT * FROM sets WHERE id = ?', cur.set_id);
      if (!oldSet || oldSet.status === 'active') {
        throw new ToolError('session_bound', 'Esta sesión ya está vinculada a otro miembro de un set activo.', undefined, 409);
      }
      run(hub.db, 'UPDATE set_member_sessions SET set_id = ?, member_id = ?, linked_at = ? WHERE session_id = ?', ident.set.id, ident.member.id, now, sessionId);
    } else if (!cur) {
      run(hub.db, 'INSERT INTO set_member_sessions (session_id, set_id, member_id, linked_at) VALUES (?,?,?,?)', sessionId, ident.set.id, ident.member.id, now);
    }
    run(hub.db, 'UPDATE set_members SET session_id = ? WHERE id = ? AND set_id = ?', sessionId, ident.member.id, ident.set.id);
    const member = one<SetMemberRow>(hub.db, 'SELECT * FROM set_members WHERE id = ?', ident.member.id)!;
    if (!fresh) {
      audit(hub, ident.member.agent_id, sessionId, 'set_session_bound', `${ident.set.id}/${ident.member.id}`);
      ident.member = member; // cachea la sesión vinculada para las siguientes peticiones de esta conexión
    }
    return member;
  });
}

function requireSet(ctx: Ctx): SetIdentity {
  if (!ctx.set) throw new ToolError('set_token_required', 'Esta herramienta requiere la cabecera X-Intercom-Set-Token de un miembro activo del set.', undefined, 400);
  return ctx.set;
}

function setActivity(hub: Hub, memberId: string, state: string, now: number): void {
  run(hub.db, 'UPDATE set_members SET activity = ?, activity_at = ? WHERE id = ?', state, now, memberId);
}

function beginSetTool(ctx: Ctx): { set: SetRow; member: SetMemberRow } {
  const ident = requireSet(ctx);
  setActivity(ctx.hub, ident.member.id, 'busy', ctx.now);
  ident.member.activity = 'busy';
  ident.member.activity_at = ctx.now;
  return ident;
}

function memberInSet(hub: Hub, setId: string, memberId: string): SetMemberRow | undefined {
  return one<SetMemberRow>(hub.db, 'SELECT * FROM set_members WHERE id = ? AND set_id = ?', memberId, setId);
}

function memberLabel(hub: Hub, member: SetMemberRow): string {
  if (member.session_id) {
    const s = one<{ agent_id: string; name: string }>(hub.db, 'SELECT agent_id, name FROM sessions WHERE id = ?', member.session_id);
    if (s) return labelOf(s);
  }
  return `${member.agent_id}/${member.name}`;
}

function targetSessionOf(hub: Hub, member: SetMemberRow): SessionRow | undefined {
  if (member.session_id) {
    const s = one<SessionRow & { disabled_at: number | null }>(
      hub.db,
      `SELECT s.*, a.disabled_at AS disabled_at FROM sessions s JOIN agents a ON a.id = s.agent_id WHERE s.id = ? AND s.retired_at IS NULL`,
      member.session_id,
    );
    if (s && s.disabled_at === null) return s as SessionRow;
  }
  return one<SessionRow>(
    hub.db,
    `SELECT s.* FROM set_member_sessions ms JOIN sessions s ON s.id = ms.session_id JOIN agents a ON a.id = s.agent_id
      WHERE ms.set_id = ? AND ms.member_id = ? AND s.retired_at IS NULL AND a.disabled_at IS NULL
      ORDER BY ms.linked_at DESC LIMIT 1`,
    member.set_id, member.id,
  );
}

function memberSessionIds(hub: Hub, member: SetMemberRow): string[] {
  const rows = all<{ session_id: string }>(
    hub.db,
    `SELECT session_id FROM set_member_sessions WHERE set_id = ? AND member_id = ?
     UNION SELECT session_id FROM set_members WHERE id = ? AND set_id = ? AND session_id IS NOT NULL
     ORDER BY session_id`,
    member.set_id, member.id, member.id, member.set_id,
  );
  return rows.map((r) => r.session_id);
}

function memberView(hub: Hub, m: SetMemberRow, withSessions = false) {
  return {
    memberId: m.id,
    setId: m.set_id,
    agentId: m.agent_id,
    name: m.name,
    role: m.role,
    parentMemberId: m.parent_member_id,
    sessionId: m.session_id,
    ...(withSessions ? { sessionIds: memberSessionIds(hub, m) } : {}),
    harness: m.harness,
    repo: m.repo,
    activity: m.activity,
    activityAt: iso(m.activity_at),
  };
}

// ───────────────────────── pointers al buzón normal ─────────────────────────

/**
 * Deja un aviso `kind: "pointer"` en el buzón normal de la sesión vinculada al miembro destino. Aplica la política
 * de entrada y el freno de bucles de la sesión, así que un aviso retenido queda con wake=0 y held_reason. Si el
 * miembro no tiene sesión vinculada, no se crea aviso y se devuelve `no_session`.
 */
function createSetPointer(hub: Hub, o: PointerOpts): PointerResult {
  const target = targetSessionOf(hub, o.targetMember);
  if (!target) return { status: 'no_session', notificationId: null, wake: false, heldReason: null, sessionId: null, targetLabel: memberLabel(hub, o.targetMember) };
  const targetLabel = labelOf(target);
  const pending = one<{ n: number }>(hub.db, `SELECT COUNT(*) AS n FROM messages WHERE to_session = ? AND state IN ('queued','delivered')`, target.id)!.n;
  if (pending >= hub.cfg.maxPendingPerSession) return { status: 'inbox_full', notificationId: null, wake: false, heldReason: 'inbox_full', sessionId: target.id, targetLabel };
  let d: { wake: boolean; reason: string | null };
  try {
    d = decide(hub, target, o.fromLabel, o.solicited === true, o.now);
  } catch (e) {
    if (o.throwOnOff === false && e instanceof ToolError && e.code === 'peer_not_accepting') {
      return { status: 'blocked', notificationId: null, wake: false, heldReason: 'peer_not_accepting', sessionId: target.id, targetLabel };
    }
    throw e;
  }
  if (o.loopGuard !== false && o.fromSessionId && o.fromSessionId !== target.id) {
    const loop = loopStep(hub, o.fromSessionId, target.id, o.now);
    if (loop.paused) d = { wake: false, reason: 'freno_de_bucle' };
    if (loop.justPaused) {
      const note = `Conversación pausada entre ${o.fromLabel} y ${targetLabel}: ${loop.count} avisos seguidos sin que intervenga una persona. Los mensajes siguen guardándose, pero no despiertan a nadie hasta que una persona escriba en uno de los dos chats o pulse «Reanudar» en el panel.`;
      systemNotice(hub, o.fromSessionId, note, o.now);
      systemNotice(hub, target.id, note, o.now);
      audit(hub, null, o.fromSessionId, 'loop_paused', `${o.fromLabel} <-> ${targetLabel} (${loop.count})`);
    }
  }
  const mid = newId('msg');
  run(
    hub.db,
    `INSERT INTO messages (id, kind, from_session, from_label, to_session, mode, body, context, state, created_at, wake, held_reason)
     VALUES (?, 'pointer', ?, ?, ?, 'notify', ?, ?, 'queued', ?, ?, ?)`,
    mid, o.fromSessionId, o.fromLabel, target.id, o.body, JSON.stringify(o.context), o.now, d.wake ? 1 : 0, d.reason,
  );
  return { status: d.wake ? 'queued' : 'held', notificationId: mid, wake: d.wake, heldReason: d.reason, sessionId: target.id, targetLabel };
}

function pointerDeliveryView(
  status: string | null,
  heldReason: string | null,
  notificationId: string | null,
  targetSessionId: string | null,
  targetLabel: string | null,
) {
  const st = status ?? 'queued';
  const note =
    st === 'no_session'
      ? 'El miembro destino no tiene una sesión vinculada: el mensaje queda en el set y se avisará cuando se vincule o llame a turn_finished.'
      : st === 'inbox_full'
        ? 'El buzón de la sesión destino está lleno: el mensaje queda en el set sin aviso nuevo.'
        : st === 'blocked'
          ? `${targetLabel ?? 'El destino'} no admite avisos ahora (política «off»): el mensaje queda en el set sin aviso.`
          : st === 'broadcast'
            ? 'Difusión a todos los miembros del set: no genera aviso push.'
            : st === 'held' && heldReason
              ? heldNote(heldReason as HeldReason, targetLabel ?? 'el destino')
              : null;
  return {
    status: st,
    notificationId,
    targetSessionId,
    wake: st === 'queued',
    heldReason,
    ...(note ? { note } : {}),
  };
}

// ───────────────────────── mensajes de set ─────────────────────────

function messageResponseStatus(row: SetMessageRow, hasReply: boolean): string {
  if (!row.recipient_member_id) return 'broadcast';
  if (hasReply) return 'answered';
  if (row.delivered_at !== null) return 'delivered_no_reply_yet';
  return 'queued';
}

function setMessageView(row: SetMessageReadRow) {
  const hasReply = !!row.has_reply;
  return {
    id: row.id,
    messageId: row.id,
    setId: row.set_id,
    fromMemberId: row.sender_member_id,
    fromMember: row.sender_name,
    toMemberId: row.recipient_member_id,
    toMember: row.recipient_name,
    kind: row.kind,
    message: row.body,
    body: row.body,
    replyTo: row.reply_to,
    idempotencyKey: row.idempotency_key,
    createdAt: iso(row.created_at),
    deliveredAt: iso(row.delivered_at),
    notifiedAt: iso(row.notified_at),
    notifyStatus: row.notify_status,
    heldReason: row.held_reason,
    pointerMessageId: row.pointer_message_id,
    responseStatus: messageResponseStatus(row, hasReply),
    reply: row.reply_body,
  };
}

function loadSetMessage(hub: Hub, id: string): SetMessageRow {
  return one<SetMessageRow>(hub.db, 'SELECT * FROM set_messages WHERE id = ?', id)!;
}

function readRowOf(hub: Hub, row: SetMessageRow): SetMessageReadRow {
  const sender = one<{ name: string }>(hub.db, 'SELECT name FROM set_members WHERE id = ?', row.sender_member_id);
  const recipient = row.recipient_member_id ? one<{ name: string }>(hub.db, 'SELECT name FROM set_members WHERE id = ?', row.recipient_member_id) : undefined;
  const reply = one<{ body: string }>(hub.db, 'SELECT body FROM set_messages WHERE reply_to = ? ORDER BY created_at DESC, rowid DESC LIMIT 1', row.id);
  return { ...row, sender_name: sender?.name ?? row.sender_member_id, recipient_name: recipient?.name ?? null, has_reply: reply ? 1 : 0, reply_body: reply?.body ?? null };
}

function setMessageSendView(hub: Hub, row: SetMessageRow, duplicate: boolean) {
  const targetName = row.recipient_member_id ? one<{ name: string }>(hub.db, 'SELECT name FROM set_members WHERE id = ?', row.recipient_member_id)?.name ?? null : null;
  const view = setMessageView(readRowOf(hub, row));
  return {
    ...view,
    duplicate,
    stored: true,
    delivery: pointerDeliveryView(row.notify_status, row.held_reason, row.pointer_message_id, row.pointer_session_id, targetName),
  };
}

function setMessagePointerText(set: SetRow, senderName: string, id: string, kind: string, body: string): string {
  return `[set ${set.name}] ${senderName} envió un mensaje (${kind}, ${id}). Léelo con set_messages_read y responde con set_message_send.\n\n${clip(body, 1000)}`;
}

export function setContextTool(ctx: Ctx) {
  const ident = beginSetTool(ctx);
  const { hub } = ctx;
  const set = ident.set;
  const member = one<SetMemberRow>(hub.db, 'SELECT * FROM set_members WHERE id = ?', ident.member.id)!;
  const members = all<SetMemberRow>(hub.db, `SELECT * FROM set_members WHERE set_id = ? AND role != 'subagent' AND retired_at IS NULL ORDER BY ordinal, id`, set.id);
  const subagents = all<SetMemberRow>(hub.db, `SELECT * FROM set_members WHERE set_id = ? AND role = 'subagent' AND retired_at IS NULL ORDER BY ordinal, id`, set.id);
  const tasks = all<SetTaskRow>(hub.db, 'SELECT * FROM tasks WHERE set_id = ? ORDER BY created_at, rowid', set.id).map((t) => setTaskView(hub, t));
  return {
    setId: set.id,
    memberId: member.id,
    set: { id: set.id, name: set.name, status: set.status, createdAt: iso(set.created_at) },
    member: memberView(hub, member, true),
    members: members.map((m) => memberView(hub, m)),
    subagents: subagents.map((m) => ({ ...memberView(hub, m), parentMemberId: m.parent_member_id })),
    tasks,
    instructions:
      'Coordina con los miembros de este set. Los subagentes aparecen aparte en subagents y no son miembros principales. ' +
      'set_message_send usa delivery principal por defecto: deja el mensaje en el set y un aviso en el buzón normal de la sesión vinculada del destinatario; delivery subagent no está disponible en el hub. ' +
      'Usa set_messages_read(afterId, limit) para leer y responder con replyTo. Si un mensaje tiene notifyStatus held o no_session, no insistas: se avisará cuando la sesión destino esté disponible o llame a turn_finished. ' +
      'Si una tarea tiene pendingHandoffId, no la actualices hasta que el destino confirme con set_task_handoff_confirm. ' +
      'Las propuestas (proposal_create) las aprueba o rechaza una persona desde la CLI; no hay herramienta para decidirlas. ' +
      'Para consultar otro set activo usa list_sets, cross_set_send, cross_set_wait, cross_set_inbox y cross_set_reply. ' +
      'Al terminar tu turno llama a turn_finished para marcar el miembro libre y despachar avisos pendientes.',
  };
}

export function setMessageSend(ctx: Ctx, a: {
  toMemberId?: string;
  replyTo?: string;
  kind?: string;
  delivery?: string;
  message: string;
  idempotencyKey?: string;
}) {
  const ident = beginSetTool(ctx);
  const { hub, now } = ctx;
  const set = ident.set;
  const me = ident.member;
  const delivery = a.delivery ?? 'principal';
  if (!['principal', 'subagent'].includes(delivery)) throw new ToolError('bad_request', 'delivery debe ser principal o subagent.');
  if (delivery === 'subagent') throw new ToolError('unsupported_delivery', 'delivery "subagent" no está disponible en el hub; usa delivery "principal".', undefined, 400);
  const kind = a.kind ?? 'message';
  if (!(SET_MESSAGE_KINDS as readonly string[]).includes(kind)) throw new ToolError('bad_request', 'kind debe ser message, decision, blocker o result.');
  if (typeof a.message !== 'string' || !a.message.trim()) throw new ToolError('bad_request', 'Falta `message` o está vacío.');
  if (a.message.length > hub.cfg.maxSetMessageChars) {
    throw new ToolError('message_too_large', `El mensaje pasa de ${hub.cfg.maxSetMessageChars} caracteres; usa un adjunto o resume.`, undefined, 413);
  }
  const idem = typeof a.idempotencyKey === 'string' && a.idempotencyKey.trim() ? a.idempotencyKey.trim().slice(0, 120) : null;
  if (idem) {
    const prev = one<SetMessageRow>(hub.db, 'SELECT * FROM set_messages WHERE set_id = ? AND sender_member_id = ? AND idempotency_key = ?', set.id, me.id, idem);
    if (prev) return setMessageSendView(hub, prev, true);
  }

  let recipient: SetMemberRow | null = null;
  if (a.replyTo) {
    const orig = one<SetMessageRow>(hub.db, 'SELECT * FROM set_messages WHERE id = ? AND set_id = ?', a.replyTo, set.id);
    if (!orig || orig.recipient_member_id !== me.id) {
      throw new ToolError('not_recipient', 'Solo puedes responder a un mensaje dirigido a ESTE miembro.', undefined, 404);
    }
    if (orig.reply_to !== null) throw new ToolError('bad_request', 'No se puede responder a una respuesta; responde al mensaje original.');
    if (one(hub.db, 'SELECT 1 FROM set_messages WHERE reply_to = ? LIMIT 1', orig.id)) {
      throw new ToolError('already_replied', 'Ese mensaje ya fue respondido.', undefined, 409);
    }
    if (a.toMemberId && a.toMemberId !== orig.sender_member_id) {
      throw new ToolError('peer_mismatch', 'toMemberId no coincide con el emisor del mensaje respondido.', undefined, 400);
    }
    recipient = memberInSet(hub, set.id, orig.sender_member_id) ?? null;
    if (!recipient || recipient.retired_at !== null) throw new ToolError('unknown_member', 'El emisor original ya no está activo en este set.', undefined, 404);
  } else if (a.toMemberId) {
    const target = memberInSet(hub, set.id, a.toMemberId);
    if (!target || target.retired_at !== null) throw new ToolError('unknown_member', `No existe el miembro ${a.toMemberId} en este set.`, undefined, 404);
    recipient = target;
  }
  if (recipient && recipient.id === me.id) throw new ToolError('cannot_message_self', 'No puedes enviarte un mensaje a ti mismo.', undefined, 400);

  const msgId = newId('setmsg');
  const senderName = me.name;
  const result = hub.tx(() => {
    if (recipient) {
      const p = createSetPointer(hub, {
        setId: set.id,
        fromSessionId: ctx.session.id,
        fromLabel: labelOf(ctx.session),
        targetMember: recipient!,
        body: setMessagePointerText(set, senderName, msgId, kind, a.message),
        context: [{ kind: 'set_message', title: `${set.name}: ${kind}`, uri: `intercom://sets/${set.id}/messages/${msgId}` }],
        solicited: !!a.replyTo,
        loopGuard: true,
        throwOnOff: true,
        now,
      });
      run(
        hub.db,
        `INSERT INTO set_messages (id, set_id, sender_member_id, recipient_member_id, reply_to, kind, body, idempotency_key, created_at, notified_at, notify_status, held_reason, pointer_message_id, pointer_session_id)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        msgId, set.id, me.id, recipient.id, a.replyTo ?? null, kind, a.message, idem, now,
        p.notificationId ? now : null, p.status, p.heldReason, p.notificationId, p.sessionId,
      );
      audit(hub, ctx.agent.id, ctx.session.id, 'set_message_sent', `${msgId} -> ${recipient.id}`);
      return { row: loadSetMessage(hub, msgId), pointer: p };
    }
    run(
      hub.db,
      `INSERT INTO set_messages (id, set_id, sender_member_id, recipient_member_id, reply_to, kind, body, idempotency_key, created_at, notify_status)
       VALUES (?,?,?,NULL,NULL,?,?,?,?,'broadcast')`,
      msgId, set.id, me.id, kind, a.message, idem, now,
    );
    audit(hub, ctx.agent.id, ctx.session.id, 'set_message_sent', `${msgId} -> ${set.id}/*`);
    return { row: loadSetMessage(hub, msgId), pointer: null as PointerResult | null };
  });
  if (result.pointer?.sessionId) hub.wake(result.pointer.sessionId, result.pointer.wake);
  return setMessageSendView(hub, result.row, false);
}

export function setMessagesRead(ctx: Ctx, a: { afterId?: string; limit?: number }) {
  const ident = beginSetTool(ctx);
  const { hub } = ctx;
  const set = ident.set;
  const me = ident.member;
  const limit = Math.max(1, Math.min(200, Number.isInteger(a.limit) ? a.limit! : 50));
  let cursor: number | undefined;
  if (a.afterId) {
    const cur = one<{ rid: number }>(hub.db, 'SELECT rowid AS rid FROM set_messages WHERE id = ? AND set_id = ?', a.afterId, set.id);
    if (!cur) throw new ToolError('invalid_cursor', 'afterId no es un mensaje de este set.', undefined, 400);
    cursor = cur.rid;
  }
  const rows = all<SetMessageReadRow & { rid: number }>(
    hub.db,
    `SELECT m.rowid AS rid, m.*, sm.name AS sender_name, rm.name AS recipient_name,
            (SELECT 1 FROM set_messages r WHERE r.reply_to = m.id LIMIT 1) AS has_reply,
            (SELECT r.body FROM set_messages r WHERE r.reply_to = m.id ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1) AS reply_body
       FROM set_messages m
       JOIN set_members sm ON sm.id = m.sender_member_id
       LEFT JOIN set_members rm ON rm.id = m.recipient_member_id
      WHERE m.set_id = ? AND (m.recipient_member_id IS NULL OR m.recipient_member_id = ? OR m.sender_member_id = ?)
        ${cursor !== undefined ? 'AND m.rowid > ?' : ''}
      ORDER BY m.rowid LIMIT ?`,
    set.id, me.id, me.id, ...(cursor !== undefined ? [cursor] : []), limit + 1,
  );
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const t = Date.now();
  for (const r of page) {
    if (r.recipient_member_id === me.id && r.delivered_at === null) {
      run(hub.db, 'UPDATE set_messages SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL', t, r.id);
      r.delivered_at = t;
    }
  }
  const last = page.at(-1)?.id ?? a.afterId ?? null;
  return { messages: page.map((r) => setMessageView(r)), nextAfterId: last, hasMore, count: page.length };
}

// ───────────────────────── tareas de set y traspaso ─────────────────────────

function pendingHandoffId(hub: Hub, taskId: string): string | null {
  return one<{ id: string }>(hub.db, `SELECT id FROM task_handoffs WHERE task_id = ? AND status = 'awaiting_confirmation' ORDER BY created_at DESC LIMIT 1`, taskId)?.id ?? null;
}

function taskEventsView(hub: Hub, taskId: string) {
  const rows = all<TaskEventRow>(hub.db, 'SELECT * FROM task_events WHERE task_id = ? ORDER BY id', taskId);
  return rows.map((e) => ({
    eventId: e.id, eventKind: e.event_kind, actorKind: e.actor_kind, actorMemberId: e.actor_member_id,
    oldStatus: e.old_status, newStatus: e.new_status, oldAssigneeId: e.old_assignee_id, newAssigneeId: e.new_assignee_id,
    note: e.note, createdAt: iso(e.created_at),
  }));
}

function setTaskView(hub: Hub, t: SetTaskRow) {
  const assignee = t.assignee_member_id ? one<{ name: string }>(hub.db, 'SELECT name FROM set_members WHERE id = ?', t.assignee_member_id) : undefined;
  const creator = t.created_member_id ? one<{ name: string }>(hub.db, 'SELECT name FROM set_members WHERE id = ?', t.created_member_id) : undefined;
  return {
    id: t.id,
    taskId: t.id,
    title: t.title,
    instructions: t.instructions ?? '',
    status: t.status ?? 'todo',
    assigneeMemberId: t.assignee_member_id,
    assignee: assignee?.name ?? null,
    createdMemberId: t.created_member_id,
    createdBy: creator?.name ?? null,
    generation: t.generation,
    pendingHandoffId: pendingHandoffId(hub, t.id),
    createdAt: iso(t.created_at),
    updatedAt: iso(t.updated_at),
    events: taskEventsView(hub, t.id),
  };
}

function loadSetTask(hub: Hub, setId: string, taskId: string): SetTaskRow | undefined {
  return one<SetTaskRow>(hub.db, 'SELECT * FROM tasks WHERE id = ? AND set_id = ?', taskId, setId);
}

export function setTasksList(ctx: Ctx) {
  const ident = beginSetTool(ctx);
  const rows = all<SetTaskRow>(ctx.hub.db, 'SELECT * FROM tasks WHERE set_id = ? ORDER BY created_at, rowid', ident.set.id);
  return { tasks: rows.map((t) => setTaskView(ctx.hub, t)) };
}

export function setTaskCreate(ctx: Ctx, a: { assigneeMemberId: string; title: string; instructions: string; idempotencyKey?: string }) {
  const ident = beginSetTool(ctx);
  const { hub, now } = ctx;
  const set = ident.set;
  const me = ident.member;
  if (me.role !== 'lead') throw new ToolError('not_lead', 'Solo el miembro lead del set puede asignar tareas.', undefined, 403);
  if (typeof a.assigneeMemberId !== 'string' || !a.assigneeMemberId.trim()) throw new ToolError('bad_request', 'Falta assigneeMemberId.');
  if (typeof a.title !== 'string' || !a.title.trim() || a.title.length > 200) throw new ToolError('bad_request', 'title debe tener entre 1 y 200 caracteres.');
  if (typeof a.instructions !== 'string' || !a.instructions.trim()) throw new ToolError('bad_request', 'Falta instructions.');
  if (a.instructions.length > MAX_TASK_CHARS) throw new ToolError('message_too_large', `instructions pasa de ${MAX_TASK_CHARS} caracteres.`, undefined, 413);
  const idem = typeof a.idempotencyKey === 'string' && a.idempotencyKey.trim() ? a.idempotencyKey.trim().slice(0, 120) : null;
  if (idem) {
    const prev = one<SetTaskRow>(hub.db, 'SELECT * FROM tasks WHERE set_id = ? AND idempotency_key = ?', set.id, idem);
    if (prev) return { ...setTaskView(hub, prev), duplicate: true, delivery: null };
  }
  const assignee = memberInSet(hub, set.id, a.assigneeMemberId.trim());
  if (!assignee || assignee.retired_at !== null) throw new ToolError('unknown_member', `No existe el miembro ${a.assigneeMemberId} en este set.`, undefined, 404);
  if (one<{ n: number }>(hub.db, `SELECT COUNT(*) AS n FROM tasks WHERE set_id = ? AND status != 'done'`, set.id)!.n >= hub.cfg.maxOpenTasks) {
    throw new ToolError('too_many_tasks', 'Hay demasiadas tareas abiertas en este set; completa algunas.', undefined, 429);
  }
  const id = newId('tsk');
  const result = hub.tx(() => {
    run(
      hub.db,
      `INSERT INTO tasks (id, title, description, state, deps, created_by, created_at, tags, created_session, set_id, assignee_member_id, created_member_id, instructions, status, idempotency_key, updated_at, generation)
       VALUES (?, ?, '', 'open', '[]', ?, ?, '[]', ?, ?, ?, ?, ?, 'todo', ?, ?, 0)`,
      id, a.title.trim(), `${me.agent_id}/${me.name}`, now, ctx.session.id, set.id, assignee.id, me.id, a.instructions, idem, now,
    );
    run(
      hub.db,
      `INSERT INTO task_events (set_id, task_id, actor_kind, actor_member_id, event_kind, old_status, new_status, old_assignee_id, new_assignee_id, created_at)
       VALUES (?,?,'agent',?,'created',NULL,'todo',NULL,?,?)`,
      set.id, id, me.id, assignee.id, now,
    );
    const p = createSetPointer(hub, {
      setId: set.id,
      fromSessionId: ctx.session.id,
      fromLabel: labelOf(ctx.session),
      targetMember: assignee,
      body: `[set ${set.name}] Tarea asignada ${id}: ${a.title.trim()}\n\n${clip(a.instructions, 1000)}\n\nUsa set_tasks_list y set_task_update.`,
      context: [{ kind: 'set_task', title: a.title.trim().slice(0, 200), uri: `intercom://sets/${set.id}/tasks/${id}` }],
      solicited: false,
      loopGuard: true,
      throwOnOff: true,
      now,
    });
    audit(hub, ctx.agent.id, ctx.session.id, 'set_task_created', `${id} -> ${assignee.id}`);
    return { task: loadSetTask(hub, set.id, id)!, pointer: p };
  });
  if (result.pointer.sessionId) hub.wake(result.pointer.sessionId, result.pointer.wake);
  return {
    ...setTaskView(hub, result.task),
    duplicate: false,
    delivery: pointerDeliveryView(result.pointer.status, result.pointer.heldReason, result.pointer.notificationId, result.pointer.sessionId, result.pointer.targetLabel),
  };
}

export function setTaskUpdate(ctx: Ctx, a: { taskId: string; status: string; note?: string; progress?: string }) {
  const ident = beginSetTool(ctx);
  const { hub, now } = ctx;
  const set = ident.set;
  const me = ident.member;
  const status = a.status;
  if (!['todo', 'in_progress', 'blocked', 'done'].includes(status)) throw new ToolError('bad_request', 'status debe ser todo, in_progress, blocked o done.');
  const rawNote = a.note ?? a.progress;
  if (rawNote !== undefined && typeof rawNote !== 'string') throw new ToolError('bad_request', 'note debe ser texto.');
  const note = typeof rawNote === 'string' ? rawNote.trim() : '';
  if (note.length > hub.cfg.maxSetMessageChars) throw new ToolError('message_too_large', `La nota pasa de ${hub.cfg.maxSetMessageChars} caracteres.`, undefined, 413);
  const task = loadSetTask(hub, set.id, a.taskId);
  if (!task) throw new ToolError('unknown_task', `No existe la tarea ${a.taskId} en este set.`, undefined, 404);
  if (task.assignee_member_id !== me.id) throw new ToolError('not_assignee', 'Solo el responsable actual puede actualizar esta tarea.', undefined, 403);
  const updated = hub.tx(() => {
    if (pendingHandoffId(hub, task.id)) throw new ToolError('task_handoff_pending', 'La tarea tiene un traspaso pendiente de confirmación; espera a que el destino lo confirme o se cancele.', undefined, 409);
    const fresh = loadSetTask(hub, set.id, task.id)!;
    const oldStatus = fresh.status ?? 'todo';
    const changed = oldStatus !== status;
    run(hub.db, `UPDATE tasks SET status = ?, updated_at = ?, completed_at = CASE WHEN ? = 'done' THEN COALESCE(completed_at, ?) ELSE NULL END WHERE id = ? AND set_id = ?`, status, now, status, now, task.id, set.id);
    if (changed) {
      run(
        hub.db,
        `INSERT INTO task_events (set_id, task_id, actor_kind, actor_member_id, event_kind, old_status, new_status, old_assignee_id, new_assignee_id, created_at)
         VALUES (?,?,'agent',?,'status',?,?,?,?,?)`,
        set.id, task.id, me.id, oldStatus, status, me.id, me.id, now,
      );
    }
    if (note) {
      run(
        hub.db,
        `INSERT INTO task_events (set_id, task_id, actor_kind, actor_member_id, event_kind, old_status, new_status, old_assignee_id, new_assignee_id, note, created_at)
         VALUES (?,?,'agent',?,'note',?,?,?,?,?,?)`,
        set.id, task.id, me.id, status, status, me.id, me.id, note.slice(0, hub.cfg.maxSetMessageChars), now,
      );
      run(hub.db, 'INSERT INTO task_progress (id, task_id, author, note, created_at) VALUES (?,?,?,?,?)', newId('prg'), task.id, `${me.agent_id}/${me.name}`, note.slice(0, 2000), now);
    }
    audit(hub, ctx.agent.id, ctx.session.id, 'set_task_updated', `${task.id} ${status}`);
    return loadSetTask(hub, set.id, task.id)!;
  });
  return { taskId: task.id, status, updated: true, note: note || null, task: setTaskView(hub, updated) };
}

function validateHandoffArgs(raw: unknown, allowed: string[]): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ToolError('invalid_arguments', 'El cuerpo debe ser un objeto JSON.');
  const rec = raw as Record<string, unknown>;
  for (const k of Object.keys(rec)) {
    if (!allowed.includes(k)) throw new ToolError('invalid_arguments', `El argumento «${k}» no existe en esta operación.`);
  }
  return rec;
}

function handoffView(hub: Hub, h: TaskHandoffRow, duplicate: boolean, targetLabel?: string | null) {
  return {
    transferId: h.id,
    taskId: h.task_id,
    setId: h.set_id,
    sourceMemberId: h.source_member_id,
    destinationMemberId: h.destination_member_id,
    generation: h.generation,
    status: h.status,
    duplicate,
    delivery: pointerDeliveryView(h.notify_status, h.held_reason, h.notification_id, null, targetLabel ?? null),
    createdAt: iso(h.created_at),
    updatedAt: iso(h.updated_at),
    confirmedAt: iso(h.confirmed_at),
  };
}

export function prepareTaskHandoff(ctx: Ctx, taskId: string, rawArgs: unknown) {
  const ident = beginSetTool(ctx);
  const args = validateHandoffArgs(rawArgs, ['destinationMemberId', 'generation', 'idempotencyKey']);
  const { hub, now } = ctx;
  const set = ident.set;
  const me = ident.member;
  const destRaw = args.destinationMemberId;
  if (typeof destRaw !== 'string' || !destRaw.trim()) throw new ToolError('bad_request', 'Falta destinationMemberId.');
  const destinationId = destRaw.trim().slice(0, 100);
  if (args.generation !== undefined && args.generation !== null) {
    if (typeof args.generation !== 'number' || !Number.isInteger(args.generation) || args.generation < 0) throw new ToolError('bad_request', 'generation debe ser un entero ≥ 0.');
  }
  const generation = typeof args.generation === 'number' ? args.generation : undefined;
  let idem: string | null = null;
  if (args.idempotencyKey !== undefined && args.idempotencyKey !== null) {
    if (typeof args.idempotencyKey !== 'string' || !args.idempotencyKey.trim()) throw new ToolError('bad_request', 'idempotencyKey inválido.');
    if (args.idempotencyKey.length > 120) throw new ToolError('bad_request', 'idempotencyKey supera 120 caracteres.');
    idem = args.idempotencyKey.trim();
  }

  const out = hub.tx(() => {
    const task = loadSetTask(hub, set.id, taskId);
    if (!task) throw new ToolError('unknown_task', `No existe la tarea ${taskId} en este set.`, undefined, 404);
    if (me.id !== task.assignee_member_id && me.role !== 'lead') {
      throw new ToolError('not_authorized', 'Solo el responsable actual o el lead del set pueden preparar un traspaso.', undefined, 403);
    }
    const destination = memberInSet(hub, set.id, destinationId);
    if (!destination || destination.retired_at !== null) throw new ToolError('unknown_member', `No existe el miembro ${destinationId} en este set.`, undefined, 404);
    if (destination.id === task.assignee_member_id) throw new ToolError('bad_request', 'El destino del traspaso debe ser otro miembro del set.');
    if (task.status !== 'in_progress') throw new ToolError('task_not_in_progress', 'Solo se pueden traspasar tareas en estado in_progress.', undefined, 409);
    if (generation !== undefined && generation !== task.generation) {
      throw new ToolError('stale_generation', 'La generación de la tarea no coincide con la esperada.', { currentGeneration: task.generation }, 409);
    }
    if (idem) {
      const prev = one<TaskHandoffRow>(hub.db, 'SELECT * FROM task_handoffs WHERE set_id = ? AND task_id = ? AND idempotency_key = ?', set.id, task.id, idem);
      if (prev) {
        if (prev.destination_member_id !== destination.id) throw new ToolError('idempotency_conflict', 'Esa clave de idempotencia ya se usó para otro destino.', undefined, 409);
        return { handoff: prev, duplicate: true, pointer: null as PointerResult | null };
      }
    }
    const pending = one<TaskHandoffRow>(hub.db, `SELECT * FROM task_handoffs WHERE task_id = ? AND status = 'awaiting_confirmation' LIMIT 1`, task.id);
    if (pending) throw new ToolError('handoff_pending', 'La tarea ya tiene un traspaso pendiente de confirmación.', { transferId: pending.id }, 409);
    const source = memberInSet(hub, set.id, task.assignee_member_id!)!;
    const hid = newId('hof');
    run(
      hub.db,
      `INSERT INTO task_handoffs (id, set_id, task_id, source_member_id, destination_member_id, source_session_id, generation, idempotency_key, status, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,'awaiting_confirmation',?,?)`,
      hid, set.id, task.id, source.id, destination.id, source.session_id, task.generation, idem, now, now,
    );
    run(
      hub.db,
      `INSERT INTO task_events (set_id, task_id, actor_kind, actor_member_id, event_kind, old_status, new_status, old_assignee_id, new_assignee_id, note, created_at)
       VALUES (?,?,'agent',?,'handoff_prepared',?,?,?,?,?,?)`,
      set.id, task.id, me.id, task.status, task.status, source.id, destination.id, hid, now,
    );
    const p = createSetPointer(hub, {
      setId: set.id,
      fromSessionId: source.session_id ?? ctx.session.id,
      fromLabel: memberLabel(hub, source),
      targetMember: destination,
      body: `[set ${set.name}] Traspaso de la tarea ${task.id} (${task.title}) preparado por ${source.name}. Léela con set_tasks_list y confírmalo con set_task_handoff_confirm({transferId:"${hid}"}).`,
      context: [{ kind: 'set_task_handoff', title: task.title.slice(0, 200), uri: `intercom://sets/${set.id}/tasks/${task.id}` }],
      solicited: false,
      loopGuard: true,
      throwOnOff: true,
      now,
    });
    run(hub.db, 'UPDATE task_handoffs SET notification_id = ?, notify_status = ?, held_reason = ? WHERE id = ?', p.notificationId, p.status, p.heldReason, hid);
    setActivity(hub, source.id, 'handing_off', now);
    setActivity(hub, destination.id, 'busy', now);
    audit(hub, ctx.agent.id, ctx.session.id, 'set_task_handoff_prepared', `${hid} ${task.id} ${source.id}->${destination.id}`);
    return { handoff: one<TaskHandoffRow>(hub.db, 'SELECT * FROM task_handoffs WHERE id = ?', hid)!, duplicate: false, pointer: p };
  });
  if (out.pointer?.sessionId) hub.wake(out.pointer.sessionId, out.pointer.wake);
  const target = one<{ name: string }>(hub.db, 'SELECT name FROM set_members WHERE id = ?', out.handoff.destination_member_id);
  return handoffView(hub, out.handoff, out.duplicate, target?.name ?? null);
}

export function setTaskHandoffConfirm(ctx: Ctx, a: { transferId: string }) {
  const ident = beginSetTool(ctx);
  const { hub, now } = ctx;
  const set = ident.set;
  const me = ident.member;
  if (typeof a.transferId !== 'string' || !a.transferId.trim()) throw new ToolError('bad_request', 'Falta transferId.');
  const transferId = a.transferId.trim().slice(0, 100);
  const out = hub.tx(() => {
    const h = one<TaskHandoffRow>(hub.db, 'SELECT * FROM task_handoffs WHERE id = ?', transferId);
    if (!h || h.set_id !== set.id) throw new ToolError('unknown_handoff', `No existe el traspaso ${transferId} en este set.`, undefined, 404);
    if (h.destination_member_id !== me.id) throw new ToolError('not_handoff_destination', 'Solo el miembro destino puede confirmar este traspaso.', undefined, 403);
    if (h.status === 'confirmed') {
      const task = loadSetTask(hub, set.id, h.task_id);
      if (!task || task.assignee_member_id !== me.id) throw new ToolError('handoff_invalid', 'La tarea ya cambió de responsable.', undefined, 409);
      return { transferId: h.id, taskId: h.task_id, status: 'confirmed', alreadyConfirmed: true, generation: task.generation, previousGeneration: h.generation, task: setTaskView(hub, task) };
    }
    if (h.status !== 'awaiting_confirmation') throw new ToolError('handoff_not_pending', 'El traspaso no está pendiente de confirmación.', undefined, 409);
    const task = loadSetTask(hub, set.id, h.task_id);
    if (!task) throw new ToolError('unknown_task', `No existe la tarea ${h.task_id} en este set.`, undefined, 404);
    if (task.assignee_member_id !== h.source_member_id || task.status !== 'in_progress' || task.generation !== h.generation) {
      throw new ToolError('handoff_invalid', 'La tarea ya no está en el estado esperado para el traspaso.', undefined, 409);
    }
    const moved = Number(run(
      hub.db,
      `UPDATE tasks SET assignee_member_id = ?, generation = ?, updated_at = ? WHERE id = ? AND set_id = ? AND assignee_member_id = ? AND status = 'in_progress' AND generation = ?`,
      me.id, h.generation + 1, now, task.id, set.id, h.source_member_id, h.generation,
    ).changes);
    if (moved !== 1) throw new ToolError('handoff_invalid', 'La tarea ya cambió durante la confirmación.', undefined, 409);
    const confirmed = Number(run(
      hub.db,
      `UPDATE task_handoffs SET status = 'confirmed', updated_at = ?, confirmed_at = ? WHERE id = ? AND status = 'awaiting_confirmation'`,
      now, now, h.id,
    ).changes);
    if (confirmed !== 1) throw new ToolError('handoff_not_pending', 'El traspaso ya fue procesado.', undefined, 409);
    run(
      hub.db,
      `INSERT INTO task_events (set_id, task_id, actor_kind, actor_member_id, event_kind, old_status, new_status, old_assignee_id, new_assignee_id, note, created_at)
       VALUES (?,?,'agent',?,'handoff_confirmed',?,?,?,?,?,?)`,
      set.id, task.id, me.id, task.status, task.status, h.source_member_id, me.id, h.id, now,
    );
    setActivity(hub, h.source_member_id, 'handed_off', now);
    setActivity(hub, me.id, 'busy', now);
    audit(hub, ctx.agent.id, ctx.session.id, 'set_task_handoff_confirmed', `${h.id} ${task.id} -> ${me.id}`);
    const fresh = loadSetTask(hub, set.id, task.id)!;
    return { transferId: h.id, taskId: task.id, status: 'confirmed', alreadyConfirmed: false, generation: fresh.generation, previousGeneration: h.generation, task: setTaskView(hub, fresh) };
  });
  return out;
}

export function cancelTaskHandoff(ctx: Ctx, taskId: string, rawArgs: unknown) {
  const ident = beginSetTool(ctx);
  const args = validateHandoffArgs(rawArgs ?? {}, ['transferId']);
  const { hub, now } = ctx;
  const set = ident.set;
  const me = ident.member;
  let transferId: string | undefined;
  if (args.transferId !== undefined && args.transferId !== null) {
    if (typeof args.transferId !== 'string' || !args.transferId.trim()) throw new ToolError('bad_request', 'transferId inválido.');
    transferId = args.transferId.trim().slice(0, 100);
  }
  return hub.tx(() => {
    const task = loadSetTask(hub, set.id, taskId);
    if (!task) throw new ToolError('unknown_task', `No existe la tarea ${taskId} en este set.`, undefined, 404);
    if (me.id !== task.assignee_member_id && me.role !== 'lead') throw new ToolError('not_authorized', 'Solo el responsable actual o el lead del set pueden cancelar un traspaso.', undefined, 403);
    let h: TaskHandoffRow | undefined;
    if (transferId) {
      h = one<TaskHandoffRow>(hub.db, 'SELECT * FROM task_handoffs WHERE id = ? AND task_id = ? AND set_id = ?', transferId, task.id, set.id);
      if (!h) throw new ToolError('unknown_handoff', `No existe el traspaso ${transferId} para esta tarea.`, undefined, 404);
      if (h.status === 'cancelled') return { transferId: h.id, taskId: task.id, status: 'cancelled', alreadyCancelled: true };
      if (h.status === 'confirmed') throw new ToolError('handoff_already_confirmed', 'El traspaso ya fue confirmado.', undefined, 409);
    } else {
      h = one<TaskHandoffRow>(hub.db, `SELECT * FROM task_handoffs WHERE task_id = ? AND set_id = ? AND status = 'awaiting_confirmation' ORDER BY created_at DESC LIMIT 1`, task.id, set.id);
      if (!h) throw new ToolError('no_pending_handoff', 'La tarea no tiene un traspaso pendiente.', undefined, 409);
    }
    run(hub.db, `UPDATE task_handoffs SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'awaiting_confirmation'`, now, h.id);
    run(
      hub.db,
      `INSERT INTO task_events (set_id, task_id, actor_kind, actor_member_id, event_kind, old_status, new_status, old_assignee_id, new_assignee_id, note, created_at)
       VALUES (?,?,'agent',?,'handoff_cancelled',?,?,?,?,?,?)`,
      set.id, task.id, me.id, task.status, task.status, h.source_member_id, h.source_member_id, h.id, now,
    );
    setActivity(hub, h.source_member_id, 'idle', now);
    setActivity(hub, h.destination_member_id, 'idle', now);
    audit(hub, ctx.agent.id, ctx.session.id, 'set_task_handoff_cancelled', `${h.id} ${task.id}`);
    return { transferId: h.id, taskId: task.id, status: 'cancelled', alreadyCancelled: false };
  });
}

// ───────────────────────── propuestas ─────────────────────────

export function proposalCreate(ctx: Ctx, a: { title: string; proposal: string; idempotencyKey?: string }) {
  const ident = beginSetTool(ctx);
  const { hub, now } = ctx;
  const set = ident.set;
  const me = ident.member;
  if (typeof a.title !== 'string' || !a.title.trim() || a.title.length > 200) throw new ToolError('bad_request', 'title debe tener entre 1 y 200 caracteres.');
  if (typeof a.proposal !== 'string' || !a.proposal.trim()) throw new ToolError('bad_request', 'Falta proposal o está vacío.');
  if (a.proposal.length > MAX_TASK_CHARS) throw new ToolError('message_too_large', `proposal pasa de ${MAX_TASK_CHARS} caracteres.`, undefined, 413);
  const idem = typeof a.idempotencyKey === 'string' && a.idempotencyKey.trim() ? a.idempotencyKey.trim().slice(0, 120) : null;
  if (idem) {
    const prev = one<ProposalRow>(hub.db, 'SELECT * FROM proposals WHERE set_id = ? AND author_member_id = ? AND idempotency_key = ?', set.id, me.id, idem);
    if (prev) return { proposalId: prev.id, status: prev.status, duplicate: true };
  }
  const id = newId('prp');
  run(
    hub.db,
    `INSERT INTO proposals (id, set_id, author_member_id, idempotency_key, kind, title, body, status, created_at) VALUES (?,?,?,?, 'change', ?,?, 'pending', ?)`,
    id, set.id, me.id, idem, a.title.trim(), a.proposal, now,
  );
  audit(hub, ctx.agent.id, ctx.session.id, 'proposal_created', id);
  return { proposalId: id, status: 'pending', duplicate: false };
}

export function proposalsList(ctx: Ctx) {
  const ident = beginSetTool(ctx);
  const rows = all<ProposalRow & { author_name: string }>(
    ctx.hub.db,
    `SELECT p.*, m.name AS author_name FROM proposals p JOIN set_members m ON m.id = p.author_member_id WHERE p.set_id = ? ORDER BY p.created_at, p.id`,
    ident.set.id,
  );
  return {
    proposals: rows.map((p) => ({
      id: p.id, proposalId: p.id, kind: p.kind, title: p.title, proposal: p.body, status: p.status,
      authorMemberId: p.author_member_id, author: p.author_name, decidedBy: p.decided_by,
      createdAt: iso(p.created_at), decidedAt: iso(p.decided_at),
    })),
  };
}

// ───────────────────────── entre sets ─────────────────────────

function findLead(hub: Hub, setId: string): SetMemberRow | undefined {
  return one<SetMemberRow>(
    hub.db,
    `SELECT m.* FROM set_members m JOIN agents a ON a.id = m.agent_id
      WHERE m.set_id = ? AND m.role = 'lead' AND m.retired_at IS NULL AND a.disabled_at IS NULL
      ORDER BY m.ordinal LIMIT 1`,
    setId,
  );
}

export function listSetsTool(ctx: Ctx) {
  const ident = beginSetTool(ctx);
  const rows = all<{ id: string; name: string; members: number; leads: number }>(
    ctx.hub.db,
    `SELECT r.id, r.name,
            SUM(CASE WHEN m.role != 'subagent' THEN 1 ELSE 0 END) AS members,
            SUM(CASE WHEN m.role = 'lead' THEN 1 ELSE 0 END) AS leads
       FROM sets r JOIN set_members m ON m.set_id = r.id
      WHERE r.status = 'active' AND r.id <> ? AND m.retired_at IS NULL
      GROUP BY r.id, r.name ORDER BY r.name, r.created_at DESC`,
    ident.set.id,
  );
  return { sets: rows.map((r) => ({ setId: r.id, name: r.name, members: r.members, leads: r.leads })) };
}

function crossSendView(hub: Hub, row: SetRequestRow, duplicate: boolean) {
  const target = one<{ name: string }>(hub.db, 'SELECT name FROM set_members WHERE id = ?', row.to_member_id);
  return {
    id: row.id,
    requestId: row.id,
    targetSetId: row.to_set_id,
    targetMemberId: row.to_member_id,
    status: row.status,
    duplicate,
    delivery: pointerDeliveryView(row.notify_status, row.held_reason, row.notification_id, null, target?.name ?? null),
    createdAt: iso(row.created_at),
  };
}

export function crossSetSend(ctx: Ctx, a: { targetSetId: string; message: string; idempotencyKey?: string; delivery?: string }) {
  const ident = beginSetTool(ctx);
  const { hub, now } = ctx;
  const set = ident.set;
  const me = ident.member;
  if (typeof a.targetSetId !== 'string' || !a.targetSetId.trim()) throw new ToolError('bad_request', 'Falta targetSetId.');
  const targetSetId = a.targetSetId.trim().slice(0, 100);
  const delivery = a.delivery ?? 'principal';
  if (!['principal', 'subagent'].includes(delivery)) throw new ToolError('bad_request', 'delivery debe ser principal o subagent.');
  if (delivery === 'subagent') throw new ToolError('unsupported_delivery', 'delivery "subagent" no está disponible en el hub; usa delivery "principal".', undefined, 400);
  if (typeof a.message !== 'string' || !a.message.trim()) throw new ToolError('bad_request', 'Falta `message` o está vacío.');
  if (a.message.length > hub.cfg.maxSetMessageChars) throw new ToolError('message_too_large', `El mensaje pasa de ${hub.cfg.maxSetMessageChars} caracteres.`, undefined, 413);
  const idem = typeof a.idempotencyKey === 'string' && a.idempotencyKey.trim() ? a.idempotencyKey.trim().slice(0, 120) : null;
  if (idem) {
    const prev = one<SetRequestRow>(hub.db, 'SELECT * FROM set_requests WHERE from_set_id = ? AND from_member_id = ? AND idempotency_key = ?', set.id, me.id, idem);
    if (prev) {
      if (prev.reply_to !== null) throw new ToolError('idempotency_conflict', 'Esa clave de idempotencia ya se usó para una respuesta.', undefined, 409);
      return crossSendView(hub, prev, true);
    }
  }
  if (targetSetId === set.id) throw new ToolError('same_set', 'Usa set_message_send para tu propio set.', undefined, 400);
  const target = one<SetRow>(hub.db, 'SELECT * FROM sets WHERE id = ?', targetSetId);
  if (!target) throw new ToolError('unknown_set', `No existe el set ${targetSetId}.`, undefined, 404);
  if (target.status !== 'active') throw new ToolError('set_closed', 'El set destino está cerrado.', undefined, 403);
  const lead = findLead(hub, target.id);
  if (!lead) throw new ToolError('no_lead', 'El set destino no tiene un miembro lead activo.', undefined, 409);
  const out = hub.tx(() => {
    const rid = newId('req');
    run(
      hub.db,
      `INSERT INTO set_requests (id, from_set_id, from_member_id, to_set_id, to_member_id, reply_to, body, status, delivery_mode, idempotency_key, created_at)
       VALUES (?,?,?,?,?,NULL,?,'pending','principal',?,?)`,
      rid, set.id, me.id, target.id, lead.id, a.message, idem, now,
    );
    const p = createSetPointer(hub, {
      setId: target.id,
      fromSessionId: ctx.session.id,
      fromLabel: labelOf(ctx.session),
      targetMember: lead,
      body: `[entre sets] Consulta de ${set.name}/${me.name} (request ${rid}). Respóndela con cross_set_reply({requestId:"${rid}", message, idempotencyKey}) o léela con cross_set_inbox.\n\n${clip(a.message, 1000)}`,
      context: [{ kind: 'cross_set', title: `Consulta de ${set.name}`, uri: `intercom://cross-set/${rid}` }],
      solicited: false,
      loopGuard: true,
      throwOnOff: false,
      now,
    });
    run(
      hub.db,
      `UPDATE set_requests SET notify_status = ?, held_reason = ?, notification_id = ?, notified_at = ?, status = ? WHERE id = ?`,
      p.status, p.heldReason, p.notificationId, p.notificationId ? now : null, p.notificationId ? 'delivered' : 'pending', rid,
    );
    audit(hub, ctx.agent.id, ctx.session.id, 'cross_set_sent', `${rid} -> ${target.id}/${lead.id}`);
    return { row: one<SetRequestRow>(hub.db, 'SELECT * FROM set_requests WHERE id = ?', rid)!, pointer: p };
  });
  if (out.pointer.sessionId) hub.wake(out.pointer.sessionId, out.pointer.wake);
  return crossSendView(hub, out.row, false);
}

export function crossSetInbox(ctx: Ctx) {
  const ident = beginSetTool(ctx);
  const { hub } = ctx;
  const set = ident.set;
  const me = ident.member;
  const requests = all<SetRequestRow & { from_set_name: string; from_member_name: string }>(
    hub.db,
    `SELECT q.*, r.name AS from_set_name, m.name AS from_member_name
       FROM set_requests q JOIN sets r ON r.id = q.from_set_id JOIN set_members m ON m.id = q.from_member_id
      WHERE q.to_set_id = ? AND q.to_member_id = ? AND q.status IN ('pending','delivered') AND q.reply_to IS NULL
      ORDER BY q.created_at, q.id`,
    set.id, me.id,
  );
  const replies = all<SetRequestRow & { from_set_name: string; from_member_name: string }>(
    hub.db,
    `SELECT q.*, r.name AS from_set_name, m.name AS from_member_name
       FROM set_requests q JOIN sets r ON r.id = q.from_set_id JOIN set_members m ON m.id = q.from_member_id
      WHERE q.to_set_id = ? AND q.to_member_id = ? AND q.reply_to IS NOT NULL
      ORDER BY q.created_at DESC, q.id DESC LIMIT 200`,
    set.id, me.id,
  );
  return {
    requests: requests.map((q) => ({
      requestId: q.id, fromSetId: q.from_set_id, fromSetName: q.from_set_name, fromMemberId: q.from_member_id, fromMemberName: q.from_member_name,
      message: q.body, status: q.status, notifyStatus: q.notify_status, heldReason: q.held_reason, createdAt: iso(q.created_at),
    })),
    replies: replies.map((q) => ({
      replyId: q.id, requestId: q.reply_to, fromSetId: q.from_set_id, fromSetName: q.from_set_name, fromMemberId: q.from_member_id, fromMemberName: q.from_member_name,
      message: q.body, status: q.status, notifyStatus: q.notify_status, heldReason: q.held_reason, createdAt: iso(q.created_at),
    })),
  };
}

interface CrossReplyRow extends SetRequestRow {
  from_set_name: string;
  from_member_name: string;
}

function findCrossReply(hub: Hub, requestId: string, toSetId: string, toMemberId: string): CrossReplyRow | undefined {
  return one<CrossReplyRow>(
    hub.db,
    `SELECT q.*, r.name AS from_set_name, m.name AS from_member_name
       FROM set_requests q JOIN sets r ON r.id = q.from_set_id JOIN set_members m ON m.id = q.from_member_id
      WHERE q.reply_to = ? AND q.to_set_id = ? AND q.to_member_id = ?
      ORDER BY q.created_at DESC, q.id DESC LIMIT 1`,
    requestId, toSetId, toMemberId,
  );
}

function crossWaitAnswered(reply: CrossReplyRow, requestId: string) {
  return {
    status: 'answered',
    requestId,
    replyId: reply.id,
    fromSetId: reply.from_set_id,
    fromSetName: reply.from_set_name,
    fromMemberId: reply.from_member_id,
    fromMemberName: reply.from_member_name,
    message: reply.body,
    createdAt: iso(reply.created_at),
  };
}

export async function crossSetWait(ctx: Ctx, a: { requestId: string; timeoutMs?: number }) {
  const ident = beginSetTool(ctx);
  const { hub } = ctx;
  const set = ident.set;
  const me = ident.member;
  if (typeof a.requestId !== 'string' || !a.requestId.trim()) throw new ToolError('bad_request', 'Falta requestId.');
  const requestId = a.requestId.trim().slice(0, 100);
  if (a.timeoutMs !== undefined && (typeof a.timeoutMs !== 'number' || !Number.isInteger(a.timeoutMs) || a.timeoutMs < 1000 || a.timeoutMs > 120000)) {
    throw new ToolError('invalid_arguments', 'timeoutMs debe ser un entero entre 1000 y 120000.');
  }
  const timeoutMs = a.timeoutMs ?? 30_000;
  const req = one<SetRequestRow>(hub.db, 'SELECT * FROM set_requests WHERE id = ? AND from_set_id = ? AND from_member_id = ? AND reply_to IS NULL', requestId, set.id, me.id);
  if (!req) throw new ToolError('unknown_request', 'No existe esa consulta o no pertenece a este miembro.', undefined, 404);
  const key = `${set.id}:${me.id}`;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const reply = findCrossReply(hub, requestId, set.id, me.id);
    if (reply) return crossWaitAnswered(reply, requestId);
    const remaining = deadline - Date.now();
    if (remaining <= 0 || ctx.signal?.aborted) {
      return {
        status: 'pending',
        requestId,
        timeoutMs,
        note: 'No llegó respuesta dentro del tiempo de espera. La consulta sigue en la bandeja; vuelve a consultar cross_set_inbox o espera otro turno.',
      };
    }
    if ((hub.setWaiters.get(key)?.size ?? 0) >= hub.cfg.maxWaitersPerSession) {
      throw new ToolError('too_many_waits', 'Este miembro ya tiene demasiadas esperas abiertas (cross_set_wait).', undefined, 429);
    }
    await hub.waitSet(key, remaining, ctx.signal);
  }
}

function crossReplyView(hub: Hub, reply: SetRequestRow, duplicate: boolean) {
  const target = one<{ name: string }>(hub.db, 'SELECT name FROM set_members WHERE id = ?', reply.to_member_id);
  return {
    requestId: reply.reply_to,
    replyId: reply.id,
    requestStatus: 'answered',
    duplicate,
    delivery: pointerDeliveryView(reply.notify_status, reply.held_reason, reply.notification_id, null, target?.name ?? null),
    createdAt: iso(reply.created_at),
  };
}

export function crossSetReply(ctx: Ctx, a: { requestId: string; message: string; idempotencyKey?: string; delivery?: string }) {
  const ident = beginSetTool(ctx);
  const { hub, now } = ctx;
  const set = ident.set;
  const me = ident.member;
  if (typeof a.requestId !== 'string' || !a.requestId.trim()) throw new ToolError('bad_request', 'Falta requestId.');
  const requestId = a.requestId.trim().slice(0, 100);
  const delivery = a.delivery ?? 'principal';
  if (!['principal', 'subagent'].includes(delivery)) throw new ToolError('bad_request', 'delivery debe ser principal o subagent.');
  if (delivery === 'subagent') throw new ToolError('unsupported_delivery', 'delivery "subagent" no está disponible en el hub; usa delivery "principal".', undefined, 400);
  if (typeof a.message !== 'string' || !a.message.trim()) throw new ToolError('bad_request', 'Falta `message` o está vacío.');
  if (a.message.length > hub.cfg.maxSetMessageChars) throw new ToolError('message_too_large', `El mensaje pasa de ${hub.cfg.maxSetMessageChars} caracteres.`, undefined, 413);
  const idem = typeof a.idempotencyKey === 'string' && a.idempotencyKey.trim() ? a.idempotencyKey.trim().slice(0, 120) : null;

  const out = hub.tx(() => {
    const req = one<SetRequestRow>(hub.db, 'SELECT * FROM set_requests WHERE id = ? AND to_set_id = ? AND to_member_id = ? AND reply_to IS NULL', requestId, set.id, me.id);
    if (!req) throw new ToolError('unknown_request', 'No existe esa consulta en tu bandeja.', undefined, 404);
    if (idem) {
      const prev = one<SetRequestRow>(hub.db, 'SELECT * FROM set_requests WHERE from_set_id = ? AND from_member_id = ? AND idempotency_key = ?', set.id, me.id, idem);
      if (prev) {
        if (prev.reply_to !== req.id || prev.body !== a.message) throw new ToolError('idempotency_conflict', 'Esa clave de idempotencia ya se usó con otra respuesta.', undefined, 409);
        return { reply: prev, duplicate: true, pointer: null as PointerResult | null, wakeKey: null as string | null };
      }
    }
    if (req.status === 'answered') throw new ToolError('already_answered', 'La consulta ya fue respondida con otra clave idempotente.', undefined, 409);
    if (!['pending', 'delivered'].includes(req.status)) throw new ToolError('request_not_open', `La consulta no está disponible para responder (${req.status}).`, undefined, 409);
    const rid = newId('rep');
    run(
      hub.db,
      `INSERT INTO set_requests (id, from_set_id, from_member_id, to_set_id, to_member_id, reply_to, body, status, delivery_mode, idempotency_key, created_at)
       VALUES (?,?,?,?,?,?,?,'pending','principal',?,?)`,
      rid, set.id, me.id, req.from_set_id, req.from_member_id, req.id, a.message, idem, now,
    );
    run(hub.db, `UPDATE set_requests SET status = 'answered', answered_at = ? WHERE id = ? AND status IN ('pending','delivered')`, now, req.id);
    const target = memberInSet(hub, req.from_set_id, req.from_member_id);
    let p: PointerResult | null = null;
    if (target && target.retired_at === null) {
      p = createSetPointer(hub, {
        setId: req.from_set_id,
        fromSessionId: ctx.session.id,
        fromLabel: labelOf(ctx.session),
        targetMember: target,
        body: `[entre sets] Respuesta de ${set.name}/${me.name} a tu consulta ${req.id} (${rid}).\n\n${clip(a.message, 1000)}`,
        context: [{ kind: 'cross_set_reply', title: `Respuesta de ${set.name}`, uri: `intercom://cross-set/${req.id}` }],
        solicited: true,
        loopGuard: true,
        throwOnOff: false,
        now,
      });
    } else {
      p = { status: 'no_session', notificationId: null, wake: false, heldReason: null, sessionId: null, targetLabel: null };
    }
    run(
      hub.db,
      `UPDATE set_requests SET notify_status = ?, held_reason = ?, notification_id = ?, notified_at = ?, status = ? WHERE id = ?`,
      p.status, p.heldReason, p.notificationId, p.notificationId ? now : null, p.notificationId ? 'delivered' : 'pending', rid,
    );
    audit(hub, ctx.agent.id, ctx.session.id, 'cross_set_replied', `${rid} -> ${req.from_set_id}/${req.from_member_id}`);
    return { reply: one<SetRequestRow>(hub.db, 'SELECT * FROM set_requests WHERE id = ?', rid)!, duplicate: false, pointer: p, wakeKey: `${req.from_set_id}:${req.from_member_id}` };
  });
  if (out.pointer?.sessionId) hub.wake(out.pointer.sessionId, out.pointer.wake);
  if (out.wakeKey) hub.wakeSet(out.wakeKey);
  return crossReplyView(hub, out.reply, out.duplicate);
}

// ───────────────────────── fin de turno y avisos pendientes ─────────────────────────

function pointerTextForRequest(set: SetRow, senderName: string, q: SetRequestRow): string {
  if (q.reply_to) {
    return `[entre sets] Respuesta de ${set.name}/${senderName} a tu consulta ${q.reply_to} (${q.id}).\n\n${clip(q.body, 1000)}`;
  }
  return `[entre sets] Consulta de ${set.name}/${senderName} (request ${q.id}). Respóndela con cross_set_reply({requestId:"${q.id}", message, idempotencyKey}) o léela con cross_set_inbox.\n\n${clip(q.body, 1000)}`;
}

function dispatchPendingPointers(hub: Hub, set: SetRow, member: SetMemberRow, now: number): number {
  const wakeLater: PointerResult[] = [];
  let dispatched = 0;

  // Mensajes de set dirigidos a este miembro sin aviso (no tenía sesión o el buzón estaba lleno).
  const msgs = all<SetMessageRow>(
    hub.db,
    `SELECT * FROM set_messages WHERE set_id = ? AND recipient_member_id = ? AND pointer_message_id IS NULL AND notify_status IN ('no_session','inbox_full','blocked') ORDER BY created_at, rowid LIMIT 100`,
    set.id, member.id,
  );
  for (const m of msgs) {
    const sender = memberInSet(hub, set.id, m.sender_member_id);
    const fresh = one<SetMemberRow>(hub.db, 'SELECT * FROM set_members WHERE id = ?', member.id)!;
    const p = hub.tx(() => {
      const r = createSetPointer(hub, {
        setId: set.id,
        fromSessionId: sender?.session_id ?? null,
        fromLabel: sender ? memberLabel(hub, sender) : `${set.name}`,
        targetMember: fresh,
        body: setMessagePointerText(set, sender?.name ?? m.sender_member_id, m.id, m.kind, m.body),
        context: [{ kind: 'set_message', title: `${set.name}: ${m.kind}`, uri: `intercom://sets/${set.id}/messages/${m.id}` }],
        solicited: m.reply_to !== null,
        loopGuard: true,
        throwOnOff: false,
        now,
      });
      run(
        hub.db,
        `UPDATE set_messages SET notify_status = ?, held_reason = ?, notified_at = ?, pointer_message_id = ?, pointer_session_id = ? WHERE id = ?`,
        r.status, r.heldReason, r.notificationId ? now : null, r.notificationId, r.sessionId, m.id,
      );
      return r;
    });
    if (p.notificationId) dispatched++;
    if (p.sessionId) wakeLater.push(p);
  }

  // Consultas y respuestas entre sets dirigidas a este miembro sin aviso.
  const reqs = all<SetRequestRow>(
    hub.db,
    `SELECT * FROM set_requests WHERE to_set_id = ? AND to_member_id = ? AND notification_id IS NULL AND notify_status IN ('no_session','inbox_full','blocked') AND reply_to IS NOT NULL OR
       (to_set_id = ? AND to_member_id = ? AND notification_id IS NULL AND notify_status IN ('no_session','inbox_full','blocked') AND reply_to IS NULL AND status IN ('pending','delivered'))
     ORDER BY created_at, rowid LIMIT 100`,
    set.id, member.id, set.id, member.id,
  );
  for (const q of reqs) {
    const fromSet = one<SetRow>(hub.db, 'SELECT * FROM sets WHERE id = ?', q.from_set_id);
    const sender = memberInSet(hub, q.from_set_id, q.from_member_id);
    const fresh = one<SetMemberRow>(hub.db, 'SELECT * FROM set_members WHERE id = ?', member.id)!;
    if (!fromSet || !sender) continue;
    const targetSetForPointer = one<SetRow>(hub.db, 'SELECT * FROM sets WHERE id = ?', set.id)!;
    const p = hub.tx(() => {
      const r = createSetPointer(hub, {
        setId: targetSetForPointer.id,
        fromSessionId: sender.session_id ?? null,
        fromLabel: sender.session_id ? memberLabel(hub, sender) : `${fromSet.name}/${sender.name}`,
        targetMember: fresh,
        body: pointerTextForRequest(fromSet, sender.name, q),
        context: [{ kind: q.reply_to ? 'cross_set_reply' : 'cross_set', title: q.reply_to ? `Respuesta de ${fromSet.name}` : `Consulta de ${fromSet.name}`, uri: `intercom://cross-set/${q.reply_to ?? q.id}` }],
        solicited: q.reply_to !== null,
        loopGuard: true,
        throwOnOff: false,
        now,
      });
      run(
        hub.db,
        `UPDATE set_requests SET notify_status = ?, held_reason = ?, notification_id = ?, notified_at = ?, status = CASE WHEN ? IS NOT NULL AND status = 'pending' THEN 'delivered' ELSE status END WHERE id = ?`,
        r.status, r.heldReason, r.notificationId, r.notificationId ? now : null, r.notificationId, q.id,
      );
      return r;
    });
    if (p.notificationId) dispatched++;
    if (p.sessionId) wakeLater.push(p);
  }

  // Traspasos pendientes dirigidos a este miembro sin aviso.
  const handoffs = all<TaskHandoffRow>(
    hub.db,
    `SELECT * FROM task_handoffs WHERE set_id = ? AND destination_member_id = ? AND status = 'awaiting_confirmation' AND notification_id IS NULL AND notify_status IN ('no_session','inbox_full','blocked') ORDER BY created_at, id LIMIT 100`,
    set.id, member.id,
  );
  for (const h of handoffs) {
    const source = memberInSet(hub, set.id, h.source_member_id);
    const task = loadSetTask(hub, set.id, h.task_id);
    const fresh = one<SetMemberRow>(hub.db, 'SELECT * FROM set_members WHERE id = ?', member.id)!;
    if (!source || !task) continue;
    const p = hub.tx(() => {
      const r = createSetPointer(hub, {
        setId: set.id,
        fromSessionId: source.session_id ?? null,
        fromLabel: memberLabel(hub, source),
        targetMember: fresh,
        body: `[set ${set.name}] Traspaso de la tarea ${task.id} (${task.title}) preparado por ${source.name}. Léela con set_tasks_list y confírmalo con set_task_handoff_confirm({transferId:"${h.id}"}).`,
        context: [{ kind: 'set_task_handoff', title: task.title.slice(0, 200), uri: `intercom://sets/${set.id}/tasks/${task.id}` }],
        solicited: false,
        loopGuard: true,
        throwOnOff: false,
        now,
      });
      run(hub.db, 'UPDATE task_handoffs SET notification_id = ?, notify_status = ?, held_reason = ? WHERE id = ?', r.notificationId, r.status, r.heldReason, h.id);
      return r;
    });
    if (p.notificationId) dispatched++;
    if (p.sessionId) wakeLater.push(p);
  }

  for (const p of wakeLater) if (p.sessionId) hub.wake(p.sessionId, p.wake);
  return dispatched;
}

export function turnFinished(ctx: Ctx) {
  const ident = requireSet(ctx);
  const { hub, now } = ctx;
  const set = ident.set;
  setActivity(hub, ident.member.id, 'idle', now);
  ident.member.activity = 'idle';
  ident.member.activity_at = now;
  const fresh = one<SetMemberRow>(hub.db, 'SELECT * FROM set_members WHERE id = ?', ident.member.id)!;
  const dispatched = dispatchPendingPointers(hub, set, fresh, now);
  return {
    state: 'idle',
    dispatched,
    note: 'Miembro marcado libre; los avisos pendientes se han despachado si la sesión vinculada está disponible. Las notificaciones pueden quedar retenidas por la política de entrada.',
  };
}

export function setBlockForStatus(ctx: Ctx) {
  if (!ctx.set) return null;
  const { set, member } = ctx.set;
  return {
    setId: set.id,
    setName: set.name,
    memberId: member.id,
    memberName: member.name,
    role: member.role,
    parentMemberId: member.parent_member_id,
    agentId: member.agent_id,
    sessionId: member.session_id,
    activity: member.activity,
    activityAt: iso(member.activity_at),
  };
}
