import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { addSetMember, createSet } from '../src/sets.ts';
import { boot, tool, toolX, type Booted } from './helpers.ts';

interface Scenario {
  b: Booted;
  ka: string; kb: string; kc: string;
  setId: string;
  tokA: string; tokB: string; tokC: string;
  memA: string; memB: string; memC: string;
}

async function scenario(): Promise<Scenario> {
  const b = await boot({ ratePerMinute: 10_000 });
  const ka = b.agent('ana', 'Ana');
  const kb = b.agent('beto', 'Beto');
  const kc = b.agent('caro', 'Caro');
  const set = createSet(b.hub, 'equipo');
  const mA = addSetMember(b.hub, set.id, 'ana', { role: 'lead', name: 'ana-lead' });
  const mB = addSetMember(b.hub, set.id, 'beto', { role: 'member', name: 'beto-dev' });
  const mC = addSetMember(b.hub, set.id, 'caro', { role: 'member', name: 'caro-qa' });
  return { b, ka, kb, kc, setId: set.id, tokA: mA.token, tokB: mB.token, tokC: mC.token, memA: mA.member.id, memB: mB.member.id, memC: mC.member.id };
}

const S = (s: Scenario, key: string, session: string, token: string, name: string, args: Record<string, unknown> = {}) =>
  toolX(s.b.base, key, session, { 'X-Intercom-Set-Token': token }, name, args);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function rest(s: Scenario, key: string, session: string, token: string | null, path: string, body: unknown, extra: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  const res = await fetch(`${s.b.base}${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'X-Session-Name': session,
      ...(token ? { 'X-Intercom-Set-Token': token } : {}), ...extra,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

describe('tareas de set y traspaso atómico', () => {
  it('set_task_create: solo lead, idempotente, aviso pointer al responsable; set_tasks_list aislado', async () => {
    const s = await scenario();
    try {
      await S(s, s.ka, 'ana-api', s.tokA, 'set_context');
      await S(s, s.kb, 'beto-web', s.tokB, 'set_context');
      const notLead = await S(s, s.kb, 'beto-web', s.tokB, 'set_task_create', { assigneeMemberId: s.memA, title: 'x', instructions: 'y' });
      assert.equal(notLead.ok, false);
      assert.equal(notLead.data.code, 'not_lead');
      assert.equal(notLead.data.status, 403);
      const created = await S(s, s.ka, 'ana-api', s.tokA, 'set_task_create', {
        assigneeMemberId: s.memB, title: 'Implementar API', instructions: 'Haz el endpoint /v1/x', idempotencyKey: 'task-1',
      });
      assert.equal(created.ok, true, JSON.stringify(created.data));
      assert.match(created.data.taskId, /^tsk_/);
      assert.equal(created.data.status, 'todo');
      assert.equal(created.data.assigneeMemberId, s.memB);
      assert.equal(created.data.duplicate, false);
      assert.equal(created.data.delivery.status, 'queued');
      assert.equal(created.data.delivery.wake, true);
      const dup = await S(s, s.ka, 'ana-api', s.tokA, 'set_task_create', {
        assigneeMemberId: s.memB, title: 'Implementar API', instructions: 'Haz el endpoint /v1/x', idempotencyKey: 'task-1',
      });
      assert.equal(dup.data.taskId, created.data.taskId);
      assert.equal(dup.data.duplicate, true);
      const tasks = await S(s, s.ka, 'ana-api', s.tokA, 'set_tasks_list');
      assert.equal(tasks.data.tasks.length, 1);
      assert.equal(tasks.data.tasks[0].pendingHandoffId, null);
      assert.equal(tasks.data.tasks[0].generation, 0);
      assert.ok(tasks.data.tasks[0].events.some((e: { eventKind: string }) => e.eventKind === 'created'));
      // pointer en el buzón normal de beto
      const inbox = await tool(s.b.base, s.kb, 'beto-web', 'check_inbox');
      const pointer = inbox.data.messages.find((m: { kind: string }) => m.kind === 'pointer');
      assert.ok(pointer);
      assert.equal(pointer.id, created.data.delivery.notificationId);
      assert.match(pointer.body, /Implementar API/);
      // aislamiento: las tareas de set no salen en las herramientas antiguas
      const legacy = await tool(s.b.base, s.ka, 'ana-api', 'list_tasks');
      assert.equal(legacy.data.tasks.length, 0);
      const claim = await tool(s.b.base, s.ka, 'ana-api', 'claim_task', { taskId: created.data.taskId });
      assert.equal(claim.data.code, 'unknown_task');
      // otro set no ve la tarea
      const other = createSet(s.b.hub, 'otro');
      const o = addSetMember(s.b.hub, other.id, 'caro', { role: 'lead', name: 'caro-lead' });
      const otherList = await S(s, s.kc, 'caro-api', o.token, 'set_tasks_list');
      assert.equal(otherList.data.tasks.length, 0);
      const wrongSetUpdate = await S(s, s.kc, 'caro-api', o.token, 'set_task_update', { taskId: created.data.taskId, status: 'in_progress' });
      assert.equal(wrongSetUpdate.data.code, 'unknown_task');
    } finally {
      await s.b.close();
    }
  });

  it('set_task_update: solo responsable, estados + task_events + nota/progreso; bloqueado con traspaso pendiente', async () => {
    const s = await scenario();
    try {
      await S(s, s.ka, 'ana-api', s.tokA, 'set_context');
      await S(s, s.kb, 'beto-web', s.tokB, 'set_context');
      await S(s, s.kc, 'caro-qa', s.tokC, 'set_context');
      const task = (await S(s, s.ka, 'ana-api', s.tokA, 'set_task_create', { assigneeMemberId: s.memB, title: 'Tarea', instructions: 'Detalles' })).data;
      const notAssigneeLead = await S(s, s.ka, 'ana-api', s.tokA, 'set_task_update', { taskId: task.taskId, status: 'in_progress' });
      assert.equal(notAssigneeLead.data.code, 'not_assignee');
      assert.equal(notAssigneeLead.data.status, 403);
      const notAssigneeOther = await S(s, s.kc, 'caro-qa', s.tokC, 'set_task_update', { taskId: task.taskId, status: 'in_progress' });
      assert.equal(notAssigneeOther.data.code, 'not_assignee');
      const upd = await S(s, s.kb, 'beto-web', s.tokB, 'set_task_update', { taskId: task.taskId, status: 'in_progress', note: 'empezando' });
      assert.equal(upd.ok, true, JSON.stringify(upd.data));
      assert.equal(upd.data.status, 'in_progress');
      assert.equal(upd.data.task.status, 'in_progress');
      const kinds = upd.data.task.events.map((e: { eventKind: string }) => e.eventKind);
      assert.ok(kinds.includes('status') && kinds.includes('note'));
      const noteEvent = upd.data.task.events.find((e: { eventKind: string }) => e.eventKind === 'note');
      assert.equal(noteEvent.note, 'empezando');
      const progress = s.b.hub.db.prepare('SELECT note FROM task_progress WHERE task_id = ?').all(task.taskId) as { note: string }[];
      assert.equal(progress.length, 1);
      assert.equal(progress[0].note, 'empezando');
      const blocked = await S(s, s.kb, 'beto-web', s.tokB, 'set_task_update', { taskId: task.taskId, status: 'blocked' });
      assert.equal(blocked.ok, true);
      const badStatus = await S(s, s.kb, 'beto-web', s.tokB, 'set_task_update', { taskId: task.taskId, status: 'volando' });
      assert.equal(badStatus.data.code, 'invalid_arguments');
      const bigNote = await S(s, s.kb, 'beto-web', s.tokB, 'set_task_update', { taskId: task.taskId, status: 'in_progress', note: 'x'.repeat(12001) });
      assert.equal(bigNote.data.code, 'message_too_large');
      assert.equal(bigNote.data.status, 413);
    } finally {
      await s.b.close();
    }
  });

  it('REST handoff: validaciones, idempotencia, confirmación atómica, replay y cancelación', async () => {
    const s = await scenario();
    try {
      await S(s, s.ka, 'ana-api', s.tokA, 'set_context');
      await S(s, s.kb, 'beto-web', s.tokB, 'set_context');
      await S(s, s.kc, 'caro-qa', s.tokC, 'set_context');
      const task = (await S(s, s.ka, 'ana-api', s.tokA, 'set_task_create', { assigneeMemberId: s.memB, title: 'Migrar', instructions: 'Pasos' })).data;
      const path = `/v1/tasks/${task.taskId}/handoff`;
      // requiere clave + token de set
      assert.equal((await fetch(`${s.b.base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 401);
      const noSet = await rest(s, s.ka, 'ana-api', null, path, { destinationMemberId: s.memC });
      assert.equal(noSet.status, 400);
      assert.equal(noSet.body.error.code, 'set_token_required');
      const spoof = await rest(s, s.ka, 'ana-api', s.tokA, path, { destinationMemberId: s.memC, setId: 'otro' });
      assert.equal(spoof.status, 400);
      assert.equal(spoof.body.error.code, 'invalid_arguments');
      // tarea en todo: no se puede traspasar
      const notProgress = await rest(s, s.kb, 'beto-web', s.tokB, path, { destinationMemberId: s.memC });
      assert.equal(notProgress.status, 409);
      assert.equal(notProgress.body.error.code, 'task_not_in_progress');
      await S(s, s.kb, 'beto-web', s.tokB, 'set_task_update', { taskId: task.taskId, status: 'in_progress' });
      // ni caro (ni responsable ni lead) puede preparar
      const noAuth = await rest(s, s.kc, 'caro-qa', s.tokC, path, { destinationMemberId: s.memB });
      assert.equal(noAuth.status, 403);
      assert.equal(noAuth.body.error.code, 'not_authorized');
      // destino inválido / mismo responsable / generación obsoleta
      const same = await rest(s, s.kb, 'beto-web', s.tokB, path, { destinationMemberId: s.memB });
      assert.equal(same.status, 400);
      const other = createSet(s.b.hub, 'otro');
      const mOther = addSetMember(s.b.hub, other.id, 'caro', { role: 'member', name: 'caro-otro' });
      const crossDest = await rest(s, s.kb, 'beto-web', s.tokB, path, { destinationMemberId: mOther.member.id });
      assert.equal(crossDest.status, 404);
      assert.equal(crossDest.body.error.code, 'unknown_member');
      const stale = await rest(s, s.kb, 'beto-web', s.tokB, path, { destinationMemberId: s.memC, generation: 5 });
      assert.equal(stale.status, 409);
      assert.equal(stale.body.error.code, 'stale_generation');

      const prepared = await rest(s, s.kb, 'beto-web', s.tokB, path, { destinationMemberId: s.memC, generation: 0, idempotencyKey: 'h1' });
      assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
      const h = prepared.body.result;
      assert.equal(h.status, 'awaiting_confirmation');
      assert.equal(h.generation, 0);
      assert.equal(h.sourceMemberId, s.memB);
      assert.equal(h.destinationMemberId, s.memC);
      assert.equal(h.delivery.status, 'queued');
      // replay idempotente
      const replayPrep = await rest(s, s.kb, 'beto-web', s.tokB, path, { destinationMemberId: s.memC, idempotencyKey: 'h1' });
      assert.equal(replayPrep.body.result.transferId, h.transferId);
      assert.equal(replayPrep.body.result.duplicate, true);
      const conflictIdem = await rest(s, s.kb, 'beto-web', s.tokB, path, { destinationMemberId: s.memA, idempotencyKey: 'h1' });
      assert.equal(conflictIdem.status, 409);
      assert.equal(conflictIdem.body.error.code, 'idempotency_conflict');
      const pending = await rest(s, s.kb, 'beto-web', s.tokB, path, { destinationMemberId: s.memA, idempotencyKey: 'h2' });
      assert.equal(pending.status, 409);
      assert.equal(pending.body.error.code, 'handoff_pending');
      // tarea bloqueada para el responsable mientras hay traspaso pendiente
      const blockedUpdate = await S(s, s.kb, 'beto-web', s.tokB, 'set_task_update', { taskId: task.taskId, status: 'blocked' });
      assert.equal(blockedUpdate.data.code, 'task_handoff_pending');
      // pointer al destino en su buzón normal
      const inboxC = await tool(s.b.base, s.kc, 'caro-qa', 'check_inbox');
      const hp = inboxC.data.messages.find((m: { kind: string; body: string }) => m.kind === 'pointer' && /Traspaso/.test(m.body));
      assert.ok(hp);
      // confirmación: solo destino
      const wrongMember = await S(s, s.kb, 'beto-web', s.tokB, 'set_task_handoff_confirm', { transferId: h.transferId });
      assert.equal(wrongMember.ok, false);
      assert.equal(wrongMember.data.code, 'not_handoff_destination');
      assert.equal(wrongMember.data.status, 403);
      const otherSetConfirm = await S(s, s.kc, 'caro-otro', mOther.token, 'set_task_handoff_confirm', { transferId: h.transferId });
      assert.equal(otherSetConfirm.data.code, 'unknown_handoff');
      const confirmed = await S(s, s.kc, 'caro-qa', s.tokC, 'set_task_handoff_confirm', { transferId: h.transferId });
      assert.equal(confirmed.ok, true, JSON.stringify(confirmed.data));
      assert.equal(confirmed.data.status, 'confirmed');
      assert.equal(confirmed.data.alreadyConfirmed, false);
      assert.equal(confirmed.data.generation, 1);
      assert.equal(confirmed.data.previousGeneration, 0);
      assert.equal(confirmed.data.task.assigneeMemberId, s.memC);
      // replay idempotente
      const replay = await S(s, s.kc, 'caro-qa', s.tokC, 'set_task_handoff_confirm', { transferId: h.transferId });
      assert.equal(replay.data.alreadyConfirmed, true);
      assert.equal(replay.data.generation, 1);
      // beto ya no puede actualizar; caro sí
      assert.equal((await S(s, s.kb, 'beto-web', s.tokB, 'set_task_update', { taskId: task.taskId, status: 'done' })).data.code, 'not_assignee');
      assert.equal((await S(s, s.kc, 'caro-qa', s.tokC, 'set_task_update', { taskId: task.taskId, status: 'done' })).ok, true);

      // cancelar un traspaso pendiente (por el responsable o el lead)
      const t2 = (await S(s, s.ka, 'ana-api', s.tokA, 'set_task_create', { assigneeMemberId: s.memB, title: 'Cancelable', instructions: 'x' })).data;
      await S(s, s.kb, 'beto-web', s.tokB, 'set_task_update', { taskId: t2.taskId, status: 'in_progress' });
      const h2 = (await rest(s, s.kb, 'beto-web', s.tokB, `/v1/tasks/${t2.taskId}/handoff`, { destinationMemberId: s.memC })).body.result;
      const cancel = await rest(s, s.ka, 'ana-api', s.tokA, `/v1/tasks/${t2.taskId}/handoff/cancel`, { transferId: h2.transferId });
      assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
      assert.equal(cancel.body.result.status, 'cancelled');
      const cancelAgain = await rest(s, s.ka, 'ana-api', s.tokA, `/v1/tasks/${t2.taskId}/handoff/cancel`, { transferId: h2.transferId });
      assert.equal(cancelAgain.body.result.alreadyCancelled, true);
      const confirmCancelled = await S(s, s.kc, 'caro-qa', s.tokC, 'set_task_handoff_confirm', { transferId: h2.transferId });
      assert.equal(confirmCancelled.data.code, 'handoff_not_pending');
      // desbloqueada para beto
      assert.equal((await S(s, s.kb, 'beto-web', s.tokB, 'set_task_update', { taskId: t2.taskId, status: 'blocked' })).ok, true);
    } finally {
      await s.b.close();
    }
  });

  it('confirmaciones concurrentes de un traspaso: exactamente una gana (las demás son replay)', async () => {
    const s = await scenario();
    try {
      await S(s, s.ka, 'ana-api', s.tokA, 'set_context');
      await S(s, s.kb, 'beto-web', s.tokB, 'set_context');
      await S(s, s.kc, 'caro-qa', s.tokC, 'set_context');
      const task = (await S(s, s.ka, 'ana-api', s.tokA, 'set_task_create', { assigneeMemberId: s.memB, title: 'Carrera', instructions: 'x' })).data;
      await S(s, s.kb, 'beto-web', s.tokB, 'set_task_update', { taskId: task.taskId, status: 'in_progress' });
      const h = (await rest(s, s.kb, 'beto-web', s.tokB, `/v1/tasks/${task.taskId}/handoff`, { destinationMemberId: s.memC, idempotencyKey: 'race' })).body.result;
      const rs = await Promise.all(Array.from({ length: 20 }, () => S(s, s.kc, 'caro-qa', s.tokC, 'set_task_handoff_confirm', { transferId: h.transferId })));
      assert.ok(rs.every((r) => r.ok), JSON.stringify(rs.filter((r) => !r.ok).map((r) => r.data)));
      assert.equal(rs.filter((r) => r.data.alreadyConfirmed === false).length, 1);
      assert.equal(rs.filter((r) => r.data.alreadyConfirmed === true).length, 19);
      assert.ok(rs.every((r) => r.data.generation === 1));
      const row = s.b.hub.db.prepare('SELECT assignee_member_id, generation FROM tasks WHERE id = ?').get(task.taskId) as { assignee_member_id: string; generation: number };
      assert.equal(row.assignee_member_id, s.memC);
      assert.equal(row.generation, 1);
      const events = s.b.hub.db.prepare(`SELECT COUNT(*) AS n FROM task_events WHERE task_id = ? AND event_kind = 'handoff_confirmed'`).get(task.taskId) as { n: number };
      assert.equal(events.n, 1);
    } finally {
      await s.b.close();
    }
  });
});
