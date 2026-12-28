import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import type { Page } from 'playwright-core';
import { refWorldEval } from './fixtures/refWorldEval.js';
import { perceptionHarness, type PerceptionHarness } from './fixtures/perception.js';

const CLICKED = `<script>window.clicked = []; const on = root => { for (const el of root.querySelectorAll('.o')) el.addEventListener('click', () => clicked.push(el.localName + ' ' + el.textContent)); }; on(document);</script>`;
// The same six kinds of row three times over: 城市3 is also part of 城市30.
const ROWS = ['p', 'h2', 'dt', 'dd', 'x-row', 'strong', 'time'].map((tag, at) => [3, 30].map(n => `<${tag} class="o" style="display:block">第${at}城市${n}</${tag}>`).join('')).join('') + `<table><tr><td class="o">第7城市3</td><td class="o">第7城市30</td></tr></table>`;
const HERE = join(import.meta.dirname, 'fixtures');
const PAGES: Record<string, string> = {
  '/rows': `<body><main>${ROWS}</main>${CLICKED}</body>`,
  '/shadow': `<body><x-sheet></x-sheet><script>window.clicked = [];</script><script>const root = document.querySelector('x-sheet').attachShadow({ mode: 'open' }); root.innerHTML = ${JSON.stringify(ROWS)};
    for (const el of root.querySelectorAll('.o')) el.addEventListener('click', () => clicked.push(el.localName + ' ' + el.textContent));</script></body>`,
  '/framed': `<body style="margin:0"><p>外面</p><iframe src="/rows" style="width:600px;height:700px"></iframe></body>`,
  '/twice': `<body><style>.p { cursor: pointer }</style>
    <h1>订单</h1><a href="#orders">订单</a>
    <span>城市3</span><p class="p">城市3</p>
    <main>开头的话 <button>购买</button><p>别的</p></main>
    <a href="#who" aria-labelledby="who"></a><span id="who">我的主页</span>
    <button onclick="0"><svg width="20" height="20"><title>搜索商品</title></svg></button>
    <button><i class="icon-bell"></i></button>
    <div class="p card" id="card">海景房 <button>预订</button></div>
    <script>window.clicked = []; document.getElementById('card').addEventListener('click', () => {}); document.addEventListener('click', e => { if (e.target.textContent === '城市3') clicked.push(e.target.localName + ' 城市3'); });</script></body>`
};
for (const file of readdirSync(HERE).filter(name => name.endsWith('.html'))) PAGES[`/${file}`] = readFileSync(join(HERE, file), 'utf8');

let h: PerceptionHarness;
before(async () => { h = await perceptionHarness(PAGES); });
after(async () => { await h.close(); });
const act = (input: Record<string, unknown>) => h.runtime.act(input as never) as Promise<any>;
const code = (wanted: string) => (error: any) => { assert.equal(error.code, wanted, error.message); return true; };

for (const [path, frame] of [['/rows', undefined], ['/shadow', undefined], ['/framed', 1]] as const) {
  test(`#251: exact text finds the row whatever its tag, never the longer one (${path})`, async () => {
    const { id, page } = await h.open(path);
    const at = frame ? page.frames()[frame] : page.mainFrame();
    const want = ['p', 'h2', 'dt', 'dd', 'x-row', 'strong', 'time', 'td'].map((tag, n) => `${tag} 第${n}城市3`);
    for (const [n, row] of want.entries()) {
      const text = `第${n}城市3`;
      await act({ page: id, kind: 'click', ...(n % 2 ? { text, exact: true, frame } : { find: { text, exact: true, frame } }) });
      assert.equal((await at.evaluate('clicked') as string[]).at(-1), row);
    }
    // Without exact the longer name is another place where the text stands, and the whole text still comes first.
    await act({ page: id, kind: 'click', text: '第0城市3', frame });
    assert.deepEqual(await at.evaluate('clicked'), [...want, 'p 第0城市3']);
    await assert.rejects(act({ page: id, kind: 'click', text: '第0城市', exact: true, frame }), code('TARGET_NOT_FOUND'));
    await h.runtime.tabs('close', id);
  });
}

test('#251: a control comes before a heading that says the same; other equal texts stay ambiguous until a snapshot says which takes clicks', async () => {
  const { id, page } = await h.open('/twice');
  await act({ page: id, kind: 'click', text: '订单', exact: true, changes: false });
  assert.equal(await page.evaluate('location.hash'), '#orders');
  await assert.rejects(act({ page: id, kind: 'click', text: '城市3', exact: true }), (error: any) => {
    assert.equal(error.code, 'AMBIGUOUS_TARGET', error.message);
    assert.deepEqual(error.data.candidates.map((c: { tag: string }) => c.tag), ['SPAN', 'P']);
    return true;
  });
  // Text between a button and a paragraph has no place of its own: the middle of <main> would be one of them.
  await assert.rejects(act({ page: id, kind: 'click', text: '开头的话' }), code('TARGET_NOT_FOUND'));
  assert.match((await h.runtime.snapshot(id)).text, /clickable "城市3"/);
  await act({ page: id, kind: 'click', text: '城市3', exact: true });
  assert.deepEqual(await page.evaluate('clicked'), ['p 城市3']);
  await act({ page: id, kind: 'click', text: '城市3', exact: true, nth: 0 });
  assert.deepEqual(await page.evaluate('clicked'), ['p 城市3', 'span 城市3'], 'nth counts all places');
});

test('#251: everything a snapshot lists with a name of its own is found by that name, and the gate sees the same element', async () => {
  let checked = 0;
  for (const path of Object.keys(PAGES)) {
    const { id, page } = await h.open(path), { refs } = await h.runtime.snapshot(id);
    const named = Object.values(refs).filter(item => item.name && !item.name.startsWith('(link: '));
    for (const item of named) {
      if (named.filter(other => other.name === item.name).length > 1) continue;
      const frame = item.frame ? page.frames().filter(f => f !== page.mainFrame())[item.frame - 1] : page.mainFrame();
      const found = await poolFor(frame, item.ref, { text: item.name, exact: true });
      assert.deepEqual(found, [true], `${path}: ${item.role} ${JSON.stringify(item.name)}`);
      if (item.role === 'clickable') assert.deepEqual(await poolFor(frame, item.ref, { role: 'clickable', name: item.name, exact: true }), [true], `${path}: by role ${item.name}`);
      checked++;
    }
    await h.runtime.tabs('close', id);
  }
  assert.ok(checked > 80, `${checked} names were tried`);
});

test('#251: a name only a snapshot can give is acted on, and only while it still holds', async () => {
  const { id, page } = await h.open('/twice');
  await assert.rejects(act({ page: id, kind: 'hover', text: '(icon: bell)', exact: true }), code('TARGET_NOT_FOUND'));
  await h.runtime.snapshot(id);
  for (const text of ['(icon: bell)', '海景房', '搜索商品']) await act({ page: id, kind: 'hover', text, exact: true, changes: false });
  await page.evaluate(`document.querySelector('.icon-bell').className = 'icon-gift'`);
  await assert.rejects(act({ page: id, kind: 'hover', text: '(icon: bell)', exact: true }), code('TARGET_NOT_FOUND'));
});

/** For each match: whether it is the element of the ref, a part of it, or the field or link that its text names. */
const poolFor = (frame: ReturnType<Page['mainFrame']>, ref: string, query: object) => refWorldEval<boolean[]>(frame, ref, query);
