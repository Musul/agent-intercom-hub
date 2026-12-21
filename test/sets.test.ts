import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { openDb } from '../src/db.ts';
import { addSetMember, closeSet, createSet } from '../src/sets.ts';
import { auth, boot, j, rpc, tool, toolX, type Booted } from './helpers.ts';

const CLI = new URL('../src/cli.ts', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

describe('sets: CLI, identidad acotada y anotaciones', () => {
  it('CLI: set:create/list/close, member:add/list; el token se muestra UNA vez y no queda en listas ni auditoría', () => {
    const dir = mkdtempSync(join(tmpdir(), 'intercom-sets-'));
    const env = { ...process.env, INTERCOM_DB: join(dir, 'x.db') };
    const cli = (...a: string[]) => execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...a], { env, encoding: 'utf8' });
    try {
      cli('agent:add', 'ana', '--name', 'Ana');
      cli('agent:add', 'beto', '--name', 'Beto');
      const created = cli('set:create', 'alpha');
      assert.match(created, /Set creado: set_[0-9a-f]{24} \(alpha\)/);
      const sets = JSON.parse(cli('set:list', '--json'));
      assert.equal(sets.length, 1);
      assert.equal(sets[0].name, 'alpha');
      assert.equal(sets[0].status, 'active');
      const setRef = sets[0].id;
      const leadOut = cli('member:add', setRef, 'ana', '--role', 'lead', '--name', 'Ana Lead');
      const token = leadOut.match(/aim_[A-Za-z0-9_-]{20,}/)?.[0];
      assert.ok(token, 'member:add debe mostrar el token aim_ una vez');
      const subOut = cli('member:add', setRef, 'beto', '--role', 'subagent', '--parent', leadOut.match(/mem_[0-9a-f]{24}/)?.[0] ?? '');
      const token2 = subOut.match(/aim_[A-Za-z0-9_-]{20,}/)?.[0];
      assert.ok(token2 && token2 !== token);
      const members = JSON.parse(cli('member:list', '--json'));
      assert.equal(members.length, 2);
      const text = JSON.stringify(members);
      assert.ok(!text.includes(token) && !text.includes(token2), 'member:list no puede filtrar tokens');
      assert.ok(!/token_hash|aim_/.test(text), 'member:list no muestra hashes ni tokens');
      assert.equal(members.find((m: { role: string }) => m.role === 'lead').name, 'Ana Lead');
      assert.equal(members.find((m: { role: string }) => m.role === 'subagent').retired, false);
      assert.throws(() => cli('member:add', setRef, 'ana', '--name', 'Ana Lead'), /ya tiene un miembro/);
      // Auditoría: sin token ni hash
      const db = openDb(join(dir, 'x.db'));
      const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
      assert.equal(version, 6);
      const audit = db.prepare('SELECT action, detail FROM audit').all() as { action: string; detail: string }[];
      db.close();
      assert.ok(audit.some((a) => a.action === 'set_member_added'));
      for (const a of audit) {
        assert.ok(!a.detail.includes(token!) && !a.detail.includes(token2!), `token en auditoría: ${a.action}`);
        assert.ok(!/[0-9a-f]{64}/.test(a.detail), 'hash en auditoría');
      }
      const stats = JSON.parse(cli('stats', '--json'));
      assert.equal(stats.sets_activos, 1);
      assert.equal(stats.miembros_set, 2);
      const closed = cli('set:close', 'alpha');
      assert.match(closed, /Sus tokens ya no valen/);
      assert.equal(JSON.parse(cli('set:list', '--json'))[0].status, 'closed');
      assert.match(cli('set:close', 'alpha'), /ya estaba cerrado/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('sets: cabecera X-Intercom-Set-Token y vínculo de sesión', () => {
  let b: Booted;
  let ka: string;
  let kb: string;
  let setA: string;
  let setB: string;
  let tokLead: string;
  let tokMember: string;
  let tokOther: string;
  let tokB: string;

  before(async () => {
    b = await boot({ ratePerMinute: 10_000, maxBodyBytes: 4096 });
    ka = b.agent('ana', 'Ana');
    kb = b.agent('beto', 'Beto');
    const set = createSet(b.hub, 'alpha');
    setA = set.id;
    tokLead = addSetMember(b.hub, setA, 'ana', { role: 'lead', name: 'ana-lead' }).token;
    tokMember = addSetMember(b.hub, setA, 'beto', { role: 'member', name: 'beto-dev' }).token;
    tokOther = addSetMember(b.hub, setA, 'beto', { role: 'member', name: 'beto-otro' }).token;
  });
  after(() => b.close());

  it('sin cabecera: get_node_status.set es null; con cabecera válida: identidad del set y sesión vinculada', async () => {
    const plain = await tool(b.base, ka, 'sin-set', 'get_node_status');
    assert.equal(plain.ok, true);
    assert.equal(plain.data.set, null);
    const withSet = await toolX(b.base, ka, 'ana-api', { 'X-Intercom-Set-Token': tokLead }, 'get_node_status');
    assert.equal(withSet.ok, true);
    assert.equal(withSet.data.set.setId, setA);
    assert.equal(withSet.data.set.role, 'lead');
    assert.equal(withSet.data.set.memberName, 'ana-lead');
    const bound = b.hub.db.prepare('SELECT set_id, member_id FROM set_member_sessions WHERE session_id = (SELECT id FROM sessions WHERE agent_id = ? AND name = ?)').get('ana', 'ana-api') as { set_id: string; member_id: string } | undefined;
    assert.equal(bound?.set_id, setA);
  });

  it('token desconocido, malformado o de otro agente se rechaza; cabecera duplicada también', async () => {
    for (const bad of ['aim_' + 'x'.repeat(30), 'no-es-token', '']) {
      const r = await fetch(`${b.base}/v1/tools/set_context`, { method: 'POST', headers: { ...auth(ka, 's'), 'X-Intercom-Set-Token': bad }, body: '{}' });
      assert.equal(r.status, 401, `token ${JSON.stringify(bad.slice(0, 12))} → ${r.status}`);
      assert.equal((await j(r)).error, 'invalid_set_token');
    }
    const mismatch = await fetch(`${b.base}/v1/tools/set_context`, { method: 'POST', headers: { ...auth(ka, 's'), 'X-Intercom-Set-Token': tokMember }, body: '{}' });
    assert.equal(mismatch.status, 403);
    assert.equal((await j(mismatch)).error, 'set_agent_mismatch');
    // Cabecera duplicada (ambas válidas o una válida y otra falsa): 400 ambigua
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(`${b.base}/v1/tools/set_context`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ka}`, 'X-Session-Name': 'dup', 'Content-Type': 'application/json', 'X-Intercom-Set-Token': [tokLead, tokOther] },
      }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end('{}');
    });
    assert.equal(status, 400);
    // Un agente no puede usar la sesión vinculada a otro miembro de un set activo
    await toolX(b.base, kb, 'beto-sesion', { 'X-Intercom-Set-Token': tokMember }, 'set_context');
    const conflict = await toolX(b.base, kb, 'beto-sesion', { 'X-Intercom-Set-Token': tokOther }, 'set_context');
    assert.equal(conflict.ok, false);
    assert.equal(conflict.data.code, 'session_bound');
    assert.equal(conflict.data.status, 409);
  });

  it('una sesión no puede estar en dos sets activos; al cerrar el set antiguo se puede reasignar', async () => {
    const s2 = createSet(b.hub, 'beta');
    setB = s2.id;
    const anaA = addSetMember(b.hub, setA, 'ana', { role: 'member', name: 'ana-a' }).token;
    const anaB = addSetMember(b.hub, setB, 'ana', { role: 'member', name: 'ana-b' }).token;
    tokB = anaB;
    const first = await toolX(b.base, ka, 'compartida', { 'X-Intercom-Set-Token': anaA }, 'set_context');
    assert.equal(first.ok, true, JSON.stringify(first.data));
    const second = await toolX(b.base, ka, 'compartida', { 'X-Intercom-Set-Token': anaB }, 'set_context');
    assert.equal(second.ok, false);
    assert.equal(second.data.code, 'session_bound');
    closeSet(b.hub, setA);
    // setA cerrado: su token ya no vale
    const closed = await toolX(b.base, ka, 'otra', { 'X-Intercom-Set-Token': anaA }, 'set_context');
    assert.equal(closed.ok, false);
    assert.equal(closed.data.code, 'set_closed');
    // la sesión se puede reasignar al set B activo
    const rebound = await toolX(b.base, ka, 'compartida', { 'X-Intercom-Set-Token': anaB }, 'set_context');
    assert.equal(rebound.ok, true, JSON.stringify(rebound.data));
    assert.equal(rebound.data.setId, setB);
  });

  it('las herramientas de set exigen token y rechazan argumentos de identidad o desconocidos', async () => {
    const missing = await tool(b.base, ka, 's', 'set_context');
    assert.equal(missing.ok, false);
    assert.equal(missing.data.code, 'set_token_required');
    const calls: [string, Record<string, unknown>][] = [
      ['set_context', { setId: setB }],
      ['set_message_send', { message: 'hola', fromMemberId: 'mem_x' }],
      ['set_messages_read', { memberId: 'mem_x' }],
      ['set_tasks_list', { setId: setB }],
      ['proposal_create', { title: 't', proposal: 'p', authorMemberId: 'mem_x' }],
      ['list_sets', { memberId: 'x' }],
      ['cross_set_send', { targetSetId: setB, message: 'x', fromSetId: setB }],
      ['cross_set_wait', { requestId: 'req_x', memberId: 'x' }],
    ];
    for (const [name, args] of calls) {
      const r = await toolX(b.base, ka, 's2', { 'X-Intercom-Set-Token': tokB }, name, args);
      assert.equal(r.ok, false, `${name} aceptó argumentos extra`);
      assert.equal(r.data.code, 'invalid_arguments', `${name}: ${JSON.stringify(r.data)}`);
    }
  });

  it('anotaciones MCP en tools/list y /v1/tools: todas las herramientas, readOnlyHint correcto', async () => {
    const { body } = await rpc(b.base, ka, 's', 'tools/list');
    const tools = body.result.tools as { name: string; annotations: { readOnlyHint: boolean; destructiveHint: boolean; openWorldHint: boolean } }[];
    const names = tools.map((t) => t.name);
    for (const n of ['set_context', 'set_message_send', 'set_messages_read', 'turn_finished', 'set_tasks_list', 'set_task_create', 'set_task_update', 'set_task_handoff_confirm', 'proposal_create', 'proposals_list', 'list_sets', 'cross_set_send', 'cross_set_inbox', 'cross_set_wait', 'cross_set_reply']) {
      assert.ok(names.includes(n), `falta ${n}`);
    }
    assert.ok(!names.some((n) => /proposal.*(approve|reject)/i.test(n)), 'no debe existir herramienta de decisión de propuestas');
    for (const t of tools) {
      assert.equal(typeof t.annotations?.readOnlyHint, 'boolean', t.name);
      assert.equal(t.annotations.destructiveHint, false, t.name);
      assert.equal(t.annotations.openWorldHint, false, t.name);
    }
    const by = (n: string) => tools.find((t) => t.name === n)!.annotations.readOnlyHint;
    for (const n of ['get_node_status', 'list_peers', 'set_context', 'set_messages_read', 'set_tasks_list', 'proposals_list', 'list_sets', 'cross_set_inbox', 'cross_set_wait', 'read_channel']) assert.equal(by(n), true, n);
    for (const n of ['set_message_send', 'turn_finished', 'set_task_create', 'set_task_update', 'set_task_handoff_confirm', 'proposal_create', 'cross_set_send', 'cross_set_reply', 'message_peer', 'check_inbox', 'post_channel']) assert.equal(by(n), false, n);
    const rest = await j(await fetch(`${b.base}/v1/tools`, { headers: auth(ka) }));
    assert.deepEqual(rest.tools.map((t: { name: string }) => t.name), names);
    for (const t of rest.tools) assert.equal(t.annotations.destructiveHint, false);
  });
});
