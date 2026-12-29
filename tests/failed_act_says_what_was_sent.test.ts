import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { perceptionHarness, refOf, type PerceptionHarness } from './fixtures/perception.js';

// An act that ends half way has changed the page. Whoever asked for it has to know that before the next call.
const PAGE = `<title>Order</title><body style="margin:0"><input id="a" aria-label="Name"><input id="b" aria-label="Street"><input id="c" aria-label="City">
  <button role="combobox" aria-expanded="false" aria-controls="sizes" id="size" aria-label="Size" onclick="sizes.hidden = false">Pick</button><ul role="listbox" id="sizes" hidden><li role="option">Small</li><li role="option">Large</li></ul>
  <script>let gone; a.addEventListener('input', () => { if (gone) return; gone = 1; const other = b.cloneNode(); b.replaceWith(other); });</script></body>`;
let h: PerceptionHarness;
before(async () => { h = await perceptionHarness({ '/order': PAGE }, config => { config.browser.typing = { ...config.browser.typing, typoChance: 0 }; }); });
after(async () => { await h.close(); });

test('a fill, a choice and a step that end half way say so', { timeout: 60_000 }, async () => {
  const { id, page } = await h.open('/order');
  const text = (await h.runtime.snapshot(id)).text, ref = (name: string) => refOf(text, new RegExp(`"${name}"`));
  const failed = async (run: Promise<unknown>) => await run.then(() => assert.fail('it did not fail'), (error: { code?: string; data?: Record<string, unknown>; message: string }) => error);
  const fields = [{ ref: ref('Name'), value: 'Ann' }, { ref: ref('Street'), value: 'High Street 1' }, { ref: ref('City'), value: 'York' }];
  const half = await failed(h.runtime.act({ page: id, kind: 'fill', fields } as never));
  assert.deepEqual([half.code, half.data?.dispatched, half.data?.fieldsDone], ['STALE_REF', 'part', 1], half.message);
  assert.deepEqual(await page.evaluate('[a.value, c.value]'), ['Ann', '']);
  const open = await failed(h.runtime.act({ page: id, kind: 'select', selector: '#size', value: 'Medium' } as never));
  assert.deepEqual([open.code, open.data?.dispatched, open.data?.clicks], ['TARGET_NOT_FOUND', 'part', 1], open.message);
  await page.evaluate('sizes.hidden = true');
  const { steps } = await h.runtime.batch({ page: id, steps: [{ kind: 'select', selector: '#size', value: 'Medium' }] as never });
  assert.equal(steps[0].dispatched, 'part');
  const none = await failed(h.runtime.act({ page: id, kind: 'click', text: 'Nowhere' } as never));
  assert.equal(none.data?.dispatched, undefined, 'nothing was sent, and nothing is said of it');
});
