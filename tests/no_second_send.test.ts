import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import type { Page } from 'playwright-core';
import { perceptionHarness, refOf, type PerceptionHarness } from './fixtures/perception.js';

// Text of which a control kept only a part is entered again. A box that sends on Enter is empty for another reason, and
// one that shows its value late is not empty at all: neither may get the text a second time.
const PAGE = `<title>Chat</title><body>
<textarea id="area" aria-label="Area"></textarea><input id="line" aria-label="Line"><div id="rich" contenteditable role="textbox" aria-label="Rich" style="min-height:30px;border:1px solid"></div>
<input id="late" aria-label="Late"><input id="lossy" aria-label="Lossy"><textarea id="note" aria-label="Note"></textarea><script>
window.sent = [];
for (const id of ['area', 'line', 'rich']) {
  const box = document.getElementById(id), plain = 'value' in box;
  box.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.shiftKey) return;
    event.preventDefault();
    sent.push((plain ? box.value : box.innerText).trim());
    if (plain) box.value = ''; else box.innerHTML = '';
  });
}
const late = document.getElementById('late');
window.entered = []; window.kept = '';
late.addEventListener('beforeinput', event => {
  event.preventDefault();
  entered.push(event.inputType);
  kept += event.data || '';
  clearTimeout(window.timer);
  window.timer = setTimeout(() => { late.value = kept; }, 250);
});
for (const id of ['lossy', 'note']) {
  let keys = 0;
  document.getElementById(id).addEventListener('beforeinput', event => { if (event.data?.length === 1 && ++keys === 2) event.preventDefault(); });
}
</script></body>`;

// A comma makes a tag, a terminal runs what it gets, and an editor draws its text somewhere else: the field that took the
// keys is empty each time, and none of them has lost anything.
const TAKEN = `<title>Taken</title><style>.box{border:1px solid;width:400px;height:60px;position:relative;white-space:pre} textarea{position:absolute;width:2px;height:16px;opacity:.02;padding:0;border:0}</style><body>
<input id="tags" aria-label="Tags"><ul id="chips"></ul><div class="box" id="term" aria-label="Terminal"><span id="out"></span><textarea id="keys" aria-label="Terminal input"></textarea></div>
<div class="box" id="code"><span id="lines"></span><textarea id="caret" aria-label="Editor content"></textarea></div><div class="box" id="drawn" tabindex="0" role="textbox" aria-label="Drawn editor"></div><script>
tags.addEventListener('input', () => { if (tags.value.endsWith(',')) { chips.append(Object.assign(document.createElement('li'), { textContent: tags.value.slice(0, -1) })); tags.value = ''; } });
term.onmousedown = event => { event.preventDefault(); keys.focus(); }; keys.addEventListener('input', () => { out.textContent += keys.value; keys.value = ''; });
let source = 'let a = 1;', all = false; const draw = () => { lines.textContent = source; }; draw();
code.onmousedown = event => { event.preventDefault(); caret.focus(); };
caret.addEventListener('input', () => { source = (all ? '' : source) + caret.value; all = false; caret.value = ''; draw(); });
caret.addEventListener('keydown', event => { if (event.key === 'a' && (event.ctrlKey || event.metaKey)) { all = true; event.preventDefault(); } if (event.key === 'Backspace') { source = all ? '' : source.slice(0, -1); all = false; draw(); event.preventDefault(); } });
// The way Monaco takes its text today: no field at all, but an EditContext.
const context = drawn.editContext = new EditContext({ text: 'old text' }); drawn.textContent = context.text; context.updateSelection(0, 0);
context.addEventListener('textupdate', event => { drawn.textContent = context.text; });
drawn.addEventListener('keydown', event => { const length = context.text.length; if (event.key === 'a' && (event.ctrlKey || event.metaKey)) context.updateSelection(0, length); else if (event.key === 'End' && (event.ctrlKey || event.metaKey)) context.updateSelection(length, length); else if (event.key === 'Backspace') { context.updateText(context.selectionStart, context.selectionEnd, ''); context.updateSelection(context.selectionStart, context.selectionStart); drawn.textContent = context.text; } else return; event.preventDefault(); });
</script></body>`;

let h: PerceptionHarness;
// No simulated slips: these pages count every key.
before(async () => { h = await perceptionHarness({ '/chat': PAGE, '/taken': TAKEN }, config => { config.browser.typing = { ...config.browser.typing, typoChance: 0 }; }); });
after(async () => { await h.close(); });

async function open() {
  const { id, page } = await h.open('/chat');
  const text = (await h.runtime.snapshot(id)).text;
  const type = (name: string, value: string) => h.runtime.act({ page: id, kind: 'type', ref: refOf(text, new RegExp(`"${name}"`)), value } as never);
  const bySelector = (selector: string, value: string) => h.runtime.act({ page: id, kind: 'type', selector, value } as never);
  return { page, type, bySelector };
}
const sent = (page: Page) => page.evaluate('sent.splice(0)');
const valueOf = (page: Page, id: string) => page.evaluate(`document.getElementById('${id}').value`);

test('a message that is sent with a line break is sent once', { timeout: 90_000 }, async () => {
  const { page, type, bySelector } = await open();
  for (const [name, id] of [['Area', 'area'], ['Line', 'line'], ['Rich', 'rich']]) {
    await type(name, 'hello there\n');
    assert.deepEqual(await sent(page), ['hello there'], name);
    await bySelector(`#${id}`, 'once more\n');
    assert.deepEqual(await sent(page), ['once more'], `${name} by selector`);
  }
  await type('Area', 'first\nsecond');
  assert.deepEqual([await sent(page), await valueOf(page, 'area')], [['first'], 'second'], 'and what comes after it stays in the box');
});

test('a value that shows late is not entered twice', { timeout: 60_000 }, async () => {
  const { page, type } = await open();
  await type('Late', 'abc');
  await page.waitForTimeout(400);
  assert.deepEqual(await page.evaluate('entered'), ['insertText', 'insertText', 'insertText']);
  assert.equal(await valueOf(page, 'late'), 'abc');
});

test('a lost character is still put right, line breaks included', { timeout: 60_000 }, async () => {
  const { page, type } = await open();
  await type('Lossy', 'abcdef');
  assert.equal(await valueOf(page, 'lossy'), 'abcdef');
  await type('Note', 'one\ntwo');
  assert.equal(await valueOf(page, 'note'), 'one\ntwo');
});

test('a text that the page has taken out of the field is not entered again', { timeout: 90_000 }, async () => {
  const { id, page } = await h.open('/taken');
  const act = (input: Record<string, unknown>) => h.runtime.act({ page: id, ...input } as never) as unknown as Promise<{ outcome: string }>;
  const tags = await act({ kind: 'fill', selector: '#tags', value: 'react,' });
  await act({ kind: 'type', selector: '#tags', value: 'vue,' });
  assert.deepEqual(await page.evaluate('[...chips.children].map(tag => tag.textContent)'), ['react', 'vue']);
  assert.notEqual(tags.outcome, 'failed');
  const typed = await act({ kind: 'type', selector: '#term', value: 'ls -la' });
  assert.equal(await page.evaluate('out.textContent'), 'ls -la');
  assert.notEqual(typed.outcome, 'failed');
});

test('an editor that draws its text itself gets the new text in place of the old', { timeout: 90_000 }, async () => {
  const { id, page } = await h.open('/taken');
  const act = async (input: Record<string, unknown>) => { await h.runtime.act({ page: id, ...input } as never); };
  await act({ kind: 'fill', selector: '#code', value: 'let b = 2;' });
  assert.equal(await page.evaluate('source'), 'let b = 2;');
  await act({ kind: 'fill', selector: '#drawn', value: 'new text' });
  assert.equal(await page.evaluate('drawn.editContext.text'), 'new text');
  await act({ kind: 'type', selector: '#drawn', value: ' and more' });
  assert.equal(await page.evaluate('drawn.editContext.text'), 'new text and more');
});
