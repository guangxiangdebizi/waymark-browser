import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Actor } from '../src/audit/Actor.js';
import { createMcpServer } from '../src/mcp/server.js';
import { classifyScript, pressesInPage } from '../src/browser/perception/scriptClass.js';
import { ItemList, layoutChanges, parseExtract, type ExtractItem } from '../src/browser/perception/extractSpec.js';
import { toolNeed } from '../src/core/auth/toolPolicy.js';
import type { WaymarkError } from '../src/errors.js';
import { METRICS } from '../src/insights/Insights.js';
import { perceptionHarness, refOf, type PerceptionHarness } from './fixtures/perception.js';

/** The lists as data; the pages are made from it, so it is the ground truth. */
const PRODUCTS = [
  { title: 'Kettle', price: '€19.90', link: '/p/1', rating: '4.5' },
  { title: 'Toaster 2000', price: '€24.00', link: '/p/2', rating: null },
  { title: 'Kettle', price: null, link: '/p/3', rating: '3.9' },
  { title: 'Lamp', price: '€7.50', link: '/p/4', rating: '4.1' }
];
const product = ({ title, price, link, rating }: typeof PRODUCTS[number], tag = 'span') => `<li class="css-${title.length}x"><h3><a href="${link}">${title}</a></h3>${price ? `<${tag} class="price">${price}</${tag}>` : ''}<span class="price" style="display:none">€0.00</span>${rating ? `<i data-rating="${rating}">★</i>` : ''}</li>`;
const WATCH = `<script>window.changes = []; new MutationObserver(list => changes.push(...list.map(m => m.type + ' ' + (m.attributeName || '')))).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });</script>`;
/** Rows come when the list is scrolled near its end, a page at a time and a little later, as sites do it. */
const lazy = (total: number, box: string) => `<title>Lazy</title><body><h1>Feed</h1><div id="feed" style="${box}"></div><script>
  const feed = document.getElementById('feed'), holder = feed.style.height ? feed : document.scrollingElement;
  let at = 0, busy = false;
  const more = () => { for (const end = Math.min(${total}, at + 12); at < end; at++) feed.insertAdjacentHTML('beforeend', '<article style="height:90px"><h2>Post ' + at + '</h2><a href="/post/' + at + '">open</a></article>'); busy = false; };
  more();
  (feed.style.height ? feed : window).addEventListener('scroll', () => { if (!busy && at < ${total} && holder.scrollTop + holder.clientHeight > holder.scrollHeight - 200) { busy = true; setTimeout(more, 150); } });</script></body>`;

let h: PerceptionHarness;
before(async () => {
  h = await perceptionHarness({
    '/list': `<title>Products</title><body><nav><ul><li>Home</li></ul></nav><ul id="products">${PRODUCTS.map(item => product(item)).join('')}<li class="ad"><b>Advertisement</b></li></ul>${WATCH}</body>`,
    '/list-changed': `<title>Products</title><body><div class="grid">${PRODUCTS.map(({ title }) => `<section><h4>${title}</h4></section>`).join('')}</div></body>`,
    '/list-moved': `<title>Products</title><body><ul id="products">${PRODUCTS.map(({ title, link, price, rating }) => `<li><h3><a href="${link}">${title}</a></h3><span class="price">sold by ${title}</span><b>${price}</b>${rating ? `<i data-rating="${rating}">★</i>` : ''}</li>`).join('')}</ul></body>`,
    '/table': `<title>Table</title><body><table><caption>Sales</caption><thead><tr><th rowspan="2">Region</th><th rowspan="2">City</th><th colspan="2">Sales</th></tr><tr><th>2025</th><th>2026</th></tr></thead>
      <tbody><tr><td rowspan="2">North</td><td>Kiel</td><td>10</td><td>12</td></tr><tr><td>Bremen</td><td>20</td><td></td></tr><tr><td>South</td><td>Ulm</td><td>30</td><td>31</td></tr><tr><td colspan="2">Total</td><td>60</td><td>43</td></tr></tbody></table></body>`,
    '/table-swapped': `<title>Table</title><body><table><tr><th>City</th><th>2026</th><th>2025</th></tr><tr><td>Kiel</td><td>12</td><td>10</td></tr><tr><td>Ulm</td><td>31</td><td>30</td></tr><tr><td>Bonn</td><td>1</td><td>2</td></tr></table></body>`,
    '/table-plain': `<title>Table</title><body><table><tr><th>City</th><th>2025</th><th>2026</th></tr><tr><td>Kiel</td><td>10</td><td>12</td></tr><tr><td>Ulm</td><td>30</td><td>31</td></tr><tr><td>Bonn</td><td>2</td><td>1</td></tr></table></body>`,
    '/nested': `<title>Thread</title><body><div class="comment" id="a"><b>Ann</b><p>First</p><div class="comment" id="b"><b>Bob</b><p>Answer</p></div></div><div class="comment" id="c"><p>No name here</p><div class="comment" id="d"><b>Dan</b><p>Reply</p></div></div></body>`,
    '/shadow': `<title>Shadow</title><body><x-card></x-card><x-card></x-card><script>document.querySelectorAll('x-card').forEach((el, i) => { el.attachShadow({ mode: 'open' }).innerHTML = '<h3>Card ' + i + '</h3><button>Buy ' + i + '</button>'; });</script></body>`,
    '/framed': `<title>Outer</title><body><h1>Outer</h1><iframe src="OTHER_SITE/list" width="600" height="400"></iframe></body>`,
    '/form': `<title>Form</title><body><form><label>Name <input name="who" value="Ada"></label><label>Password <input type="password" name="pw" value="hunter2"></label></form></body>`,
    '/page': lazy(40, ''),
    '/box': lazy(30, 'height:300px;overflow:auto'),
    '/virtual': `<title>Virtual</title><body><div id="v" style="height:300px;overflow:auto"><div style="height:3000px;position:relative"></div></div><script>
      const v = document.getElementById('v'), inner = v.firstElementChild;
      const rows = Array.from({ length: 12 }, () => inner.appendChild(Object.assign(document.createElement('div'), { className: 'row', style: 'position:absolute;height:30px' })));
      const draw = () => { const from = Math.floor(v.scrollTop / 30); rows.forEach((row, i) => { const n = from + i; row.hidden = n >= 100; row.style.top = n * 30 + 'px'; row.textContent = 'Row ' + n; }); }; draw(); v.addEventListener('scroll', draw);</script></body>`,
    '/many': `<title>Many</title><body><ul>${Array.from({ length: 500 }, (_, n) => `<li><b>Entry ${n} of a long list</b></li>`).join('')}</ul></body>`,
    '/act': `<title>Act</title><body><ul>${[1, 2, 3].map(n => `<li>Item ${n} <button onclick="document.title = 'opened ${n}'">Open ${n}</button><span onclick="document.title = 'span ${n}'">more</span></li>`).join('')}</ul></body>`
  }, config => { config.browser.allowPageScripts = false; });
});
after(async () => { await h.close(); });

type Reply = { items: ExtractItem[]; count: number; layout: string; stopped?: string; scrolls?: number; missing?: Record<string, number>; skipped?: number; duplicates?: number; firstOfSeveral?: Record<string, number>; outcome: string };
const values = ({ items }: Reply) => items.map(item => item.values);
const refused = (work: Promise<unknown>) => work.then(() => assert.fail('it was not refused'), (error: WaymarkError) => error);
const FIELDS = { title: 'h3', price: '.price', link: 'h3 a@href', rating: 'i@data-rating' };

test('#186: a list equals its ground truth; what is missing is null with the reason, and nothing changes in the page', async () => {
  const { id, page } = await h.open('/list');
  await page.evaluate('window.changes.splice(0)');
  const reply = await h.runtime.extract(id, { each: '#products > li', fields: FIELDS }) as Reply;
  assert.deepEqual(values(reply), PRODUCTS.map(item => ({ ...item, link: h.base + item.link })));
  assert.deepEqual([reply.items[1].missing, reply.items[2].missing], [{ rating: 'nothing matches' }, { price: 'hidden' }]);
  assert.deepEqual([reply.count, reply.missing, reply.skipped, reply.outcome], [4, { rating: 1, price: 1 }, 1, 'content']);
  // Every value names the element it came from.
  const { text } = await h.runtime.snapshot(id);
  assert.equal(reply.items[1].from.link, refOf(text, /"Toaster 2000"/));
  assert.deepEqual(await page.evaluate('window.changes'), []);
  const event = h.runtime.audit.list(20, item => item.action === 'read' && (item.detail as Reply)?.items !== undefined)[0];
  assert.doesNotMatch(JSON.stringify(event), /Kettle|Toaster/, 'the ledger has numbers, not values');
});

test('#186: a table is read by its headers, over cells that span rows and columns', async () => {
  const { id } = await h.open('/table');
  const reply = await h.runtime.extract(id, { each: 'tr', fields: { region: { column: 'Region' }, city: { column: 'City' }, before: { column: '2025' }, now: { column: 'Sales 2026' } } }) as Reply;
  assert.deepEqual(values(reply), [
    { region: 'North', city: 'Kiel', before: '10', now: '12' }, { region: 'North', city: 'Bremen', before: '20', now: null },
    { region: 'South', city: 'Ulm', before: '30', now: '31' }, { region: null, city: null, before: '60', now: '43' }
  ]);
  assert.equal(reply.items[0].from.region, reply.items[1].from.region, 'the same cell');
  assert.deepEqual([reply.items[1].missing, reply.items[3].missing!.city], [{ now: 'no text' }, 'one cell spans several columns']);
  const error = await refused(h.runtime.extract(id, { each: 'tr', fields: { city: { column: 'City' }, year: { column: '2024' } } }));
  assert.equal(error.code, 'LAYOUT_CHANGED');
  assert.match(JSON.stringify(error.data.fields), /no column .*2024.* among .*Region/);
});

test('#186: what is in a nested item belongs to that one alone; shadow roots, frames, roles and several values', async () => {
  const thread = await h.open('/nested');
  assert.deepEqual(values(await h.runtime.extract(thread.id, { each: '.comment', fields: { who: 'b', text: 'p', all: '.' } }) as Reply), [
    { who: 'Ann', text: 'First', all: 'Ann First' }, { who: 'Bob', text: 'Answer', all: 'Bob Answer' }, { who: null, text: 'No name here', all: 'No name here' }, { who: 'Dan', text: 'Reply', all: 'Dan Reply' }
  ]);
  const shadow = await h.open('/shadow');
  assert.deepEqual(values(await h.runtime.extract(shadow.id, { each: 'x-card', fields: { title: { role: 'heading' }, buy: { role: 'button', name: 'buy' } } }) as Reply), [{ title: 'Card 0', buy: 'Buy 0' }, { title: 'Card 1', buy: 'Buy 1' }]);
  const framed = await h.open('/framed');
  await framed.page.frames()[1].waitForLoadState();
  const inside = await h.runtime.extract(framed.id, { each: '#products > li', fields: FIELDS }) as Reply;
  assert.deepEqual([inside.count, inside.items[0].frame, inside.items[3].values.title], [4, 1, 'Lamp']);
  const list = await h.open('/list');
  const whole = await h.runtime.extract(list.id, { fields: { titles: { selector: 'h3', all: true }, first: 'h3' } }) as Reply;
  assert.deepEqual([values(whole), whole.firstOfSeveral], [[{ titles: PRODUCTS.map(({ title }) => title), first: 'Kettle' }], { first: 1 }]);
});

test('#186: a secret in a field is not read', async () => {
  const { id } = await h.open('/form');
  const { items: [item] } = await h.runtime.extract(id, { fields: { name: 'input[name=who]', password: { selector: 'input[name=pw]', optional: true }, given: { selector: 'input[name=pw]', attr: 'value', optional: true } } }) as Reply;
  assert.deepEqual([item.values, item.missing!.password, item.missing!.given], [{ name: 'Ada', password: null, given: null }, 'its value is never shown', 'its value is never shown']);
});

test('#186: a list that loads while it scrolls comes whole, in the page and in a box, and says why it ended', async () => {
  const post = (n: number) => ({ title: `Post ${n}`, link: `${h.base}/post/${n}` }), fields = { title: 'h2', link: 'a@href' };
  const { id, page } = await h.open('/page');
  const still = await h.runtime.extract(id, { each: 'article', fields }) as Reply;
  assert.deepEqual([still.count, still.stopped, still.scrolls], [12, undefined, undefined]);
  const all = await h.runtime.extract(id, { each: 'article', fields, key: 'link', scrolls: 30 }) as Reply;
  assert.deepEqual([values(all), all.stopped], [Array.from({ length: 40 }, (_, n) => post(n)), 'end']);
  assert.ok(await page.evaluate('scrollY') as number > 0);

  const box = await h.open('/box');
  const some = await h.runtime.extract(box.id, { each: 'article', fields, scrolls: 30, maxItems: 20 }) as Reply;
  assert.deepEqual([values(some), some.stopped], [Array.from({ length: 20 }, (_, n) => post(n)), 'maxItems']);
  const again = await h.open('/box');
  const one = await h.runtime.extract(again.id, { each: 'article', fields, scrolls: 1 }) as Reply;
  assert.deepEqual([one.stopped, one.scrolls], ['scrolls', 1]);
});

test('#186: a virtual list, whose rows are used again, gives every row once', async () => {
  const { id } = await h.open('/virtual');
  const reply = await h.runtime.extract(id, { each: '.row', fields: { text: '.' }, scrolls: 60 }) as Reply;
  assert.deepEqual([values(reply).map(({ text }) => text), reply.stopped], [Array.from({ length: 100 }, (_, n) => `Row ${n}`), 'end']);
});

test('#186: a page that changed gives LAYOUT_CHANGED, not empty or shifted data', async () => {
  const { id } = await h.open('/list'), { layout } = await h.runtime.extract(id, { each: '#products > li', fields: FIELDS }) as Reply;
  const ask = async (path: string, request: Parameters<typeof h.runtime.extract>[1]) => await refused(h.runtime.extract((await h.open(path)).id, request));
  assert.equal(((await h.runtime.extract(id, { each: '#products > li', fields: FIELDS, layout })) as Reply).count, 4, 'the same page still fits');

  const gone = await ask('/list-changed', { each: '#products > li', fields: FIELDS });
  assert.deepEqual([gone.code, gone.data.reason, gone.data.outcome], ['LAYOUT_CHANGED', 'no_items', 'content']);
  const field = await ask('/list-changed', { each: 'section', fields: { title: 'h4', price: '.price' } });
  assert.deepEqual([field.code, field.data.reason, field.data.fields], ['LAYOUT_CHANGED', 'no_field', { price: 'nothing matches' }]);
  // The selectors still match, but what they find is something else.
  const moved = await ask('/list-moved', { each: '#products > li', fields: FIELDS, layout });
  assert.deepEqual([moved.code, moved.data.reason, moved.data.fields], ['LAYOUT_CHANGED', 'other_place', ['price']]);

  const byPlace = { each: 'tr', fields: { city: 'td:nth-child(1)', now: 'td:nth-child(3)' } };
  const table = await h.runtime.extract((await h.open('/table-plain')).id, byPlace) as Reply;
  assert.deepEqual(values(table)[0], { city: 'Kiel', now: '12' });
  const swapped = await ask('/table-swapped', { ...byPlace, layout: table.layout });
  assert.deepEqual([swapped.code, swapped.data.fields], ['LAYOUT_CHANGED', ['now']], 'the columns changed places');
  assert.equal((await refused(h.runtime.extract(id, { ...byPlace, layout }))).code, 'USAGE');
});

test('#186: read takes it over MCP, with page scripts off, and a long list comes in parts', async () => {
  const actor = { agent: 'a186', source: 'declared', transport: 'mcp-http', session: 'a186' } as Actor;
  const server = createMcpServer(h.runtime, {} as never, { toolProfile: { profile: 'core' }, actor: () => actor }), client = new Client({ name: 'test', version: '1' });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  const read = async (args: Record<string, unknown>) => {
    const { content: [{ text }], isError } = await client.callTool({ name: 'read', arguments: args }) as { content: Array<{ text: string }>; isError?: boolean };
    return { isError: Boolean(isError), ...JSON.parse(text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n[END_'))) };
  };
  try {
    const list = await read({ url: `${h.base}/list`, newTab: true, each: { selector: '#products > li' }, fields: { title: 'h3', price: { selector: '.price' } } });
    assert.deepEqual([list.isError, list.outcome, list.items.map((item: ExtractItem) => item.values.price)], [false, 'content', PRODUCTS.map(({ price }) => price)]);
    const wrong = await read({ page: list.page, each: '.none', fields: { title: 'h3' } });
    assert.deepEqual([wrong.isError, wrong.code, wrong.reason, wrong.outcome], [true, 'LAYOUT_CHANGED', 'no_items', 'content']);
    assert.equal((await read({ page: list.page, each: 'li' })).code, 'USAGE', 'each without fields is no request for text');
    assert.equal((await read({ page: list.page, each: 'li[', fields: { title: 'h3' } })).code, 'USAGE');
    const long = await read({ url: `${h.base}/many`, newTab: true, each: 'li', fields: { text: 'b' } }), items = [...long.items];
    assert.deepEqual([long.count, long.leftOut[0].total], [500, 500]);
    for (let rest = long.leftOut[0].rest; rest;) { const part = await read({ rest }); items.push(...part.items); rest = part.leftOut?.[0].rest; }
    assert.deepEqual([items.length, items[499].values.text], [500, 'Entry 499 of a long list']);
  } finally { await client.close(); }
});

test('#186: the refs of a reply can be acted on, also what is no control', async () => {
  const { id, page } = await h.open('/act');
  const { items } = await h.runtime.extract(id, { each: 'li', fields: { button: 'button', more: 'span' } }) as Reply;
  await h.runtime.act({ page: id, kind: 'click', ref: items[1].from.button as string });
  assert.equal(await page.title(), 'opened 2');
  const again = await h.runtime.extract(id, { each: 'li', fields: { button: 'button', more: 'span' } }) as Reply;
  await h.runtime.act({ page: id, kind: 'click', ref: again.items[2].from.more as string });
  assert.equal(await page.title(), 'span 3');
});

test('#186: what is asked is checked, and scrolling needs the right to act', () => {
  assert.deepEqual(parseExtract({ each: 'li', fields: { a: 'h3', b: 'a[href="x@y"]', c: 'a@href', d: '@data-id', e: '.' } }).fields, { a: { selector: 'h3' }, b: { selector: 'a[href="x@y"]' }, c: { selector: 'a', attr: 'href' }, d: { attr: 'data-id' }, e: {} });
  for (const wrong of [{ fields: {} }, { fields: { a: '' } }, { fields: { a: { selektor: 'h3' } } }, { each: {}, fields: { a: 'b' } }, { fields: { a: 'b' }, key: 'c' }, { fields: { a: 'b' }, scrolls: 3 }, { each: 'li', fields: { a: 'b' }, maxItems: 0 }]) {
    assert.throws(() => parseExtract(wrong as never), { code: 'USAGE' }, JSON.stringify(wrong));
  }
  assert.deepEqual([toolNeed('read', undefined, { fields: {} }), toolNeed('read', undefined, { fields: {}, scrolls: 2 })], [{ scope: 'read' }, { scope: 'act' }]);
  const spec = parseExtract({ each: 'li', fields: { a: 'b', c: 'd' } });
  assert.deepEqual(layoutChanges(spec, 'x.n1234.t1234', 'x.*1234.t9999'), ['c']);
});

test('#186: items are told apart by element, then by value; a late value joins its item', () => {
  const item = (ref: string, a: string, b: string | null): ExtractItem => ({ ref, values: { a, b }, from: {}, ...(b === null ? { missing: { b: 'no text' } } : {}) });
  const list = new ItemList(undefined, 100);
  assert.equal(list.add([item('e1', 'x', '1'), item('e2', 'x', '1'), item('e3', 'y', null)]), 3, 'two that are there at once are two');
  assert.equal(list.add([item('e1', 'x', '1'), item('e3', 'y', '2'), item('e9', 'x', '1')]), 0);
  assert.deepEqual([list.items[2].values, list.items[2].missing, list.duplicates], [{ a: 'y', b: '2' }, undefined, 1]);
  assert.equal(list.add([item('e1', 'z', '9')]), 1, 'the element shows another item now');
  const keyed = new ItemList('a', 100);
  assert.equal(keyed.add([item('e1', 'x', '1'), item('e2', 'x', '2')]), 1);
});

test('#509: a script that presses stands for a press, one that reads does not', () => {
  for (const script of [`document.querySelector('#more').click()`, `form.requestSubmit()`, `window.open('/print')`, `open('/print')`, `(() => { const i = document.querySelector('input'); i.showPicker(); })()`, `showOpenFilePicker()`,
    `document.documentElement.requestFullscreen()`, `video.play()`, `navigator.clipboard.writeText('x')`, `b.dispatchEvent(new MouseEvent('click'))`]) assert.equal(pressesInPage(script), true, script);
  for (const script of ['document.title', `[...document.links].map(a => a.href)`, `// el.click()\n1`, `document.querySelector('a.click(x)').textContent`, `const r = new XMLHttpRequest(); r.open('GET', '/x')`, `indexedDB.open('x')`, `reopen()`, `document.querySelector('dialog').open`,
    `fetch('/api').then(r => r.json())`, `scrollTo(0, 9)`, `location.href = '/x'`]) assert.equal(pressesInPage(script), false, script);
});

test('#186: a script is noted in the ledger by what it does, not by its text', async () => {
  const cases: Array<[string, string]> = [
    ['document.title', 'reads'],
    [`(() => [...document.querySelectorAll('a.click(x)')].map(a => ({ href: a.href, text: a.innerText })))()`, 'reads'],
    [`[...document.links].filter(a => /fetch\\("/.test(a.href)).map(a => a.textContent === 'x')`, 'reads'],
    ['// el.click()\n1 /* fetch() */ + 2', 'reads'], ['window.__STATE__.items', 'reads'], [`location.href === 'x' ? 1 : 2`, 'reads'],
    [`const o = {}; o.title = document.title; o`, 'reads'],
    [`document.querySelector('#x').click()`, 'acts'], ['`${document.querySelector("a").click()}`', 'acts'],
    ['window.scrollTo(0, document.body.scrollHeight)', 'scrolls'], [`fetch('/api').then(r => r.json())`, 'fetches'], [`localStorage.getItem('a')`, 'storage'],
    [`el.innerHTML = 'x'`, 'changes'], [`location.href = '/x'`, 'changes'], [`a['cl' + 'ick']()`, 'unsure'], [`document.querySelector('input').value = 'x'`, 'unsure'],
    [`scrollBy(0, 9); document.querySelector('#more').click()`, 'acts+scrolls']
  ];
  for (const [script, expected] of cases) assert.equal(classifyScript(script).join('+'), expected, script);
  const started = Date.now();
  classifyScript('a = "' + '/'.repeat(100_000));
  assert.ok(Date.now() - started < 1000);
  const { id } = await h.open('/act');
  const config = h.runtime.getConfig();
  config.browser.allowPageScripts = true;
  try { await h.runtime.evaluate(id, `document.querySelector('li').innerText + ' very private'`); } finally { config.browser.allowPageScripts = false; }
  const event = h.runtime.audit.list(5, item => item.action === 'evaluate')[0];
  assert.deepEqual((event.detail as { scriptClass: string[] }).scriptClass, ['reads']);
  assert.doesNotMatch(JSON.stringify(event), /very private|querySelector/);
  const done = (scriptClass?: string[]) => ({ events: [{ action: 'evaluate', detail: { scriptClass } }] });
  const metric = (id: string, events: object[]) => METRICS.find(item => item.id === id)!.compute({ events } as never);
  const events = [done(['reads']), done(['reads']), done(['acts']), done(['reads', 'unsure']), done()].flatMap(({ events: list }) => list);
  assert.deepEqual([metric('scriptsRun', events), metric('scriptsReadOnly', events)], [4, 50]);
});
