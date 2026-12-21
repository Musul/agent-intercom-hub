import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { addSetMember, closeSet, createSet } from '../src/sets.ts';
import { boot, tool, toolX } from './helpers.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function scenario(over: Parameters<typeof boot>[0] = {}) {
  const b = await boot({ ratePerMinute: 10_000, ...over });
  const ka = b.agent('ana', 'Ana');
  const kb = b.agent('beto', 'Beto');
  const kc = b.agent('caro', 'Caro');
  const kd = b.agent('dora', 'Dora');
  const setA = createSet(b.hub, 'alfa');
  const setB = createSet(b.hub, 'beta');
  const mA = addSetMember(b.hub, setA.id, 'ana', { role: 'lead', name: 'ana-lead', repo: '/ruta/privada/alfa' });
  const mB = addSetMember(b.hub, setA.id, 'beto', { role: 'member', name: 'beto-dev' });
  const mC = addSetMember(b.hub, setB.id, 'caro', { role: 'lead', name: 'caro-lead', repo: 'C:\\secreto\\beta' });
  const mD = addSetMember(b.hub, setB.id, 'dora', { role: 'member', name: 'dora-dev' });
  const S = (key: string, session: string, token: string, name: string, args: Record<string, unknown> = {}) =>
    toolX(b.base, key, session, { 'X-Intercom-Set-Token': token }, name, args);
  // vincula sesiones de los miembros principales
  await S(ka, 'ana-ses', mA.token, 'set_context');
  await S(kb, 'beto-ses', mB.token, 'set_context');
  await S(kc, 'caro-ses', mC.token, 'set_context');
  await S(kd, 'dora-ses', mD.token, 'set_context');
  return { b, ka, kb, kc, kd, setA: setA.id, setB: setB.id, tokA: mA.token, tokB: mB.token, tokC: mC.token, tokD: mD.token, memA: mA.member.id, memB: mB.member.id, memC: mC.member.id, memD: mD.member.id, S };
}

describe('consultas entre sets', () => {
  it('list_sets: solo sets activos distintos, sin secretos ni rutas', async () => {
    const s = await scenario();
    try {
      const closed = createSet(s.b.hub, 'cerrado');
      addSetMember(s.b.hub, closed.id, 'ana', { role: 'lead', name: 'ana-cerrado' });
      closeSet(s.b.hub, closed.id);
      const r = await s.S(s.ka, 'ana-ses', s.tokA, 'list_sets');
      assert.equal(r.ok, true, JSON.stringify(r.data));
      assert.equal(r.data.sets.length, 1);
      assert.deepEqual(r.data.sets[0], { setId: s.setB, name: 'beta', members: 2, leads: 1 });
      const text = JSON.stringify(r.data);
      assert.ok(!text.includes('privada') && !text.includes('secreto') && !text.includes('caro-lead') && !text.includes('token'));
      const spoof = await s.S(s.ka, 'ana-ses', s.tokA, 'list_sets', { memberId: 'x' });
      assert.equal(spoof.data.code, 'invalid_arguments');
    } finally {
      await s.b.close();
    }
  });

  it('cross_set_send, inbox, reply idempotente, wait answered/pending y pointer en el buzón normal', async () => {
    const s = await scenario();
    try {
      const sent = await s.S(s.kb, 'beto-ses', s.tokB, 'cross_set_send', { targetSetId: s.setB, message: '¿Qué versión de API usáis?', idempotencyKey: 'q1' });
      assert.equal(sent.ok, true, JSON.stringify(sent.data));
      assert.match(sent.data.requestId, /^req_/);
      assert.equal(sent.data.targetSetId, s.setB);
      assert.equal(sent.data.targetMemberId, s.memC);
      assert.equal(sent.data.delivery.status, 'queued');
      assert.equal(sent.data.delivery.wake, true);
      const dup = await s.S(s.kb, 'beto-ses', s.tokB, 'cross_set_send', { targetSetId: s.setB, message: '¿Qué versión de API usáis?', idempotencyKey: 'q1' });
      assert.equal(dup.data.requestId, sent.data.requestId);
      assert.equal(dup.data.duplicate, true);
      // pointer a caro (lead) en su buzón normal
      const inboxC = await tool(s.b.base, s.kc, 'caro-ses', 'check_inbox');
      const ptr = inboxC.data.messages.find((m: { kind: string }) => m.kind === 'pointer');
      assert.ok(ptr);
      assert.equal(ptr.id, sent.data.delivery.notificationId);
      assert.match(ptr.body, /cross_set_reply/);
      // bandeja de caro: recibe la consulta; dora no; ana no
      const inC = await s.S(s.kc, 'caro-ses', s.tokC, 'cross_set_inbox');
      assert.equal(inC.data.requests.length, 1);
      assert.equal(inC.data.requests[0].requestId, sent.data.requestId);
      assert.equal(inC.data.requests[0].fromSetName, 'alfa');
      assert.equal((await s.S(s.kd, 'dora-ses', s.tokD, 'cross_set_inbox')).data.requests.length, 0);
      assert.equal((await s.S(s.ka, 'ana-ses', s.tokA, 'cross_set_inbox')).data.requests.length, 0);
      // solo el destinatario puede responder (IDOR entre sets/miembros)
      assert.equal((await s.S(s.kd, 'dora-ses', s.tokD, 'cross_set_reply', { requestId: sent.data.requestId, message: 'intrusa' })).data.code, 'unknown_request');
      assert.equal((await s.S(s.ka, 'ana-ses', s.tokA, 'cross_set_reply', { requestId: sent.data.requestId, message: 'intrusa' })).data.code, 'unknown_request');
      assert.equal((await s.S(s.ka, 'ana-ses', s.tokA, 'cross_set_wait', { requestId: sent.data.requestId, timeoutMs: 1000 })).data.code, 'unknown_request');
      // respuesta de caro
      const reply = await s.S(s.kc, 'caro-ses', s.tokC, 'cross_set_reply', { requestId: sent.data.requestId, message: 'Usamos v2', idempotencyKey: 'a1' });
      assert.equal(reply.ok, true, JSON.stringify(reply.data));
      assert.match(reply.data.replyId, /^rep_/);
      assert.equal(reply.data.requestStatus, 'answered');
      assert.equal(reply.data.delivery.status, 'queued');
      const replyDup = await s.S(s.kc, 'caro-ses', s.tokC, 'cross_set_reply', { requestId: sent.data.requestId, message: 'Usamos v2', idempotencyKey: 'a1' });
      assert.equal(replyDup.data.replyId, reply.data.replyId);
      assert.equal(replyDup.data.duplicate, true);
      assert.equal((await s.S(s.kc, 'caro-ses', s.tokC, 'cross_set_reply', { requestId: sent.data.requestId, message: 'otra con otra clave', idempotencyKey: 'a2' })).data.code, 'already_answered');
      assert.equal((await s.S(s.kc, 'caro-ses', s.tokC, 'cross_set_reply', { requestId: sent.data.requestId, message: 'otra' })).data.code, 'already_answered');
      // pointer de respuesta a beto y bandeja de beto con replies
      const inboxB = await tool(s.b.base, s.kb, 'beto-ses', 'check_inbox');
      assert.ok(inboxB.data.messages.some((m: { kind: string; body: string }) => m.kind === 'pointer' && /Usamos v2/.test(m.body)));
      const inB = await s.S(s.kb, 'beto-ses', s.tokB, 'cross_set_inbox');
      assert.equal(inB.data.replies.length, 1);
      assert.equal(inB.data.replies[0].requestId, sent.data.requestId);
      assert.equal(inB.data.replies[0].message, 'Usamos v2');
      // caro ya no ve la consulta como pendiente
      assert.equal((await s.S(s.kc, 'caro-ses', s.tokC, 'cross_set_inbox')).data.requests.length, 0);
      // wait de una consulta ya respondida devuelve answered
      const waitedDone = await s.S(s.kb, 'beto-ses', s.tokB, 'cross_set_wait', { requestId: sent.data.requestId, timeoutMs: 1000 });
      assert.equal(waitedDone.data.status, 'answered');
      assert.equal(waitedDone.data.message, 'Usamos v2');
      assert.equal(waitedDone.data.fromSetName, 'beta');

      // wait en vivo: se despierta al llegar la respuesta (mucho antes del timeout)
      const q2 = (await s.S(s.kb, 'beto-ses', s.tokB, 'cross_set_send', { targetSetId: s.setB, message: 'segunda', idempotencyKey: 'q2' })).data;
      const t0 = Date.now();
      const waitP = s.S(s.kb, 'beto-ses', s.tokB, 'cross_set_wait', { requestId: q2.requestId, timeoutMs: 5000 });
      await sleep(150);
      const r2 = await s.S(s.kc, 'caro-ses', s.tokC, 'cross_set_reply', { requestId: q2.requestId, message: 'respuesta 2', idempotencyKey: 'a3' });
      assert.equal(r2.ok, true);
      const waited = await waitP;
      assert.equal(waited.data.status, 'answered');
      assert.equal(waited.data.message, 'respuesta 2');
      assert.ok(Date.now() - t0 < 3000, 'debe despertar al llegar la respuesta');

      // wait agotado: pending y la consulta sigue en la bandeja
      const q3 = (await s.S(s.kb, 'beto-ses', s.tokB, 'cross_set_send', { targetSetId: s.setB, message: 'sin respuesta', idempotencyKey: 'q3' })).data;
      const t1 = Date.now();
      const pending = await s.S(s.kb, 'beto-ses', s.tokB, 'cross_set_wait', { requestId: q3.requestId, timeoutMs: 1000 });
      assert.equal(pending.data.status, 'pending');
      assert.ok(Date.now() - t1 >= 900);
      assert.ok((await s.S(s.kc, 'caro-ses', s.tokC, 'cross_set_inbox')).data.requests.some((r: { requestId: string }) => r.requestId === q3.requestId));
      // límites de timeout validados
      assert.equal((await s.S(s.kb, 'beto-ses', s.tokB, 'cross_set_wait', { requestId: q3.requestId, timeoutMs: 500 })).data.code, 'invalid_arguments');
      assert.equal((await s.S(s.kb, 'beto-ses', s.tokB, 'cross_set_wait', { requestId: q3.requestId, timeoutMs: 120001 })).data.code, 'invalid_arguments');
    } finally {
      await s.b.close();
    }
  });

  it('validaciones de destino, delivery y tamaño; política hold/off/allowFrom en el pointer', async () => {
    const s = await scenario();
    try {
      const self = await s.S(s.kb, 'beto-ses', s.tokB, 'cross_set_send', { targetSetId: s.setA, message: 'x' });
      assert.equal(self.data.code, 'same_set');
      const unknown = await s.S(s.kb, 'beto-ses', s.tokB, 'cross_set_send', { targetSetId: 'set_no_existe', message: 'x' });
      assert.equal(unknown.data.code, 'unknown_set');
      assert.equal(unknown.data.status, 404);
      const sub = await s.S(s.kb, 'beto-ses', s.tokB, 'cross_set_send', { targetSetId: s.setB, message: 'x', delivery: 'subagent' });
      assert.equal(sub.data.code, 'unsupported_delivery');
      const huge = await s.S(s.kb, 'beto-ses', s.tokB, 'cross_set_send', { targetSetId: s.setB, message: 'x'.repeat(12001) });
      assert.equal(huge.data.code, 'message_too_large');
      assert.equal(huge.data.status, 413);
      const empty = await s.S(s.kb, 'beto-ses', s.tokB, 'cross_set_send', { targetSetId: s.setB, message: '  ' });
      assert.equal(empty.data.code, 'bad_request');
      const closed = createSet(s.b.hub, 'cerrado');
      addSetMember(s.b.hub, closed.id, 'caro', { role: 'lead', name: 'caro-cerrado' });
      closeSet(s.b.hub, closed.id);
      assert.equal((await s.S(s.kb, 'beto-ses', s.tokB, 'cross_set_send', { targetSetId: closed.id, message: 'x' })).data.code, 'set_closed');
      const noLead = createSet(s.b.hub, 'sin-lead');
      addSetMember(s.b.hub, noLead.id, 'caro', { role: 'member', name: 'caro-sin-lead' });
      assert.equal((await s.S(s.kb, 'beto-ses', s.tokB, 'cross_set_send', { targetSetId: noLead.id, message: 'x' })).data.code, 'no_lead');
      // hold: pointer retenido; la consulta se guarda
      await s.S(s.kc, 'caro-ses', s.tokC, 'set_inbound_policy', { inbound: 'hold' });
      const held = await s.S(s.kb, 'beto-ses', s.tokB, 'cross_set_send', { targetSetId: s.setB, message: 'en hold', idempotencyKey: 'h1' });
      assert.equal(held.data.delivery.status, 'held');
      assert.equal(held.data.delivery.wake, false);
      assert.equal(held.data.delivery.heldReason, 'retenido_por_politica');
      // off: no crea pointer y lo informa (no rompe el envío durable)
      await s.S(s.kc, 'caro-ses', s.tokC, 'set_inbound_policy', { inbound: 'off' });
      const blocked = await s.S(s.kb, 'beto-ses', s.tokB, 'cross_set_send', { targetSetId: s.setB, message: 'en off', idempotencyKey: 'h2' });
      assert.equal(blocked.ok, true, JSON.stringify(blocked.data));
      assert.equal(blocked.data.delivery.status, 'blocked');
      assert.equal(blocked.data.delivery.wake, false);
      assert.equal(blocked.data.delivery.heldReason, 'peer_not_accepting');
      await s.S(s.kc, 'caro-ses', s.tokC, 'set_inbound_policy', { inbound: 'auto', allowFrom: ['dora'] });
      const noPerm = await s.S(s.kb, 'beto-ses', s.tokB, 'cross_set_send', { targetSetId: s.setB, message: 'de beto', idempotencyKey: 'h3' });
      assert.equal(noPerm.data.delivery.heldReason, 'remitente_no_permitido');
    } finally {
      await s.b.close();
    }
  });

  it('destino sin sesión vinculada: no_session; turn_finished despacha el pointer pendiente; tope de esperas', async () => {
    const s = await scenario();
    try {
      const setC = createSet(s.b.hub, 'gamma');
      const mLead = addSetMember(s.b.hub, setC.id, 'caro', { role: 'lead', name: 'caro-gamma' });
      const sent = await s.S(s.kb, 'beto-ses', s.tokB, 'cross_set_send', { targetSetId: setC.id, message: 'para gamma' });
      assert.equal(sent.data.delivery.status, 'no_session');
      assert.equal(sent.data.delivery.notificationId, null);
      // caro vincula la sesión gamma (puede tener varias sesiones) y termina turno
      await s.S(s.kc, 'caro-gamma', mLead.token, 'set_context');
      const fin = await s.S(s.kc, 'caro-gamma', mLead.token, 'turn_finished');
      assert.equal(fin.data.dispatched, 1);
      const inbox = await tool(s.b.base, s.kc, 'caro-gamma', 'check_inbox');
      assert.ok(inbox.data.messages.some((m: { kind: string; body: string }) => m.kind === 'pointer' && /para gamma/.test(m.body)));

      // tope de esperas por miembro (5 por defecto)
      const q = await s.S(s.kb, 'beto-ses', s.tokB, 'cross_set_send', { targetSetId: s.setB, message: 'espera' });
      const waits = await Promise.all(Array.from({ length: 6 }, () => s.S(s.kb, 'beto-ses', s.tokB, 'cross_set_wait', { requestId: q.data.requestId, timeoutMs: 1500 })));
      const limited = waits.filter((w) => !w.ok && w.data.code === 'too_many_waits');
      const pending = waits.filter((w) => w.ok && w.data.status === 'pending');
      assert.equal(limited.length, 1, JSON.stringify(waits.map((w) => w.data.code ?? w.data.status)));
      assert.equal(pending.length, 5);
      assert.equal(limited[0]!.data.status, 429);
    } finally {
      await s.b.close();
    }
  });
});
