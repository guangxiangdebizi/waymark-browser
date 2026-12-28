import assert from 'node:assert/strict';
import test from 'node:test';
import { refOf } from './fixtures/perception.js';
import { waymarkHarness } from './fixtures/waymarkServer.js';

const draft = '<form method="post"><label>Draft <textarea name="body">First line</textarea></label><button>Save</button></form>';

for (const [what, html] of [
  ['a page with a named element', '<div id="__waymarkForms"></div>' + draft],
  ['a child frame', '<iframe src="OTHER_SITE/edit"></iframe>']
]) test(`#187 the same unsaved draft is held in ${what}, in claims and for a second writer`, async t => {
  const h = await waymarkHarness({ '/draft': html, '/edit': draft });
  t.after(() => h.close());
  async function writer(name: string) {
    const agent = await h.agent(name);
    await agent.call('name_session', { name });
    const page = (await agent.call('tabs', { action: 'new', url: h.base + '/draft' })).data.id;
    const ref = refOf((await h.runtime.snapshot(page)).text, /"Draft"/);
    return { page, edit: () => agent.call('act', { page, kind: 'fill', fields: [{ ref, value: name }] }) };
  }
  const one = await writer('writer-one'), two = await writer('writer-two');
  const edited = await one.edit();
  assert.ok(edited.ok, edited.text);
  const claims = (await h.api('/api/claims')).body.claims;
  const other = await two.edit();
  assert.deepEqual([claims.map((c: { page: number }) => c.page), other.data.code], [[one.page], 'CLAIMED_BY_OTHER_TASK']);
});
