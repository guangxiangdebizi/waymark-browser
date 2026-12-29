import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { captureScript, type Captured } from '../src/browser/perception/captureScript.js';
import { TARGET_POOL_SOURCE } from '../src/browser/perception/targetPool.js';
import { perceptionHarness, refLines, type PerceptionHarness } from './fixtures/perception.js';

// The name of a control is its text as it is laid out. "Room 1" above "2 beds" are no twelve beds.
const PAGE = `<title>-</title><body><a href="/r1"><div>Room 1</div><div>2 beds</div></a><h2>iPhone 1<span style="display:block">5 reviews</span></h2><button><span>Buy</span><span style="display:none">Sold out</span></button>
    <a href="/p"><img alt=""><div>€1</div><div>9 left</div></a><h3>Order 1234<br>saved</h3><button style="display:flex"><span>Cart</span><span>3</span></button><button>Re<b>serve</b></button><label><input type="checkbox"><div>Plan 1</div><div>0 days free</div></label></body>`;
const LONG = `<title>-</title><body><label for="last">Last one</label>${Array.from({ length: 400 }, (_, i) => `<p>Row ${i} <button>Buy ${i}</button><input type="checkbox" ${i === 399 ? 'id="last"' : ''}></p>`).join('')}</body>`;
let h: PerceptionHarness;
before(async () => { h = await perceptionHarness({ '/page': PAGE, '/long': LONG }); });
after(async () => { await h.close(); });

test('a name reads as it is laid out', { timeout: 60_000 }, async () => {
  const { id } = await h.open('/page'), { text } = await h.runtime.snapshot(id);
  assert.deepEqual(refLines(text).map(line => line.replace(/^\[ref=e\d+\] /, '')), ['a "Room 1 2 beds"', 'button "Buy"', 'a "€1 9 left"', 'button "Cart 3"', 'button "Reserve"', 'checkbox "Plan 1 0 days free" unchecked']);
  assert.match(text, /h2: iPhone 1 5 reviews[\s\S]*h3: Order 1234 saved/);
});

test('controls are named without each of them searching the document for its labels', { timeout: 60_000 }, async () => {
  const { page } = await h.open('/long');
  // The time of that search grows with the square of the page: 12,000 buttons took 7 seconds, and the snapshot failed.
  await page.evaluate(`window.searched = 0; for (const kind of [HTMLButtonElement, HTMLInputElement]) { const own = Object.getOwnPropertyDescriptor(kind.prototype, 'labels'); Object.defineProperty(kind.prototype, 'labels', { get() { searched++; return own.get.call(this); } }); }`);
  const seen = await page.evaluate(captureScript(0)) as Captured;
  assert.deepEqual([seen.items.length, seen.items.at(-1)?.name], [800, 'Last one']);
  assert.ok(await page.evaluate('searched') as number < 10, `${await page.evaluate('searched')} searches`);
  assert.equal(await page.evaluate(`(${TARGET_POOL_SOURCE})({ role: 'button', name: 'Buy 7', exact: true }).length`), 1);
  assert.ok(await page.evaluate('searched') as number < 10, 'nor does a query');
});
