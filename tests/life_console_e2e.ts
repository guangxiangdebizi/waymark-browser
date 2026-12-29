// A green result with a tenth of the usual rows, a method change and a duplicate. Real HTTP and console, fixture histories.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { ScheduleStore } from '../src/schedules/store.js';
import { plan, DAY } from './fixtures/scheduleLab.js';
import { consoleLook } from './fixtures/consoleLook.js';
import { waymarkHarness } from './fixtures/waymarkServer.js';

const out = process.env.WAYMARK_E2E_SHOTS ?? join(tmpdir(), 'waymark-life-console');
mkdirSync(out, { recursive: true });
const root = mkdtempSync(join(tmpdir(), 'wm-life-')), problems: string[] = [], look = consoleLook(out, problems);
const h = await waymarkHarness({ '/': 'Shop' }, config => { config.taskDirectory = root; });
const browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') });
const store = new ScheduleStore(join(root, readdirSync(root).find(name => /^schedules-.*\.sqlite$/.test(name))!));
try {
  const now = Date.now(), prices = store.save(plan({ module: 'prices', name: 'Prices' }), now);
  for (let n = 0; n < 15; n++) {
    const at = now - (15 - n) * DAY, claim = store.claim(prices, at, true, 60000)!;
    store.complete(prices, claim.run, { status: 'succeeded', rows: n < 12 ? 200 : 20, durationMs: 30000, context: { module: { id: 'prices', sha256: n < 12 ? 'abc' : 'def' } }, message: 'ok' }, at);
  }
  const keep = store.save(plan({ name: 'Orders', url: h.base + '/' }), now);
  const duplicate = store.save(plan({ name: 'Orders copy', url: h.base + '/' }), now);
  assert.deepEqual((await h.api('/api/schedules/tidy')).body.items, [{ id: duplicate, reason: 'duplicate', twin: keep }]);
  for (const locale of ['zh-CN', 'en'] as const) for (const phone of [true, false]) {
    const tag = locale + (phone ? '-phone' : '-desktop');
    h.config.uiLanguage = locale;
    const page = await browser.newPage({ viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 }, locale, hasTouch: phone, isMobile: phone });
    page.setDefaultTimeout(15000);
    page.on('pageerror', error => problems.push(tag + ': ' + error.message));
    page.on('response', response => { if (response.status() >= 400) problems.push(tag + ': ' + response.url()); });
    await page.addInitScript('globalThis.__name = x => x');
    const press = async (selector: string) => phone ? page.locator(selector).first().tap() : page.locator(selector).first().click();
    await page.goto(h.waymark + '/home#/schedules?open=' + prices);
    await page.waitForSelector('.sc-runs svg');
    assert.match(await page.locator('.sc-health').innerText(), /200/);
    assert.equal(await page.locator('.sc-runs svg path').count(), 2);
    assert.ok(await page.locator('.sc-runs svg').evaluateAll(nodes => nodes.every(node => node.clientWidth >= node.parentElement!.clientWidth - 2 && node.clientHeight >= 36)));
    await look(page, tag + '-health', locale === 'en', phone, false);
    await press('.wl-pane [data-shut]');
    await press('[data-show=tidy]');
    await page.locator('[data-show=tidy][aria-pressed=true]').waitFor();
    if (await page.locator('[data-choose]').isVisible()) await press('[data-choose]');
    await press(`[data-pick="${duplicate}"]`);
    await look(page, tag + '-tidy', locale === 'en', phone, false);
    await press('[data-bulk="act:trash"]');
    await page.locator('[data-bulk=undo]').waitFor();
    assert.equal(store.stateOf(duplicate), 'trashed');
    assert.equal(store.stateOf(keep), 'on');
    await press('[data-bulk=undo]');
    await page.waitForSelector('[data-bulk=undo]', { state: 'detached' });
    await page.waitForFunction(() => document.querySelector('.wl-table')?.textContent?.includes('Orders copy'));
    assert.equal(store.stateOf(duplicate), 'on');
    await page.goto(h.waymark + '/home#/settings?section=storage&setting=schedule-health');
    const comparison = page.locator('#schedule-health');
    assert.equal(await comparison.inputValue(), '500');
    for (const count of [0, 500]) {
      await comparison.fill(String(count));
      await comparison.blur();
      await page.waitForFunction(async n => (await (await fetch('/api/settings')).json()).schedules.healthHistoryRuns === n, count);
      const price = (await h.api('/api/schedules')).body.items.find((row: { id: string }) => row.id === prices);
      assert.equal(price.health?.state, count ? 'thin' : undefined);
      if (!count) {
        await comparison.evaluate(el => el.scrollIntoView({ block: 'center' }));
        await look(page, tag + '-comparison', locale === 'en', phone, false);
      }
    }
    await page.close();
  }
  assert.deepEqual(problems, []);
  console.log('Health and tidy:', out);
} finally {
  store.close();
  await browser.close();
  await h.close();
}
