import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { perceptionHarness, refOf, type PerceptionHarness } from './fixtures/perception.js';

// Found by benchmarks/control-suite (#108): a field in a frame was clicked at the frame's coordinates, taken for the
// page's. The click missed it, the text went nowhere, and the answer was "sent".
const INSIDE = '<body style="margin:0"><label for="n">Holder</label> <input id="n"><div contenteditable role="textbox" aria-label="Remark" style="min-height:40px;border:1px solid">old</div></body>';
let h: PerceptionHarness;
before(async () => {
  const framed = (src: string) => `<body style="margin:0"><h1>Order</h1><p>Text above the frame</p><iframe src="${src}" style="width:500px;height:200px;margin-left:120px"></iframe></body>`;
  h = await perceptionHarness({ '/inside': INSIDE, '/same': framed('/inside'), '/other': framed('OTHER_SITE/inside'), '/nested': framed('/same') });
});
after(async () => { await h.close(); });

for (const path of ['/same', '/other', '/nested']) {
  test(`#108: a text typed by ref arrives in a field of a frame (${path})`, { timeout: 60_000 }, async () => {
    const { id, page } = await h.open(path);
    // A frame of another site can still be loading when its page is open.
    await page.frameLocator('iframe').locator(path === '/nested' ? 'iframe' : '#n').waitFor();
    await page.frames().at(-1)!.locator('#n').waitFor();
    const { text } = await h.runtime.snapshot(id);
    const filled = await h.runtime.act({ page: id, kind: 'fill', fields: [{ ref: refOf(text, /"Holder"/), value: 'Ada Byron' }], speed: 'instant' }) as { outcome: string };
    const typed = await h.runtime.act({ page: id, kind: 'type', ref: refOf(text, /"Remark"/), value: ' and new', speed: 'instant' }) as { outcome: string };
    const frame = page.frames().at(-1)!;
    assert.deepEqual([await frame.locator('#n').inputValue(), (await frame.locator('[contenteditable]').innerText()).replace(/\u00a0/g, ' ')], ['Ada Byron', 'old and new']);
    assert.deepEqual([filled.outcome, typed.outcome], ['verified', 'verified']);
  });
}
