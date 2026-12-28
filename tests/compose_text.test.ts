import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { enterText } from '../src/capabilities/execution/CdpExecutor.js';
import '../src/browser/input/composeOnce.js';

test('#180 an editor that takes the focus away while a character is composed gets it once', { timeout: 60_000 }, async t => {
  const browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') });
  t.after(() => browser.close());
  const page = await browser.newPage();
  // An autosave that blurs every few milliseconds: with an answer awaited in between, 77 of 600 came out twice; on a slow
  // Linux server 23 of 300 did without one.
  await page.setContent(`<div id=e contenteditable style="min-height:40px"></div><script>const editor = document.getElementById('e'); window.seen = new Set();
    for (const type of ['compositionstart', 'compositionend']) editor.addEventListener(type, () => seen.add(type));
    setInterval(() => { if (document.activeElement === editor) editor.blur(); }, 7); setInterval(() => editor.focus(), 3);</script>`);
  const counts: Record<number, number> = {};
  for (let round = 0; round < 300; round++) {
    await page.evaluate(`(() => { const editor = document.getElementById('e'); editor.textContent = ''; editor.focus(); })()`);
    await enterText(page, '\u{1F9EA}');
    const times = await page.evaluate(`document.getElementById('e').textContent.split('\u{1F9EA}').length - 1`) as number;
    counts[times] = (counts[times] ?? 0) + 1;
  }
  assert.deepEqual(counts, { 1: 300 });
  assert.deepEqual(await page.evaluate('[...seen]'), ['compositionstart', 'compositionend'], 'still entered as an input method does');
});

test('#309 a page that ends the composition itself gets each word once, and in its place', { timeout: 60_000 }, async t => {
  const browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') });
  t.after(() => browser.close());
  const page = await browser.newPage(), box = '<div id=a contenteditable></div>';
  const pages: Array<[string, string, string]> = [
    ['nothing special', '<input id=a>', '杭州西湖西湖'],
    ['writes its value anew on every input', `<input id=a><script>a.oninput = () => { a.value = '#' + a.value.replace(/#/g, ''); };</script>`, '#杭州西湖西湖'],
    ['draws its text anew on every input', `${box}<script>a.oninput = () => { const text = a.textContent; a.innerHTML = '<b></b>'; a.firstChild.textContent = text;
      getSelection().selectAllChildren(a); getSelection().collapseToEnd(); };</script>`, '杭州西湖西湖'],
    ['blurs and takes the focus back', `${box}<script>a.oninput = () => { a.blur(); a.focus(); };</script>`, '杭州西湖西湖'],
    ['blurs and takes the focus back later', `${box}<script>a.oninput = () => { a.blur(); setTimeout(() => a.focus(), 5); };</script>`, '杭州西湖西湖'],
    ['reads its caret on a blur', `${box}<script>a.onblur = () => { document.title = getSelection().rangeCount; }; a.oninput = () => { a.blur(); a.focus(); };</script>`, '杭州西湖西湖'],
    ['leads on to the next field', `<input id=a maxlength=1><input id=b><script>a.oninput = () => b.focus();</script>`, '杭|西湖西湖'],
    ['in a frame', `<iframe id=f srcdoc="<input id=a><script>a.oninput = () => { a.value = '#' + a.value.replace(/#/g, ''); }; a.focus()</script>"></iframe>`, '#杭州西湖西湖']
  ];
  for (const [name, html, want] of pages) {
    await page.setContent(html);
    await page.evaluate(`(document.getElementById('f')?.contentDocument ?? document).getElementById('a').focus()`);
    for (const word of ['杭州', '西湖', '西湖']) { await enterText(page, word); if (name.endsWith('later')) await new Promise(resolve => setTimeout(resolve, 60)); }
    assert.equal(await page.evaluate(`(() => { const doc = document.getElementById('f')?.contentDocument ?? document;
      return ['a', 'b'].map(id => doc.getElementById(id)).filter(Boolean).map(el => el.value ?? el.textContent).join('|'); })()`), want, name);
    if (name.startsWith('reads')) assert.equal(await page.title(), '1');
  }
});
