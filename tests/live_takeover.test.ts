import assert from 'node:assert/strict';
import test from 'node:test';
import { waymarkHarness } from './fixtures/waymarkServer.js';

test('live control excludes AI writes even on a user tab and yields only its own takeover', async t => {
  const h = await waymarkHarness({ '/edit': '<label>Draft <input></label>' });
  t.after(() => h.close());
  const agent = await h.agent('writer');
  await agent.call('name_session', { name: 'Writer' });
  const own = (await agent.call('tabs', { action: 'new', url: h.base + '/edit' })).data.id;
  const user = (await h.open('/edit')).id;
  const hold = async (id: number, held: boolean) => {
    const answer = await h.api('/api/copilot/' + id + '/act', { kind: 'human.hold', held });
    assert.equal(answer.status, 200);
    assert.equal(answer.body.held, held);
  };
  const edit = (page: number) => agent.call('act', { page, kind: 'fill', name: 'Draft', value: 'new' });
  await t.test('the console takes over while live control is open', async () => {
    await hold(own, true);
    assert.equal(h.runtime.setTabTakeover(own, true), true);
    await hold(own, false);
    assert.equal((await edit(own)).data.code, 'HUMAN_TAKEOVER');
    h.runtime.setTabTakeover(own, false);
    assert.ok((await edit(own)).ok);
  });
  await t.test('a user tab has no task but still has an input lane', async () => {
    assert.equal(h.runtime.tabOwnership.get(user)?.taskId, undefined);
    await hold(user, true);
    assert.equal((await edit(user)).data.code, 'HUMAN_TAKEOVER');
    await hold(user, false);
    assert.ok((await edit(user)).ok);
  });
});
