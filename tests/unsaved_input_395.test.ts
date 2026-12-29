import assert from 'node:assert/strict';
import test from 'node:test';
import type { Page } from 'playwright-core';
import { chromium } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { probePageDirty } from '../src/browser/session/tabDirtyProbe.js';

// #395: a list where the page marks no option stands on its first usable one, and that counted as a choice somebody made.
// So every page with an ordinary drop-down list held off updates and tidying, Waymark's own Insights among them.
const list = (options: string, attributes = '') => `<select ${attributes}>${options}</select>`;
const AB = '<option>A</option><option>B</option>';
const untouched: Record<string, string> = {
  'no option is marked': list(AB), 'one is marked': list('<option>A</option><option selected>B</option>'), 'two are marked, the last one counts': list('<option selected>A</option><option selected>B</option>'),
  'the first is no choice': list('<option disabled>Choose</option><option>B</option>'), 'the first group is off': list('<optgroup disabled label=x><option>A</option></optgroup><option>B</option>'),
  'all are off': list('<option disabled>A</option>'), empty: list(''), 'several at once': list(AB, 'multiple'), 'a list box': list(AB, 'size=4'), 'several marked': list('<option selected>A</option><option selected>B</option><option>C</option>', 'multiple')
};

test('a drop-down list nobody touched holds nothing; a choice does', async t => {
  const browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') });
  t.after(() => browser.close());
  const page: Page = await browser.newPage(), dirty = async (html: string, act?: string) => { await page.setContent(html); if (act) await page.evaluate(act); return await probePageDirty(page, 5000); };
  for (const [name, html] of Object.entries(untouched)) assert.equal(await dirty(html), false, name);
  assert.equal(await dirty(untouched['no option is marked'], 'document.querySelector("select").selectedIndex = 1'), true);
  assert.equal(await dirty(untouched['one is marked'], 'document.querySelector("select").selectedIndex = 0'), true);
  assert.equal(await dirty(untouched['a list box'], 'document.querySelector("select").selectedIndex = 0'), true);
  assert.equal(await dirty(untouched['several marked'], 'document.querySelector("select").options[2].selected = true'), true);
  assert.equal(await dirty(`${list(AB)}<textarea></textarea>`, 'document.querySelector("textarea").value = "half a letter"'), true, 'what was typed still counts');
});

test('#427 a strict restart protects edits that remove the last text, including whitespace', async t => {
  const browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') });
  t.after(() => browser.close());
  const page = await browser.newPage();
  for (const html of ['<input value="initial">', '<textarea>initial</textarea>']) {
    await page.setContent(html);
    const field = page.locator('input,textarea');
    assert.equal(await probePageDirty(page, 5000, true), false);
    for (const value of ['', '  ']) {
      await field.fill(value);
      assert.equal(await probePageDirty(page, 5000, true), true, `${html} changed to ${JSON.stringify(value)}`);
      assert.equal(await probePageDirty(page, 5000), false, 'manual check keeps its previous behavior');
    }
    await field.fill('initial');
    assert.equal(await probePageDirty(page, 5000, true), false);
  }
  await page.setContent('<input type="number" value="invalid"><input type="range" min="2" max="4"><input type="color">');
  assert.equal(await probePageDirty(page, 5000, true), false, 'browser-normalized defaults are not edits');
});

test('#427 strict checks reach both ends of a wide or nested set of open shadow roots', async t => {
  const browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') });
  t.after(() => browser.close());
  const page = await browser.newPage();
  for (const nested of [false, true]) {
    await page.setContent('<main></main>');
    await page.evaluate(chain => {
      let parent: ParentNode = document.querySelector('main')!;
      for (let i = 0; i < 33; i++) {
        const host = document.createElement('div');
        parent.append(host);
        const root = host.attachShadow({ mode: 'open' });
        root.append(document.createElement('input'));
        if (chain) parent = root;
      }
    }, nested);
    const fields = page.locator('input');
    assert.equal(await fields.count(), 33);
    assert.equal(await probePageDirty(page, 5000, true), false);
    for (const input of [fields.first(), fields.last()]) {
      await input.fill('unsaved');
      assert.equal(await probePageDirty(page, 5000, true), true);
      await input.fill('');
      assert.equal(await probePageDirty(page, 5000, true), false);
    }
  }
});
