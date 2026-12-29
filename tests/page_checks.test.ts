import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { grepMatcher } from '../src/browser/BrowserRuntime.js';
import { bindInputs } from '../src/browser/scripts/replay.js';
import { perceptionHarness, refOf, type PerceptionHarness } from './fixtures/perception.js';

// What `expect`, `wait` and `grep` answer has to agree with what `read` and `snapshot` show at that moment.
const PAGES = {
  '/start': `<title>Start</title><body><a href="/orders/new">New order</a> <a href="/shop/eu">Shop</a><p>Paths: /usr/local/bin and /orders/new</p>
    <button onclick="setTimeout(() => window.open('/orders/new'), 900)">Report in a new tab</button></body>`,
  '/orders/new': '<title>New order</title><body><h1>New order</h1></body>',
  '/shop/eu': '<title>Shop</title><body><h1>Shop</h1></body>',
  // The same thing twice, once for small screens or as a template: the first in the document is not on show.
  '/twins': `<title>Twins</title><body><span style="display:none">Results</span><span id="late"></span><p hidden>Loading data</p><p id="busy">Loading data</p>
    <div class="row" style="display:none">template</div><div id="rows"></div><script>
    setTimeout(() => { late.textContent = 'Results'; rows.innerHTML = '<div class="row">One</div>'; }, 200); setTimeout(() => busy.remove(), 900);</script></body>`,
  '/pay': `<title>Pay</title><body><button onclick="setTimeout(() => { this.nextElementSibling.textContent = 'Payment done'; }, 150)">Pay</button><p></p><p class="hint">Card ends in 12</p></body>`,
  '/checkout': '<title>Checkout</title><body><h1>Checkout</h1><iframe src="/pay" width="400" height="200"></iframe></body>',
  '/spaces': '<title>Spaces</title><body><h1>Order&nbsp;1234<br>saved</h1><input type="submit" value="Send it"></body>'
};
interface Acted { ok: boolean; outcome: string; opened?: Array<{ id: number; url: string }>; expect?: { passed: boolean; checks: Array<{ kind: string; passed: boolean; actual?: string }> } }
let h: PerceptionHarness;
before(async () => { h = await perceptionHarness(PAGES); });
after(async () => { await h.close(); });
const act = (page: number, input: Record<string, unknown>) => h.runtime.act({ page, ...input } as never) as unknown as Promise<Acted>;
const wait = async (page: number, kind: 'text' | 'noText' | 'selector' | 'url', value: string, timeout = 3000) => (await h.runtime.wait(page, { kind, value, timeout })).matched;

test('the path of an address is not taken for a pattern with flags', { timeout: 60_000 }, async () => {
  const { id } = await h.open('/start');
  const there = await act(id, { kind: 'click', text: 'New order', expect: { url: '/orders/new' } });
  assert.deepEqual([there.outcome, there.expect?.checks], ['verified', [{ kind: 'url', passed: true, actual: `${h.base}/orders/new` }]]);
  assert.equal(await wait(id, 'url', '/orders/new'), true);
  const { id: shop } = await h.open('/start');
  const elsewhere = await act(shop, { kind: 'click', text: 'Shop', expect: { url: '/shop/us', timeoutMs: 200 } });
  assert.equal(elsewhere.outcome, 'failed', '/shop/eu is not /shop/us');
  const { id: text } = await h.open('/start');
  assert.equal((await h.runtime.read(text, undefined, 'text', { grep: '/usr/local' })).matches, 1);
});

test('what stands between slashes is a pattern where that makes a difference', () => {
  for (const [pattern, text, found] of [['/orders/new', 'x/orders/new?a=1', true], ['/orders/new', 'x/orders/old', false], ['/docs/vi', '/docs/VI', true], ['/docs/vi', '/docs/en', false],
    ['/^https:\\/\\/a\\.example\\//', 'https://a.example/x', true], ['/total/i', 'TOTAL', true], ['/total/gi', 'Total', true], ['/a.b/s', 'a\nb', true], ['/order \\d+/', 'order 12', true]] as const) {
    assert.equal(grepMatcher(pattern)(text), found, `${pattern} in ${text}`);
  }
  // A value put into such an address stays as it is, and into a pattern it goes escaped.
  const bound = (url: string) => bindInputs({ name: 'x', steps: [{ kind: 'wait', ms: 0, expect: { url } }], inputs: [{ name: 'id', kind: 'text', required: true }] }, { id: 'a+b' }).steps[0].expect?.url;
  assert.equal(bound('/orders/{{id}}/edit'), '/orders/a+b/edit');
  assert.equal(bound('/orders/{{id}}/us'), '/orders/a+b/us');
  assert.equal(bound('/\\/orders\\/{{id}}$/'), '/\\/orders\\/(?:a%2Bb|a\\+b)$/');
});

test('a check that cannot be made is refused before anything is sent, or says why it failed', { timeout: 60_000 }, async () => {
  const { id, page } = await h.open('/start');
  const click = { kind: 'click', text: 'New order' };
  await assert.rejects(act(id, { ...click, expect: { url: '/(/' } }), /Invalid expect\.url pattern/);
  await assert.rejects(h.runtime.batch({ page: id, steps: [click, { kind: 'wait', ms: 1, expect: { title: '/[/' } }] as never }), /Invalid expect\.title pattern/);
  assert.equal(new URL(page.url()).pathname, '/start', 'nothing was clicked');
  const wrong = await act(id, { kind: 'hover', text: 'Shop', expect: { selector: 'div[', timeoutMs: 100 } });
  assert.deepEqual(wrong.expect?.checks, [{ kind: 'selector', passed: false, actual: '"div[" is not a CSS selector' }]);
  await assert.rejects(wait(id, 'selector', 'div['), /is not a CSS selector/);
});

test('one that is on show counts, wherever it stands, and a text is gone when none is left', { timeout: 60_000 }, async () => {
  const { id: a } = await h.open('/twins');
  assert.equal(await wait(a, 'text', 'Results'), true);
  assert.equal(await wait(a, 'selector', '.row'), true);
  const { id: b, page } = await h.open('/twins');
  assert.equal(await wait(b, 'noText', 'Loading data'), true);
  assert.equal(await page.evaluate('document.querySelectorAll("#busy").length'), 0, 'it had really gone');
  const { id: c } = await h.open('/twins');
  const seen = await act(c, { kind: 'hover', at: { x: 5, y: 5 }, expect: { selector: '.row', text: 'Results' } });
  assert.equal(seen.outcome, 'verified');
});

test('a frame on show is part of the page for a check too', { timeout: 60_000 }, async () => {
  const { id } = await h.open('/checkout');
  const pay = { kind: 'click', ref: refOf((await h.runtime.snapshot(id)).text, /"Pay"/) };
  assert.equal((await act(id, { ...pay, expect: { noText: 'Card ends in 12', timeoutMs: 300 } })).outcome, 'failed', 'the frame shows it');
  assert.equal((await act(id, { ...pay, expect: { text: 'Payment done', selector: '.hint' } })).outcome, 'verified');
  assert.equal(await wait(id, 'text', 'Payment done'), true);
  assert.equal(await wait(id, 'selector', '.hint'), true);
  assert.equal(await wait(id, 'noText', 'Payment done', 300), false);
});

test('white space is as the caller sees it, and the value of a button is text', { timeout: 60_000 }, async () => {
  const { id } = await h.open('/spaces');
  const seen = await act(id, { kind: 'hover', at: { x: 5, y: 5 }, expect: { text: 'Order 1234 saved', timeoutMs: 300 } });
  assert.equal(seen.outcome, 'verified');
  assert.equal(await wait(id, 'text', 'order 1234 saved', 500), true);
  assert.equal(await wait(id, 'text', 'Send it', 500), true);
});

test('a tab that opens while the check goes on is the one expected, and the reply names it', { timeout: 60_000 }, async () => {
  const { id } = await h.open('/start');
  const opened = await act(id, { kind: 'click', text: 'Report in a new tab', expect: { opened: true, timeoutMs: 8000 } });
  assert.deepEqual([opened.outcome, opened.opened?.map(tab => new URL(tab.url).pathname)], ['verified', ['/orders/new']]);
});
