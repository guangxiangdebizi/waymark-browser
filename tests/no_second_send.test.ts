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

let h: PerceptionHarness;
// No simulated slips: these pages count every key.
before(async () => { h = await perceptionHarness({ '/chat': PAGE }, config => { config.browser.typing = { ...config.browser.typing, typoChance: 0 }; }); });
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
