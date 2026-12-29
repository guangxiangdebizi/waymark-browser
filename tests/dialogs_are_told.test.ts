import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import type { WaymarkError } from '../src/errors.js';
import { perceptionHarness, refOf, type PerceptionHarness } from './fixtures/perception.js';

// Waymark answers what a page asks. Whoever acts has to hear of every question, or takes an answer for something the page did.
const PAGE = `<title>-</title><body><button onclick="alert('Your session is old'); document.title = String(confirm('Delete it all the same?'))">Delete</button><button>Quiet</button>
  <input id="a" aria-label="Name"><input id="b" aria-label="Street"><script>a.addEventListener('input', () => { if (b.dataset.new) return; const other = b.cloneNode(); other.dataset.new = 1; b.replaceWith(other); alert('Checked'); });</script></body>`;
let h: PerceptionHarness;
before(async () => { h = await perceptionHarness({ '/ask': PAGE }); });
after(async () => { await h.close(); });

test('a question that follows another dialog is told with it', { timeout: 60_000 }, async () => {
  const { id, page } = await h.open('/ask');
  const act = (input: object) => h.runtime.act({ page: id, kind: 'click', ...input } as never) as Promise<{ dialogs?: unknown }>;
  const error = await act({ text: 'Delete' }).then(() => assert.fail('no error'), (failure: WaymarkError) => failure);
  assert.equal(error.code, 'UNEXPECTED_DIALOG');
  assert.deepEqual((error.data.dialogs as Array<{ type: string; answer: string }>)?.map(dialog => [dialog.type, dialog.answer]), [['alert', 'accepted'], ['confirm', 'dismissed']]);
  assert.match(error.message, /alert "Your session is old".*confirm "Delete it all the same\?" \(dismissed\).*onDialog: "accept"/);
  assert.equal((error.data.dialog as { type: string }).type, 'confirm', 'the question is what has to be answered');
  assert.equal(await page.title(), 'false');
  assert.equal((await act({ text: 'Quiet' })).dialogs, undefined, 'and it is told once');
});

test('a dialog that an act met before it failed for another reason is told with the next result', { timeout: 60_000 }, async () => {
  const { id } = await h.open('/ask'), text = (await h.runtime.snapshot(id)).text, ref = (name: string) => refOf(text, new RegExp(`"${name}"`));
  await assert.rejects(h.runtime.act({ page: id, kind: 'fill', fields: [{ ref: ref('Name'), value: 'A' }, { ref: ref('Street'), value: 'B' }] } as never), (error: WaymarkError) => error.code === 'STALE_REF');
  const next = await h.runtime.act({ page: id, kind: 'click', text: 'Quiet' } as never) as { dialogs?: Array<{ message: string }> };
  assert.deepEqual(next.dialogs?.map(dialog => dialog.message), ['Checked']);
});
