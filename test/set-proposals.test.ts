import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { addSetMember, createSet, decideProposal } from '../src/sets.ts';
import { boot, rpc, tool, toolX } from './helpers.ts';

describe('propuestas de set', () => {
  it('proposal_create idempotente, proposals_list con estado, decisión humana y aislamiento', async () => {
    const b = await boot({ ratePerMinute: 10_000 });
    try {
      const ka = b.agent('ana', 'Ana');
      const kb = b.agent('beto', 'Beto');
      const set = createSet(b.hub, 'equipo');
      const mA = addSetMember(b.hub, set.id, 'ana', { role: 'lead', name: 'ana-lead' });
      const mB = addSetMember(b.hub, set.id, 'beto', { role: 'member', name: 'beto-dev' });
      const other = createSet(b.hub, 'otro');
      const mO = addSetMember(b.hub, other.id, 'beto', { role: 'member', name: 'beto-otro' });
      const S = (key: string, session: string, token: string, name: string, args: Record<string, unknown> = {}) =>
        toolX(b.base, key, session, { 'X-Intercom-Set-Token': token }, name, args);

      const p1 = await S(kb, 'beto-web', mB.token, 'proposal_create', { title: 'Cambiar contrato', proposal: 'Propongo cambiar X por Y', idempotencyKey: 'p1' });
      assert.equal(p1.ok, true, JSON.stringify(p1.data));
      assert.match(p1.data.proposalId, /^prp_/);
      assert.equal(p1.data.status, 'pending');
      assert.equal(p1.data.duplicate, false);
      const p1dup = await S(kb, 'beto-web', mB.token, 'proposal_create', { title: 'Cambiar contrato', proposal: 'Propongo cambiar X por Y', idempotencyKey: 'p1' });
      assert.equal(p1dup.data.proposalId, p1.data.proposalId);
      assert.equal(p1dup.data.duplicate, true);
      // la misma clave de otro autor crea otra propuesta
      const p2 = await S(ka, 'ana-api', mA.token, 'proposal_create', { title: 'Otra', proposal: 'Contenido 2', idempotencyKey: 'p1' });
      assert.notEqual(p2.data.proposalId, p1.data.proposalId);

      const list = await S(ka, 'ana-api', mA.token, 'proposals_list');
      assert.equal(list.data.proposals.length, 2);
      assert.ok(list.data.proposals.every((p: { status: string }) => p.status === 'pending'));
      assert.equal(list.data.proposals.find((p: { proposalId: string }) => p.proposalId === p1.data.proposalId).author, 'beto-dev');
      // otro set no las ve
      const otherList = await S(kb, 'beto-otro', mO.token, 'proposals_list');
      assert.equal(otherList.data.proposals.length, 0);

      // no hay herramienta de decisión por agentes: la decisión es humana (CLI / decideProposal)
      const listResp = await rpc(b.base, ka, 'ana-api', 'tools/list');
      assert.ok(!listResp.body.result.tools.some((t: { name: string }) => /proposal.*(approve|reject|decide)/i.test(t.name)));

      const approved = decideProposal(b.hub, p1.data.proposalId, 'approved', 'persona');
      assert.equal(approved.status, 'approved');
      assert.throws(() => decideProposal(b.hub, p1.data.proposalId, 'rejected', 'persona'), /ya fue decidida/);
      assert.equal(decideProposal(b.hub, p2.data.proposalId, 'rejected', 'persona').status, 'rejected');
      const after = await S(kb, 'beto-web', mB.token, 'proposals_list');
      const one = after.data.proposals.find((p: { proposalId: string }) => p.proposalId === p1.data.proposalId);
      assert.equal(one.status, 'approved');
      assert.equal(one.decidedBy, 'persona');
      assert.ok(one.decidedAt);
      assert.equal(after.data.proposals.find((p: { proposalId: string }) => p.proposalId === p2.data.proposalId).status, 'rejected');
      assert.throws(() => decideProposal(b.hub, 'prp_no_existe', 'approved'), /No existe/);

      // entradas inválidas / grandes
      const emptyTitle = await S(kb, 'beto-web', mB.token, 'proposal_create', { title: '  ', proposal: 'x' });
      assert.equal(emptyTitle.data.code, 'bad_request');
      const emptyBody = await S(kb, 'beto-web', mB.token, 'proposal_create', { title: 't', proposal: ' ' });
      assert.equal(emptyBody.data.code, 'bad_request');
      const huge = await S(kb, 'beto-web', mB.token, 'proposal_create', { title: 't', proposal: 'x'.repeat(16001) });
      assert.equal(huge.data.code, 'message_too_large');
      assert.equal(huge.data.status, 413);
      const spoof = await toolX(b.base, kb, 'beto-web', { 'X-Intercom-Set-Token': mB.token }, 'proposals_list', { setId: other.id });
      assert.equal(spoof.data.code, 'invalid_arguments');
      const noToken = await tool(b.base, kb, 'beto-web', 'proposals_list');
      assert.equal(noToken.data.code, 'set_token_required');
    } finally {
      await b.close();
    }
    await new Promise((r) => setTimeout(r, 50));
  });
});
