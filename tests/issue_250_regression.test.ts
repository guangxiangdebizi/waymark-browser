import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { perceptionHarness, type PerceptionHarness } from './fixtures/perception.js';

// One code in several boxes, as sites build it. `done` tells the server once all boxes are full, as they do.
const STYLE = `<style>.c{width:40px;height:40px;font-size:20px;text-align:center;box-sizing:border-box} .w{display:inline-block;margin:2px}</style>`;
const DONE = `const post = v => fetch('/sent' + location.pathname, { method: 'POST', body: v }); const boxes = [...document.querySelectorAll('.c')]; const said = () => boxes.map(b => b.value).join('');`;
const six = (attrs = 'maxlength="1"') => Array.from({ length: 6 }, () => `<span class="w"><input class="c" inputmode="numeric" ${attrs}></span>`).join('');
const PAGES: Record<string, string> = {
  '/plain': `${STYLE}<body><p>输入验证码</p><div>${six()}</div><script>${DONE} boxes.forEach((b, i) => { b.oninput = () => { if (b.value && boxes[i + 1]) boxes[i + 1].focus(); if (said().length === 6) post(said()); }; });</script></body>`,
  // As a framework does it: the state first, the focus after the next drawing.
  '/late': `${STYLE}<body><form action="javascript:void 0">${six()}</form><script>${DONE} boxes.forEach((b, i) => { b.oninput = () => { setTimeout(() => boxes[i + 1]?.focus(), 80); if (said().length === 6) post(said()); }; });</script></body>`,
  // No limit in the markup; the page keeps one character and selects what is in the next box.
  '/unmarked': `${STYLE}<body><div>${six('')}</div><script>${DONE} boxes.forEach((b, i) => { b.oninput = () => { b.value = b.value.slice(-1); const n = boxes[i + 1]; if (b.value && n) { n.focus(); n.select(); } if (said().length === 6) post(said()); }; });</script></body>`,
  // The page answers the key itself: it moves on before it writes the character.
  '/keydown': `${STYLE}<body><div>${six()}</div><script>${DONE} boxes.forEach((b, i) => { b.onkeydown = e => { if (!/^\\d$/.test(e.key)) return; e.preventDefault(); boxes[i + 1]?.focus(); b.value = e.key; if (said().length === 6) post(said()); }; });</script></body>`,
  // The first box takes a pasted code whole.
  '/whole': `${STYLE}<body><div>${six().replace('maxlength="1"', 'maxlength="6" autocomplete="one-time-code"')}</div><script>${DONE} boxes.forEach((b, i) => { b.oninput = () => { if (b.value && boxes[i + 1]) boxes[i + 1].focus(); if (said().length === 6) post(said()); }; });</script></body>`,
  // Each box is a component with a shadow root of its own.
  '/shadow': `<body><div id="row"></div><script>const post = v => fetch('/sent' + location.pathname, { method: 'POST', body: v }), boxes = [];
    for (let i = 0; i < 6; i++) { const host = document.createElement('x-digit'); document.getElementById('row').append(host); host.attachShadow({ mode: 'open' }).innerHTML = '<input maxlength="1" style="width:40px;height:40px;box-sizing:border-box">'; const b = host.shadowRoot.firstChild; boxes.push(b);
      b.oninput = () => { if (b.value && boxes[i + 1]) boxes[i + 1].focus(); const v = boxes.map(x => x.value).join(''); if (v.length === 6) post(v); }; }</script></body>`,
  '/parts': `<body><div>${Array.from({ length: 3 }, () => '<input class="c" maxlength="4" style="width:90px">').join('-')}</div><script>${DONE} boxes.forEach((b, i) => { b.oninput = () => { if (b.value.length === 4 && boxes[i + 1]) boxes[i + 1].focus(); if (said().length === 12) post(said()); }; });</script></body>`,
  '/still': `${STYLE}<body><div>${six()}</div></body>`,
  // The page itself takes the focus somewhere else while one types.
  '/thief': `${STYLE}<body><input id="name" maxlength="3"><input id="search" type="search"><form>${six()}</form><form id="other"><input class="c o" maxlength="1"></form><script>
    document.getElementById('name').oninput = () => document.getElementById('search').focus();
    const own = [...document.querySelectorAll('.c')]; own.forEach(b => { b.oninput = () => { if (b.value) document.querySelector('.o').focus(); }; });</script></body>`,
  '/person': `${STYLE}<body><input id="search" style="display:block;height:40px">${six()}<script>${DONE} boxes.forEach((b, i) => { b.oninput = () => { if (b.value && boxes[i + 1]) boxes[i + 1].focus(); if (i === 1) window.two = true; if (said().length === 6) post(said()); }; });</script></body>`
};

let h: PerceptionHarness;
before(async () => {
  h = await perceptionHarness(PAGES, config => {
    config.profiles = { phone: { cookies: { anonymous: true }, device: { form: 'phone', model: 'Pixel 7', orientation: 'portrait' } } } as never;
    config.browser.profilesRoot = join(config.browser.userDataDir, '..', 'profiles');
  });
});
after(async () => { await h.close(); });

const results: unknown[] = [];
async function act(input: Record<string, unknown>) { const result = await h.runtime.act(input as never) as any; results.push(result); return result; }
const open = async (path: string, profile?: string) => {
  const { id } = await h.runtime.tabs('new', undefined, h.base + path, profile ? { profile } : undefined) as { id: number };
  return { id, page: await h.runtime.getPage(id) };
};
const sent = (path: string) => h.posts.filter(post => post.url === `/sent${path}`).map(post => post.body);
const held = (page: Awaited<ReturnType<typeof open>>['page']) => page.evaluate(`[...document.querySelectorAll('.c')].map(b => b.value)`) as Promise<string[]>;
let next = 100_000;
const freshCode = () => String(next += 31_337);
const codes: string[] = [];

for (const profile of [undefined, 'phone']) for (const path of ['/plain', '/late', '/unmarked', '/whole', '/shadow', ...profile ? [] : ['/keydown']]) {
  test(`#250: six boxes take one code, ${profile ? 'by touch' : 'by keys'} (${path})`, async () => {
    const { id, page } = await open(path, profile), before = sent(path).length;
    const { refs } = await h.runtime.snapshot(id), first = Object.values(refs)[0].ref;
    const ways: Array<Record<string, unknown>> = path === '/plain' || path === '/shadow'
      ? [{ kind: 'type', ref: first }, { kind: 'fill', selector: 'input', nth: 0 }, { kind: 'type' }] : [{ kind: 'fill', ref: first }];
    for (const [n, way] of ways.entries()) {
      const code = freshCode();
      codes.push(code);
      if (n) await page.reload();
      if (n) await h.runtime.snapshot(id);
      if (way.kind === 'type' && !way.ref) await act({ page: id, kind: 'click', selector: 'input', nth: 0 });
      const { ref, ...rest } = way, target = ref ? { ref: Object.values((await h.runtime.snapshot(id)).refs)[0].ref } : {};
      const result = await act({ page: id, ...rest, ...(rest.kind === 'fill' && ref ? { fields: [{ ...target, value: code }] } : { ...target, value: code }) });
      assert.deepEqual([result.outcome, result.evidence], ['verified', { checked: 1, verified: 1 }], JSON.stringify(way));
      await page.waitForTimeout(100);
      assert.equal(sent(path).length, before + n + 1, 'the server is told once');
      assert.ok(sent(path).at(-1) === code, 'and it is the code');
    }
    await h.runtime.tabs('close', id);
  });
}

test('#250: a serial number in three parts goes on when a part is full, and a short one stays in the first', async () => {
  const { id, page } = await open('/parts');
  assert.equal((await act({ page: id, kind: 'type', selector: 'input', nth: 0, value: 'ABCD-1234'.slice(0, 3) })).outcome, 'verified');
  assert.deepEqual(await held(page), ['ABC', '', '']);
  assert.equal((await act({ page: id, kind: 'fill', selector: 'input', nth: 0, value: 'ABCD1234WXYZ' })).outcome, 'verified');
  assert.deepEqual([await held(page), sent('/parts')], [['ABCD', '1234', 'WXYZ'], ['ABCD1234WXYZ']]);
});

test('#250: boxes that do not lead on fail as before, and say so without the code', async () => {
  const { id, page } = await open('/still'), code = freshCode();
  codes.push(code);
  const result = await act({ page: id, kind: 'type', selector: 'input', nth: 0, value: code });
  assert.equal(result.outcome, 'failed');
  assert.deepEqual(result.evidence.problems, [{ field: 0, check: 'text', reason: 'different', expected: '6 characters', actual: '1 characters' }]);
  assert.ok((await held(page)).slice(1).every(value => !value));
});

for (const profile of [undefined, 'phone']) test(`#250: a search box or another form that takes the focus gets nothing, ${profile ? 'by touch' : 'by keys'}`, async () => {
  const { id, page } = await open('/thief', profile), code = freshCode();
  codes.push(code);
  await act({ page: id, kind: 'type', selector: '#name', value: 'Lina' });
  await act({ page: id, kind: 'type', selector: '.c', nth: 0, value: code });
  assert.deepEqual(await page.evaluate(`['#name', '#search', '.o'].map(s => document.querySelector(s).value)`), ['Lin', '', '']);
  assert.deepEqual((await held(page)).map(value => value.length), [1, 0, 0, 0, 0, 0, 0]);
});

test('#250: a click of a person in the middle is not followed', async () => {
  const { id, page } = await open('/person'), code = freshCode();
  codes.push(code);
  const typing = act({ page: id, kind: 'type', selector: '.c', nth: 0, value: code, speed: 'slow' });
  await page.waitForFunction('window.two');
  const at = (selector: string) => page.evaluate(`(() => { const r = document.querySelectorAll('input')[${selector}].getBoundingClientRect(); return [r.left + 9, r.top + 9]; })()`) as Promise<[number, number]>;
  await page.mouse.click(...await at('0'));
  await page.mouse.click(...await at('6'));
  await typing;
  assert.equal(await page.evaluate(`document.getElementById('search').value`), '');
  const boxes = await held(page);
  assert.ok(!boxes[5] || boxes.join('') === code, 'the last box, which was clicked, got nothing out of turn');
});

test('#250: no code is in a reply, a snapshot or the ledger', async () => {
  const { id, page } = await open('/still');
  await page.evaluate(`document.querySelectorAll('.c').forEach((b, i) => { b.value = '739165'[i]; })`);
  const { text } = await h.runtime.snapshot(id);
  assert.equal(text.match(/filled \(value hidden\)/g)?.length, 6, text);
  const told = JSON.stringify(results), folder = join(h.dir, 'audit');
  const files = readdirSync(folder, { recursive: true, withFileTypes: true }).filter(item => item.isFile()).map(item => readFileSync(join(item.parentPath, item.name), 'utf8'));
  assert.ok(codes.length > 15 && results.length > 15 && files.length);
  // Six digits also turn up inside a time or an id, so they count only where no other digit stands beside them.
  for (const code of codes) for (const text of [told, ...files]) assert.doesNotMatch(text, new RegExp(`(?<![\\da-f.])${code}(?![\\da-f])`, 'i'), 'a whole code');
  assert.ok(!/value=\\?"\d\\?"/.test(told + files.join('\n')), 'one digit of it');
});
