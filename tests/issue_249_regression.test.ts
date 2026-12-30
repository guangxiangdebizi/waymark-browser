import assert from 'node:assert/strict';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import type { Page } from 'playwright-core';
import { parseDeviceText, deviceSettings } from '../src/core/deviceOptions.js';
import { phoneLayout } from '../src/core/phoneLayout.js';
import { replay } from '../src/browser/input/ReplayExecutor.js';
import { perceptionHarness, refOf, type PerceptionHarness } from './fixtures/perception.js';

// What a page sees of a keyboard: its numbers, its events, and where a bar at the lower edge stands.
const page = (body: string, tag = '') => `<head><meta name="viewport" content="width=device-width,initial-scale=1${tag}"></head><style>body{margin:0;font:16px sans-serif}.u{position:absolute;top:0;width:1px;visibility:hidden}#bar{position:fixed;left:0;right:0;bottom:0;height:56px;background:#eee}</style><body>${body}
  <i class="u" id="vh" style="height:100vh"></i><i class="u" id="env" style="height:env(keyboard-inset-height, 0px)"></i>
  <script>const V = visualViewport, seen = []; addEventListener('resize', () => seen.push('window')); V.addEventListener('resize', () => seen.push('visual')); navigator.virtualKeyboard?.addEventListener('geometrychange', () => seen.push('keyboard'));
    const tall = id => Math.round(document.getElementById(id).getBoundingClientRect().height), post = (type, data) => fetch('/' + type, { method: 'POST', body: JSON.stringify(data) });
    window.tell = () => ({ inner: innerHeight, visual: Math.round(V.height), layout: document.documentElement.clientHeight, vh: tall('vh'), bar: Math.round(document.getElementById('bar')?.getBoundingClientRect().bottom ?? 0), inset: tall('env'), box: Math.round(navigator.virtualKeyboard?.boundingRect.height ?? 0), seen: [...new Set(seen.splice(0))].sort().join(' ') });</script></body>`;
const FORM = `<input id="t" aria-label="Text" style="margin-top:200px"><div id="bar"></div>`;
const PAGES: Record<string, string> = {
  '/visual': page(FORM), '/visual-said': page(FORM, ',interactive-widget=resizes-visual'), '/content': page(FORM, ',interactive-widget=resizes-content'), '/overlay': page(FORM, ',interactive-widget=overlays-content'),
  // The send button is there only while the keyboard is: by the difference of the two heights, as many comment boxes tell.
  '/comment': page(`<button id="open">说点什么…</button><div id="s" hidden style="position:fixed;left:0;right:0;bottom:0;height:56vh;background:#fff"><textarea id="t" aria-label="友善评论"></textarea><button id="send" hidden>发送</button></div><script>
    open.onclick; document.getElementById('open').onclick = () => { s.hidden = false; setTimeout(() => t.focus(), 60); }; visualViewport.addEventListener('resize', () => { send.hidden = !(innerHeight - visualViewport.height > 120); });
    send.onclick = () => post('comment', { text: t.value });</script>`),
  '/order': page(`<main style="height:1400px"><input id="n" aria-label="收货人"><br><input id="a" aria-label="详细地址" style="margin-top:560px"></main><div id="bar"><button id="go" style="width:100%;height:56px">提交订单</button></div><script>
    let covered = 0; go.addEventListener('pointerdown', () => { const r = go.getBoundingClientRect(); if (r.top >= visualViewport.offsetTop + visualViewport.height) covered++; }); go.onclick = () => post('order', { n: n.value, a: a.value, covered });</script>`),
  '/fields': page(`<input id="auto" autofocus aria-label="Auto"><input id="none" inputmode="none" aria-label="Pad"><input id="fixed" readonly aria-label="Fixed"><input id="day" type="date" aria-label="Day"><div id="rich" contenteditable aria-label="Rich" style="height:40px"></div><button id="other">Other</button><iframe srcdoc="<input aria-label='Inside' style='margin:20px'>"></iframe><a href="/visual" id="next">Next</a>`)
};

let h: PerceptionHarness;
const phone = (more: object = {}, rest: object = {}) => ({ cookies: { anonymous: true }, ...rest, device: { form: 'phone', model: 'Pixel 7', ...more } });
before(async () => {
  h = await perceptionHarness(PAGES, config => {
    config.profiles = { phone: phone(), host: phone({}, { persona: 'off' }), mouse: phone({ input: 'mouse' }), wide: phone({ orientation: 'landscape', model: 'Pixel 5' }), none: phone({ keyboard: 0 }) } as never;
    config.browser.profilesRoot = join(config.browser.userDataDir, '..', 'profiles');
  });
});
after(async () => { await h.close(); });

async function open(path: string, profile?: string) {
  const { id } = await h.runtime.tabs('new', undefined, h.base + path, profile ? { profile } : undefined) as { id: number }, tab = await h.runtime.getPage(id);
  // Initial layout can queue viewport resize events after navigation. Sample the baseline
  // after the first paint so a later tell() observes only events caused by the action.
  await tab.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  return { id, tab, act: (input: Record<string, unknown>) => h.runtime.act({ page: id, ...input } as never) as Promise<any>, tell: () => tab.evaluate('tell()') as Promise<Record<string, unknown>> };
}
const sent = (type: string) => h.posts.filter(post => post.url === `/${type}`).map(post => JSON.parse(post.body));

// Chrome's own words: resizes-visual resizes only the visual viewport, resizes-content both, overlays-content none.
const WITH_KEYBOARD: Record<string, object> = {
  '/visual': { inner: 839, visual: 539, layout: 839, vh: 839, bar: 839, inset: 0, box: 0, seen: 'visual' },
  '/content': { inner: 539, visual: 539, layout: 539, vh: 539, bar: 539, inset: 0, box: 0, seen: 'visual window' },
  '/overlay': { inner: 839, visual: 839, layout: 839, vh: 839, bar: 839, inset: 300, box: 300, seen: 'keyboard' }
};
WITH_KEYBOARD['/visual-said'] = WITH_KEYBOARD['/visual'];
const CLOSED = { inner: 839, visual: 839, layout: 839, vh: 839, bar: 839, inset: 0, box: 0 };

for (const profile of ['phone', 'host']) for (const [path, wanted] of Object.entries(WITH_KEYBOARD)) {
  test(`#249: a keyboard takes room as the page asks for it (${path}, ${profile === 'host' ? 'persona off' : 'persona'})`, async () => {
    const { id, act, tell } = await open(path, profile);
    await tell();
    await act({ kind: 'click', selector: '#t' });
    assert.deepEqual(await tell(), wanted);
    await act({ kind: 'type', selector: '#t', value: 'hello 你好' });
    assert.deepEqual(await tell(), { ...wanted, seen: '' }, 'typing changes nothing more');
    await act({ kind: 'click', at: { x: 380, y: 100 } });
    assert.deepEqual({ ...await tell(), seen: undefined }, { ...CLOSED, seen: undefined });
    await h.runtime.tabs('close', id);
  });
}

test('#249: a comment box whose send button comes with the keyboard can be used', async () => {
  const { id, tab, act } = await open('/comment', 'phone');
  await act({ kind: 'click', selector: '#open' });
  await act({ kind: 'click', selector: '#t' });
  const { text } = await h.runtime.snapshot(id);
  assert.match(text, /button "发送"/);
  await act({ kind: 'type', ref: refOf(text, /友善评论/), value: '拍得真好，想学' });
  await act({ kind: 'click', ref: refOf(text, /"发送"/) });
  await tab.waitForTimeout(100);
  assert.deepEqual(sent('comment'), [{ text: '拍得真好，想学' }]);
});

test('#249: a page that moves the focus by itself after the tap opens the keyboard too', async () => {
  const { id, tab, act } = await open('/comment', 'phone');
  await act({ kind: 'click', selector: '#open', changes: false });
  await tab.waitForTimeout(120);
  assert.match((await h.runtime.snapshot(id)).text, /button "发送"/);
});

test('#249: a button under the keyboard is reached, and the order arrives once', async () => {
  const { act, tab } = await open('/order', 'phone');
  await act({ kind: 'type', selector: '#n', value: '李雷' });
  await act({ kind: 'type', selector: '#a', value: '中山路 8 号' });
  const field = await tab.evaluate(`(() => { const r = a.getBoundingClientRect(); return r.top >= visualViewport.offsetTop && r.bottom <= visualViewport.offsetTop + visualViewport.height; })()`);
  assert.equal(field, true, 'the field is above the keyboard');
  const reply = await act({ kind: 'click', text: '提交订单', exact: true });
  await tab.waitForTimeout(100);
  assert.deepEqual(sent('order'), [{ n: '李雷', a: '中山路 8 号', covered: 0 }]);
  assert.equal(reply.keyboard, undefined, 'moving over the page was enough');
  await act({ kind: 'type', selector: '#n', value: '!' });
  await act({ kind: 'scroll', dy: 300 });
  await act({ kind: 'scroll', dy: 100 });
  assert.ok(await tab.evaluate('scrollY') as number > 250, 'the page can be scrolled away from the field');
});

test('#249: where the page keeps its size, the keyboard is put away for a target under it, and the reply says so', async () => {
  const { id, act, tab, tell } = await open('/overlay', 'phone');
  await tab.evaluate(`bar.innerHTML = '<button id="go" style="height:56px;width:100%">Go</button>'; go.addEventListener('mousedown', e => e.preventDefault()); go.onclick = () => post('go', { box: navigator.virtualKeyboard.boundingRect.height })`);
  await act({ kind: 'type', selector: '#t', value: 'one' });
  assert.equal((await tell()).box, 300);
  const reply = await act({ kind: 'click', selector: '#go' });
  assert.match(String(reply.keyboard), /^closed/);
  assert.equal((await tell()).box, 0, 'the field still has the focus, and the keyboard stays away');
  assert.equal(await tab.evaluate('document.activeElement.id'), 't');
  assert.equal((await act({ kind: 'type', selector: '#t', value: ' two' })).keyboard, undefined);
  assert.equal((await tell()).box, 300, 'typing brings it back');
  assert.deepEqual(sent('go'), [{ box: 0 }]);
  await h.runtime.tabs('close', id);
});

test('#249: no keyboard for a computer, for a phone with a mouse, or where the setting says none', async () => {
  for (const profile of [undefined, 'mouse', 'none']) {
    const { act, tell, id } = await open('/visual', profile), before = { ...await tell(), seen: '' };
    await act({ kind: 'type', selector: '#t', value: 'hello' });
    await h.runtime.snapshot(id);
    assert.deepEqual(await tell(), before, profile ?? 'computer');
    await h.runtime.tabs('close', id);
  }
});

test('#249: only what takes text opens it, after a touch, in a frame as well, and it goes with the page', async () => {
  const { id, tab, act } = await open('/fields', 'phone'), height = (page: Page) => page.evaluate('Math.round(visualViewport.height)');
  await h.runtime.snapshot(id);
  assert.equal(await tab.evaluate('document.activeElement.id'), 'auto');
  assert.equal(await height(tab), 839, 'a page that takes the focus as it loads opens none');
  for (const [selector, wanted] of [['#none', 839], ['#fixed', 839], ['#rich', 539], ['#auto', 539], ['#other', 839]] as const) {
    await act({ kind: 'click', selector });
    assert.equal(await height(tab), wanted, selector);
  }
  assert.match(await tab.evaluate(`Object.getOwnPropertyDescriptor(VisualViewport.prototype, 'height').get.toString()`), /get height\(\)/, 'nothing of it is left');
  await act({ kind: 'click', find: { selector: 'input', frame: 1 } });
  assert.equal(await height(tab), 539, 'a field in a frame');
  await act({ kind: 'type', selector: '#auto', value: 'x' });
  await act({ kind: 'click', selector: '#next' });
  await tab.waitForURL('**/visual');
  assert.equal(await height(tab), 839);
  await act({ kind: 'type', selector: '#t', value: 'x' });
  assert.equal(await height(tab), 539);
});

test('#249: a person who takes over opens none, and what is open goes when they leave the field', async () => {
  const { tab, act } = await open('/visual', 'phone'), height = () => tab.evaluate('Math.round(visualViewport.height)');
  const tap = (x: number, y: number) => replay(tab, [{ type: 'pointerdown', buttons: 1 }, { type: 'pointerup', buttons: 0 }].map((s, seq) => ({ ...s, seq, t: seq * 30, pointerId: 1, pointerType: 'touch', pressure: 1, rx: x / 412, ry: y / 839 })) as never, true);
  await tap(60, 210);
  assert.equal(await tab.evaluate('document.activeElement.id'), 't');
  assert.equal(await height(), 839);
  await act({ kind: 'type', selector: '#t', value: 'x' });
  assert.equal(await height(), 539);
  await tap(380, 60);
  assert.equal(await height(), 839);
});

test('#249: the height is a row of the phone table, by orientation, and can be set', async () => {
  const refuse = (field: string, message: string) => new Error(`${field}: ${message}`), layout = (more: object) => phoneLayout({ form: 'phone', ...more }, false, refuse, 'p')!;
  assert.deepEqual([layout({}).keyboard, layout({ orientation: 'landscape' }).keyboard, layout({ model: 'Pixel 5' }).keyboard, layout({ input: 'mouse' }).keyboard, layout({ keyboard: 260 }).keyboard, layout({ keyboard: 0 }).keyboard], [300, 200, 290, 0, 260, 0]);
  assert.throws(() => layout({ keyboard: 800 }), /from 0 \(none\) to 719/);
  assert.throws(() => layout({ keyboard: 300, orientation: 'landscape' }), /to 292/);
  assert.throws(() => phoneLayout({ keyboard: 300 }, false, refuse, 'p'), /requires form=phone/);
  assert.equal(deviceSettings(parseDeviceText('form=phone; keyboard=250'), false, refuse).layout?.keyboard, 250);
  const { act, tell } = await open('/visual', 'wide');
  await act({ kind: 'type', selector: '#t', value: 'x' });
  const { inner, visual } = await tell();
  assert.deepEqual([inner, visual], [393, 203]);
});
