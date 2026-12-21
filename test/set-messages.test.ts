import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { addSetMember, createSet } from '../src/sets.ts';
import { boot, tool, toolX, type Booted } from './helpers.ts';

interface Scenario {
  b: Booted;
  ka: string; kb: string; kc: string;
  setId: string;
  tokA: string; tokB: string; tokC: string; tokSub: string;
  memA: string; memB: string; memC: string; memSub: string;
}

async function scenario(over: Parameters<typeof boot>[0] = {}): Promise<Scenario> {
  const b = await boot({ ratePerMinute: 10_000, ...over });
  const ka = b.agent('ana', 'Ana');
  const kb = b.agent('beto', 'Beto');
  const kc = b.agent('caro', 'Caro');
  const set = createSet(b.hub, 'equipo');
  const mAna = addSetMember(b.hub, set.id, 'ana', { role: 'lead', name: 'ana-lead' });
  const mBeto = addSetMember(b.hub, set.id, 'beto', { role: 'member', name: 'beto-dev' });
  const mCaro = addSetMember(b.hub, set.id, 'caro', { role: 'member', name: 'caro-qa' });
  const mSub = addSetMember(b.hub, set.id, 'beto', { role: 'subagent', name: 'beto-sub', parentMemberId: mBeto.member.id });
  return {
    b, ka, kb, kc, setId: set.id,
    tokA: mAna.token, tokB: mBeto.token, tokC: mCaro.token, tokSub: mSub.token,
    memA: mAna.member.id, memB: mBeto.member.id, memC: mCaro.member.id, memSub: mSub.member.id,
  };
}

const S = (s: Scenario, key: string, session: string, token: string, name: string, args: Record<string, unknown> = {}) =>
  toolX(s.b.base, key, session, { 'X-Intercom-Set-Token': token }, name, args);

describe('set messaging: contexto, envío, pointers y lectura', () => {
  it('set_context devuelve set/miembro/miembros/subagentes/tareas/instrucciones y marca busy; turn_finished idle', async () => {
    const s = await scenario();
    try {
      const ctx = await S(s, s.ka, 'ana-api', s.tokA, 'set_context');
      assert.equal(ctx.ok, true, JSON.stringify(ctx.data));
      assert.equal(ctx.data.setId, s.setId);
      assert.equal(ctx.data.set.name, 'equipo');
      assert.equal(ctx.data.member.role, 'lead');
      assert.equal(ctx.data.member.memberId, s.memA);
      assert.equal(ctx.data.member.activity, 'busy');
      assert.deepEqual(ctx.data.members.map((m: { memberId: string }) => m.memberId).sort(), [s.memA, s.memB, s.memC].sort());
      assert.equal(ctx.data.subagents.length, 1);
      assert.equal(ctx.data.subagents[0].parentMemberId, s.memB);
      assert.equal(ctx.data.tasks.length, 0);
      assert.match(ctx.data.instructions, /set_message_send/);
      assert.match(ctx.data.instructions, /subagent/);
      assert.ok(!JSON.stringify(ctx.data).includes('token'), 'no debe exponer tokens');
      const idle = await S(s, s.ka, 'ana-api', s.tokA, 'turn_finished');
      assert.equal(idle.ok, true);
      assert.equal(idle.data.state, 'idle');
      const row = s.b.hub.db.prepare('SELECT activity FROM set_members WHERE id = ?').get(s.memA) as { activity: string };
      assert.equal(row.activity, 'idle');
    } finally {
      await s.b.close();
    }
  });

  it('envío dirigido: mensaje en el set + pointer kind pointer en el buzón normal; replyTo y responseStatus', async () => {
    const s = await scenario();
    try {
      await S(s, s.kb, 'beto-web', s.tokB, 'set_context');
      const sent = await S(s, s.ka, 'ana-api', s.tokA, 'set_message_send', { toMemberId: s.memB, kind: 'decision', message: 'Usaremos SQLite', idempotencyKey: 'k1' });
      assert.equal(sent.ok, true, JSON.stringify(sent.data));
      assert.equal(sent.data.messageId.startsWith('setmsg_'), true);
      assert.equal(sent.data.fromMemberId, s.memA);
      assert.equal(sent.data.toMemberId, s.memB);
      assert.equal(sent.data.kind, 'decision');
      assert.equal(sent.data.duplicate, false);
      assert.equal(sent.data.delivery.status, 'queued');
      assert.equal(sent.data.delivery.wake, true);
      assert.ok(sent.data.delivery.notificationId);
      assert.equal(sent.data.responseStatus, 'queued');

      // pointer en el buzón normal de la sesión vinculada de beto (hooks/canal/vigilante lo ven)
      const inbox = await tool(s.b.base, s.kb, 'beto-web', 'check_inbox');
      const pointer = inbox.data.messages.find((m: { kind: string }) => m.kind === 'pointer');
      assert.ok(pointer, `no llegó pointer: ${JSON.stringify(inbox.data)}`);
      assert.equal(pointer.id, sent.data.delivery.notificationId);
      assert.equal(pointer.wake, true);
      assert.equal(pointer.kind, 'pointer');
      assert.match(pointer.body, /Usaremos SQLite/);
      assert.match(pointer.body, /set_messages_read/);

      // idempotencia: mismo id y sin segundo pointer
      const dup = await S(s, s.ka, 'ana-api', s.tokA, 'set_message_send', { toMemberId: s.memB, kind: 'decision', message: 'Usaremos SQLite', idempotencyKey: 'k1' });
      assert.equal(dup.data.messageId, sent.data.messageId);
      assert.equal(dup.data.duplicate, true);
      const pointers = s.b.hub.db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE kind = 'pointer' AND to_session = (SELECT id FROM sessions WHERE agent_id='beto' AND name='beto-web')`).get() as { n: number };
      assert.equal(pointers.n, 1);

      // antes de leer, el remitente ve queued; beto lee (marca delivered_at) y responde
      const readBySenderBefore = await S(s, s.ka, 'ana-api', s.tokA, 'set_messages_read', {});
      assert.equal(readBySenderBefore.data.messages[0].responseStatus, 'queued');
      const readB = await S(s, s.kb, 'beto-web', s.tokB, 'set_messages_read', { limit: 10 });
      assert.equal(readB.data.messages.length, 1);
      assert.match(readB.data.messages[0].message, /Usaremos SQLite/);
      assert.ok(readB.data.messages[0].deliveredAt);
      const stored = s.b.hub.db.prepare('SELECT delivered_at FROM set_messages WHERE id = ?').get(sent.data.messageId) as { delivered_at: number | null };
      assert.ok(stored.delivered_at);
      const readBySenderAfter = await S(s, s.ka, 'ana-api', s.tokA, 'set_messages_read', {});
      assert.equal(readBySenderAfter.data.messages.find((m: { id: string }) => m.id === sent.data.messageId).responseStatus, 'delivered_no_reply_yet');

      // caro no puede responder a un mensaje dirigido a beto
      const notMine = await S(s, s.kc, 'caro-qa', s.tokC, 'set_message_send', { replyTo: sent.data.messageId, message: 'me meto' });
      assert.equal(notMine.ok, false);
      assert.equal(notMine.data.code, 'not_recipient');
      assert.equal(notMine.data.status, 404);
      // toMemberId que no coincide con el emisor original
      const mismatch = await S(s, s.kb, 'beto-web', s.tokB, 'set_message_send', { replyTo: sent.data.messageId, toMemberId: s.memC, message: 'mal' });
      assert.equal(mismatch.data.code, 'peer_mismatch');
      // beto responde
      const reply = await S(s, s.kb, 'beto-web', s.tokB, 'set_message_send', { replyTo: sent.data.messageId, message: 'De acuerdo', idempotencyKey: 'r1' });
      assert.equal(reply.ok, true, JSON.stringify(reply.data));
      assert.equal(reply.data.toMemberId, s.memA);
      // replay de la respuesta con misma clave: idempotente
      const replyDup = await S(s, s.kb, 'beto-web', s.tokB, 'set_message_send', { replyTo: sent.data.messageId, message: 'De acuerdo', idempotencyKey: 'r1' });
      assert.equal(replyDup.data.messageId, reply.data.messageId);
      assert.equal(replyDup.data.duplicate, true);
      // segunda respuesta con otra clave: already_replied
      const again = await S(s, s.kb, 'beto-web', s.tokB, 'set_message_send', { replyTo: sent.data.messageId, message: 'otra' });
      assert.equal(again.data.code, 'already_replied');
      assert.equal(again.data.status, 409);
      // ana recibió pointer de la respuesta y ve el hilo respondido
      const anaInbox = await tool(s.b.base, s.ka, 'ana-api', 'check_inbox');
      assert.ok(anaInbox.data.messages.some((m: { kind: string; body: string }) => m.kind === 'pointer' && /De acuerdo/.test(m.body)));
      const thread = await S(s, s.ka, 'ana-api', s.tokA, 'set_messages_read', {});
      const orig = thread.data.messages.find((m: { id: string }) => m.id === sent.data.messageId);
      assert.equal(orig.responseStatus, 'answered');
      assert.equal(orig.reply, 'De acuerdo');
      assert.ok(thread.data.messages.some((m: { id: string }) => m.id === reply.data.messageId));
    } finally {
      await s.b.close();
    }
  });

  it('autoinvío, difusión, kind/delivery inválidos y tamaño máximo', async () => {
    const s = await scenario();
    try {
      await S(s, s.kb, 'beto-web', s.tokB, 'set_context');
      const self = await S(s, s.ka, 'ana-api', s.tokA, 'set_message_send', { toMemberId: s.memA, message: 'yo' });
      assert.equal(self.data.code, 'cannot_message_self');
      // difusión: sin destino ni replyTo; no genera pointer; todos la leen
      const cast = await S(s, s.ka, 'ana-api', s.tokA, 'set_message_send', { kind: 'blocker', message: 'Bloqueo general' });
      assert.equal(cast.ok, true, JSON.stringify(cast.data));
      assert.equal(cast.data.toMemberId, null);
      assert.equal(cast.data.responseStatus, 'broadcast');
      assert.equal(cast.data.delivery.status, 'broadcast');
      const inboxB = await tool(s.b.base, s.kb, 'beto-web', 'check_inbox');
      assert.ok(!inboxB.data.messages.some((m: { body: string }) => /Bloqueo general/.test(m.body)), 'la difusión no crea pointer');
      const readC = await S(s, s.kc, 'caro-qa', s.tokC, 'set_messages_read', {});
      assert.ok(readC.data.messages.some((m: { id: string; message: string }) => m.id === cast.data.messageId && /Bloqueo general/.test(m.message)));

      const badKind = await S(s, s.ka, 'ana-api', s.tokA, 'set_message_send', { message: 'x', kind: 'gritar' });
      assert.equal(badKind.data.code, 'invalid_arguments');
      const sub = await S(s, s.ka, 'ana-api', s.tokA, 'set_message_send', { message: 'x', toMemberId: s.memB, delivery: 'subagent' });
      assert.equal(sub.ok, false);
      assert.equal(sub.data.code, 'unsupported_delivery');
      const empty = await S(s, s.ka, 'ana-api', s.tokA, 'set_message_send', { message: '   ' });
      assert.equal(empty.data.code, 'bad_request');
      const big = await S(s, s.ka, 'ana-api', s.tokA, 'set_message_send', { toMemberId: s.memB, message: 'x'.repeat(12001) });
      assert.equal(big.ok, false);
      assert.equal(big.data.code, 'message_too_large');
      assert.equal(big.data.status, 413);
      const max = await S(s, s.ka, 'ana-api', s.tokA, 'set_message_send', { toMemberId: s.memB, message: 'y'.repeat(12000) });
      assert.equal(max.ok, true);
      const unknown = await S(s, s.ka, 'ana-api', s.tokA, 'set_message_send', { toMemberId: 'mem_no_existe', message: 'x' });
      assert.equal(unknown.data.code, 'unknown_member');
      assert.equal(unknown.data.status, 404);
    } finally {
      await s.b.close();
    }
  });

  it('política de entrada y freno de bucles aplican al pointer; hold/off/allowFrom/wakePerHour', async () => {
    const s = await scenario();
    try {
      await S(s, s.ka, 'ana-api', s.tokA, 'set_context');
      await S(s, s.kb, 'beto-web', s.tokB, 'set_context');
      // hold: pointer retenido wake=0; turno humano lo entrega
      await S(s, s.kb, 'beto-web', s.tokB, 'set_inbound_policy', { inbound: 'hold' });
      const held = await S(s, s.ka, 'ana-api', s.tokA, 'set_message_send', { toMemberId: s.memB, message: 'en hold' });
      assert.equal(held.data.delivery.status, 'held');
      assert.equal(held.data.delivery.wake, false);
      assert.equal(held.data.delivery.heldReason, 'retenido_por_politica');
      const row = s.b.hub.db.prepare(`SELECT wake, held_reason FROM messages WHERE id = ?`).get(held.data.delivery.notificationId) as { wake: number; held_reason: string };
      assert.equal(row.wake, 0);
      assert.equal(row.held_reason, 'retenido_por_politica');
      const ht = await fetch(`${s.b.base}/v1/human-turn`, { method: 'POST', headers: { Authorization: `Bearer ${s.kb}`, 'X-Session-Name': 'beto-web', 'X-Intercom-Set-Token': s.tokB } });
      const htBody: any = await ht.json();
      assert.ok(htBody.result.messages.some((m: { kind: string }) => m.kind === 'pointer'));
      await tool(s.b.base, s.kb, 'beto-web', 'acknowledge_messages', { messageIds: [held.data.delivery.notificationId] });
      // off: rechaza el envío
      await S(s, s.kb, 'beto-web', s.tokB, 'set_inbound_policy', { inbound: 'off' });
      const before = (s.b.hub.db.prepare('SELECT COUNT(*) AS n FROM set_messages').get() as { n: number }).n;
      const off = await S(s, s.ka, 'ana-api', s.tokA, 'set_message_send', { toMemberId: s.memB, message: 'en off' });
      assert.equal(off.ok, false);
      assert.equal(off.data.code, 'peer_not_accepting');
      assert.equal(off.data.status, 403);
      assert.equal((s.b.hub.db.prepare('SELECT COUNT(*) AS n FROM set_messages').get() as { n: number }).n, before, 'no debe guardarse si rechazó');
      await S(s, s.kb, 'beto-web', s.tokB, 'set_inbound_policy', { inbound: 'auto' });
      // allowFrom
      await S(s, s.kb, 'beto-web', s.tokB, 'set_inbound_policy', { allowFrom: ['caro'] });
      const noPerm = await S(s, s.ka, 'ana-api', s.tokA, 'set_message_send', { toMemberId: s.memB, message: 'de ana' });
      assert.equal(noPerm.data.delivery.heldReason, 'remitente_no_permitido');
      await S(s, s.kc, 'caro-qa', s.tokC, 'set_context');
      const perm = await S(s, s.kc, 'caro-qa', s.tokC, 'set_message_send', { toMemberId: s.memB, message: 'de caro' });
      assert.equal(perm.data.delivery.status, 'queued');
      assert.equal(perm.data.delivery.wake, true);
      await S(s, s.kb, 'beto-web', s.tokB, 'set_inbound_policy', { allowFrom: [] });
      // wakePerHour
      await S(s, s.kb, 'beto-web', s.tokB, 'set_inbound_policy', { wakePerHour: 2 });
      const one = await S(s, s.ka, 'ana-api', s.tokA, 'set_message_send', { toMemberId: s.memB, message: 'uno' });
      const two = await S(s, s.ka, 'ana-api', s.tokA, 'set_message_send', { toMemberId: s.memB, message: 'dos' });
      assert.equal(one.data.delivery.wake, true);
      assert.equal(two.data.delivery.wake, false);
      assert.equal(two.data.delivery.heldReason, 'tope_por_hora');
    } finally {
      await s.b.close();
    }
  });

  it('freno de bucles: mensajes seguidos entre dos sesiones se pausan y el turno humano lo reanuda', async () => {
    const s = await scenario({ loopMaxExchanges: 1 });
    try {
      await S(s, s.ka, 'ana-api', s.tokA, 'set_context');
      await S(s, s.kb, 'beto-web', s.tokB, 'set_context');
      const m1 = await S(s, s.ka, 'ana-api', s.tokA, 'set_message_send', { toMemberId: s.memB, message: 'ping 1' });
      const m2 = await S(s, s.kb, 'beto-web', s.tokB, 'set_message_send', { toMemberId: s.memA, message: 'pong 1' });
      const m3 = await S(s, s.ka, 'ana-api', s.tokA, 'set_message_send', { toMemberId: s.memB, message: 'ping 2' });
      assert.equal(m1.data.delivery.wake, true);
      assert.equal(m2.data.delivery.wake, true);
      assert.equal(m3.data.delivery.wake, false);
      assert.equal(m3.data.delivery.heldReason, 'freno_de_bucle');
      const inboxB = await tool(s.b.base, s.kb, 'beto-web', 'check_inbox');
      assert.ok(inboxB.data.messages.some((m: { kind: string; wake?: boolean }) => m.kind === 'system' && m.wake === false));
      const ht = await fetch(`${s.b.base}/v1/human-turn`, { method: 'POST', headers: { Authorization: `Bearer ${s.kb}`, 'X-Session-Name': 'beto-web', 'X-Intercom-Set-Token': s.tokB } });
      const htJson: any = await ht.json();
      assert.equal(htJson.result.resumedConversations, 1);
      const m4 = await S(s, s.ka, 'ana-api', s.tokA, 'set_message_send', { toMemberId: s.memB, message: 'tras persona' });
      assert.equal(m4.data.delivery.wake, true);
    } finally {
      await s.b.close();
    }
  });

  it('sin sesión vinculada: notifyStatus no_session; al vincular y turn_finished despacha el pointer pendiente', async () => {
    const s = await scenario();
    try {
      await S(s, s.ka, 'ana-api', s.tokA, 'set_context');
      const sent = await S(s, s.ka, 'ana-api', s.tokA, 'set_message_send', { toMemberId: s.memC, message: 'guardado para luego' });
      assert.equal(sent.data.delivery.status, 'no_session');
      assert.equal(sent.data.delivery.notificationId, null);
      assert.match(sent.data.delivery.note, /sesión vinculada/);
      const row = s.b.hub.db.prepare('SELECT notify_status, pointer_message_id FROM set_messages WHERE id = ?').get(sent.data.messageId) as { notify_status: string; pointer_message_id: string | null };
      assert.equal(row.notify_status, 'no_session');
      assert.equal(row.pointer_message_id, null);
      // caro vincula su sesión y termina turno: se despacha el aviso pendiente
      await S(s, s.kc, 'caro-qa', s.tokC, 'set_context');
      const finished = await S(s, s.kc, 'caro-qa', s.tokC, 'turn_finished');
      assert.equal(finished.data.dispatched, 1);
      const row2 = s.b.hub.db.prepare('SELECT notify_status, pointer_message_id FROM set_messages WHERE id = ?').get(sent.data.messageId) as { notify_status: string; pointer_message_id: string | null };
      assert.equal(row2.notify_status, 'queued');
      assert.ok(row2.pointer_message_id);
      const inbox = await tool(s.b.base, s.kc, 'caro-qa', 'check_inbox');
      assert.ok(inbox.data.messages.some((m: { id: string }) => m.id === row2.pointer_message_id));
      // el segundo turn_finished ya no duplica
      const again = await S(s, s.kc, 'caro-qa', s.tokC, 'turn_finished');
      assert.equal(again.data.dispatched, 0);
    } finally {
      await s.b.close();
    }
  });

  it('set_messages_read: cursor afterId, limit y aislamiento de otro set', async () => {
    const s = await scenario();
    try {
      const other = createSet(s.b.hub, 'otro');
      addSetMember(s.b.hub, other.id, 'ana', { role: 'lead', name: 'ana-otro' });
      const all = await S(s, s.ka, 'ana-api', s.tokA, 'set_context');
      assert.equal(all.ok, true);
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) ids.push((await S(s, s.ka, 'ana-api', s.tokA, 'set_message_send', { message: `m${i}` })).data.messageId);
      const page1 = await S(s, s.ka, 'ana-api', s.tokA, 'set_messages_read', { limit: 2 });
      assert.equal(page1.data.messages.length, 2);
      assert.equal(page1.data.hasMore, true);
      assert.equal(page1.data.nextAfterId, page1.data.messages[1].id);
      const page2 = await S(s, s.ka, 'ana-api', s.tokA, 'set_messages_read', { limit: 10, afterId: page1.data.nextAfterId });
      assert.equal(page2.data.messages.length, 3);
      assert.equal(page2.data.hasMore, false);
      assert.deepEqual([...page1.data.messages, ...page2.data.messages].map((m: { id: string }) => m.id), ids);
      const badCursor = await S(s, s.ka, 'ana-api', s.tokA, 'set_messages_read', { afterId: 'setmsg_de_otro' });
      assert.equal(badCursor.data.code, 'invalid_cursor');
    } finally {
      await s.b.close();
    }
  });

  it('el hook Stop llama turn_finished con X-Intercom-Set-Token', async () => {
    const s = await scenario();
    const home = mkdtempSync(join(tmpdir(), 'ic-hook-'));
    try {
      // conexión MCP con estado e instancia para que el hook encuentre la sesión
      const init = await fetch(`${s.b.base}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${s.kb}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'X-Session-Name': 'hook-ses', 'X-Session-Instance': 'hook-inst' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'codex', version: '1' } } }),
      });
      assert.equal(init.status, 200);
      // deja al miembro busy con set_context
      const busy = await toolX(s.b.base, s.kb, 'hook-ses', { 'X-Intercom-Set-Token': s.tokB }, 'set_context');
      assert.equal(busy.ok, true);
      assert.equal((s.b.hub.db.prepare('SELECT activity FROM set_members WHERE id = ?').get(s.memB) as { activity: string }).activity, 'busy');
      const cwd = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
      const child = spawn(process.execPath, ['skill/agent-intercom/scripts/intercom-hook.mjs', '--client', 'codex', '--event', 'Stop'], {
        cwd,
        env: {
          ...process.env, AGENT_INTERCOM_KEY: s.kb, AGENT_INTERCOM_URL: s.b.base, CLAUNCH_INTERCOM_SET_TOKEN: s.tokB,
          INTERCOM_INSTANCE: 'hook-inst', HOME: home, USERPROFILE: home,
        },
      });
      child.stdin.end('{}');
      let out = '';
      child.stdout.on('data', (c: Buffer) => (out += c.toString()));
      const code = await new Promise<number>((resolve) => child.on('exit', (c) => resolve(c ?? -1)));
      assert.equal(code, 0, out);
      const row = s.b.hub.db.prepare('SELECT activity FROM set_members WHERE id = ?').get(s.memB) as { activity: string };
      assert.equal(row.activity, 'idle', 'turn_finished del hook debe dejar idle (cabecera de set reenviada)');
    } finally {
      rmSync(home, { recursive: true, force: true });
      await s.b.close();
    }
  });
});
