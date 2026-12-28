import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import test, { after, before } from 'node:test';
import { runAs, type Actor } from '../src/audit/Actor.js';
import type { ExpectReport } from '../src/browser/Expect.js';
import { perceptionHarness, refOf, type PerceptionHarness } from './fixtures/perception.js';

const LONG = 'The quarterly figures are in and every region has reported its results for the period under review.';
/** A dropdown in a shadow root whose list scrolls and lays out options slotted from outside; one with its list in another root; a native select. */
const CHOICES = `<title>Choices</title><body>
<x-size><div role="option" slot="o">Small</div><div role="option" slot="o" style="margin-top:300px">Large</div></x-size>
<x-city></x-city><x-layer></x-layer><x-plan><i>light child</i></x-plan>
<script>
window.picked = {}; window.foreign = [];
const shadow = (name, html) => { const root = document.querySelector(name).attachShadow({ mode: 'open' }); root.innerHTML = html;
  new MutationObserver(list => { for (const m of list) if (!['aria-expanded', 'hidden'].includes(m.attributeName)) foreign.push(m.attributeName); }).observe(root, { subtree: true, attributes: true }); return root; };
const wire = (button, list, name) => {
  button.onclick = () => { list.hidden = !list.hidden; button.setAttribute('aria-expanded', String(!list.hidden)); };
  list.onclick = e => { const o = e.composedPath().find(n => n.getAttribute && n.getAttribute('role') === 'option'); if (!o) return; picked[name] = o.textContent; list.hidden = true; button.setAttribute('aria-expanded', 'false'); };
};
const size = shadow('x-size', '<button id="size" aria-haspopup="listbox" aria-expanded="false">Size</button><div role="listbox" hidden style="height:60px;overflow:auto"><slot name="o"></slot></div>');
wire(size.querySelector('button'), size.querySelector('[role=listbox]'), 'size');
const city = shadow('x-city', '<p><label for="city">City</label><input id="city" role="combobox" aria-expanded="false"></p>');
const layer = shadow('x-layer', '<ul role="listbox" hidden><li role="option">Lyon</li><li role="option">Porto</li></ul>');
wire(city.querySelector('input'), layer.querySelector('ul'), 'city');
const plan = shadow('x-plan', '<p><label for="plan">Plan</label><select id="plan"><option>Free</option><option>Team</option></select></p>');
plan.querySelector('select').onchange = e => { picked.plan = e.target.selectedOptions[0].text; };
</script></body>`;
const CARD = `<title>Card</title><body><x-card></x-card><script>
const root = document.querySelector('x-card').attachShadow({ mode: 'open' });
root.innerHTML = '<button id="save">Save</button><button id="more">More</button><p id="count">0 items</p>';
root.getElementById('save').onclick = () => { const p = document.createElement('p'); p.id = 'done'; p.textContent = 'Saved to your account'; setTimeout(() => root.append(p), 150); };
root.getElementById('more').onclick = () => { const p = root.getElementById('count'); p.textContent = parseInt(p.textContent) + 1 + ' items'; };
</script></body>`;
const EDITOR = `<title>Editor</title><body><div id="ed" contenteditable role="textbox" aria-label="Post" style="height:60px"></div><x-tags></x-tags><script>
document.querySelector('x-tags').attachShadow({ mode: 'open' }).innerHTML = '<div role="listbox"><div role="option">#travel</div></div>';
window.enters = []; document.addEventListener('keydown', e => { if (e.key === 'Enter') enters.push(e.shiftKey); });
</script></body>`;

let h: PerceptionHarness, slow: Server;
before(async () => {
  // Its image never arrives, so a page that shows it stays "interactive" and only its text can make it readable.
  slow = createServer((req, res) => {
    if (req.url === '/image') return;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><title>Report</title><body><x-report></x-report><img src="/image"><script>
      document.querySelector('x-report').attachShadow({ mode: 'open' }).innerHTML = ${JSON.stringify(`<p>${LONG}</p>`)};</script></body>`);
  });
  await new Promise<void>(done => slow.listen(0, '127.0.0.1', done));
  h = await perceptionHarness({ '/choices': CHOICES, '/card': CARD, '/editor': EDITOR });
});
after(async () => { await h.close(); slow.closeAllConnections(); slow.close(); });

const WAYS = ['ref', 'selector', 'find'] as const;
for (const [name, label, value, role] of [['size', 'Size', 'Large', 'button'], ['city', 'City', 'Porto', 'combobox'], ['plan', 'Plan', 'Team', 'combobox']] as const) for (const way of WAYS) {
  test(`#164: select "${value}" in the ${name} control of a shadow root by ${way}`, async () => {
    const { id, page } = await h.open('/choices');
    const target = way === 'ref' ? { ref: refOf((await h.runtime.snapshot(id)).text, new RegExp(`"${label}"`)) } : way === 'selector' ? { selector: `#${name}` } : { find: { role, name: label } };
    await page.evaluate('foreign.length = 0');
    await h.runtime.act({ page: id, kind: 'select', value, ...target });
    assert.deepEqual(await page.evaluate('picked'), { [name]: value });
    if (way !== 'ref') assert.deepEqual(await page.evaluate('foreign'), [], 'nothing is written into the page');
    await h.runtime.tabs('close', id);
  });
}

test('#164: expect sees text and elements in an open shadow root', async () => {
  const { id } = await h.open('/card');
  const report = async (expect: Record<string, unknown>, kind: 'click' | 'hover' = 'hover') => ((await h.runtime.act({ page: id, kind, selector: '#save', expect })) as { expect: ExpectReport }).expect;
  assert.equal((await report({ selector: '#done', timeoutMs: 200 })).passed, false, 'not there yet');
  assert.deepEqual((await report({ text: 'saved to your account', selector: '#done' }, 'click')).checks, [{ kind: 'text', passed: true }, { kind: 'selector', passed: true }]);
  assert.equal((await report({ noText: 'Saved to your account', timeoutMs: 200 })).passed, false, 'text in the shadow root is still there');
});

test('#164: readyWhen readable counts text in an open shadow root', async () => {
  const { id } = await h.open('/card');
  const url = `http://127.0.0.1:${(slow.address() as { port: number }).port}/`;
  const result = await h.runtime.navigateAction(id, 'url', url, { readyWhen: { readable: true, timeoutMs: 2500 } }) as { matchedReadyWhen?: boolean; readyState?: string };
  assert.deepEqual([result.matchedReadyWhen, result.readyState], [true, 'interactive']);
});

test('#164: a key goes to the element a query names in a shadow root, not to its host', async () => {
  const { id, page } = await h.open('/card');
  await h.runtime.act({ page: id, kind: 'press', key: 'Enter', selector: '#more' });
  assert.equal(await page.evaluate(`document.querySelector('x-card').shadowRoot.getElementById('count').textContent`), '1 items');
});

test('#164: a line break does not pick from suggestions shown in a shadow root', async () => {
  const { id, page } = await h.open('/editor');
  await h.runtime.act({ page: id, kind: 'type', selector: '#ed', value: 'one\ntwo', speed: 'fast' });
  assert.deepEqual(await page.evaluate('enters'), [true]);
});

test('#164: the loop guard sees text change in a shadow root', async () => {
  const { id, page } = await h.open('/card');
  await runAs({ agent: 'reader', source: 'declared', transport: 'mcp-http', session: 'reader' } as Actor, async () => {
    for (let i = 0; i < 6; i++) await h.runtime.act({ page: id, kind: 'click', selector: '#more' });
  });
  assert.equal(await page.evaluate(`document.querySelector('x-card').shadowRoot.getElementById('count').textContent`), '6 items');
});
