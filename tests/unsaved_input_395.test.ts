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
