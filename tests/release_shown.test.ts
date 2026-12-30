import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { runtimeBuildInfo } from '../src/core/buildInfo.js';
import { accessServer } from './fixtures/accessServer.js';

// #490: "did the update work?" could be answered in the window only with several Waymarks on the computer.
const FORMS = { desktop: { viewport: { width: 1366, height: 850 }, locale: 'en-US' }, phone: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-CN' } };

test('#490: the console of the only Waymark here names its release, in the settings and at the W', { timeout: 90_000 }, async t => {
  const server = await accessServer(), browser = await chromium.launch({ executablePath: resolveBrowserExecutable('auto'), headless: true });
  t.after(async () => { await browser.close(); await server.close(); });
  const named = `Waymark ${runtimeBuildInfo().version}`;
  assert.match(named, /^Waymark \d+\.\d+\.\d+$/);
  for (const [form, options] of Object.entries(FORMS)) {
    const context = await browser.newContext(options), page = await context.newPage(), errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(`${server.base}/home#/settings?section=help`);
    const row = page.locator('[data-setting="diagnostics"]');
    await row.getByText(named, { exact: true }).waitFor({ timeout: 15_000 });
    assert.equal(await page.locator('.brand').getAttribute('title'), named, form);
    const box = (await row.boundingBox())!, copy = (await row.locator('button').boundingBox())!;
    assert(box.x >= 0 && box.x + box.width <= options.viewport.width + 1, `${form}: the row fits`);
    assert(copy.x >= box.x - 1 && copy.x + copy.width <= box.x + box.width + 1, `${form}: the button is whole`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, form);
    if (process.env.WAYMARK_E2E_SHOTS) {
      mkdirSync(process.env.WAYMARK_E2E_SHOTS, { recursive: true });
      await page.screenshot({ path: join(process.env.WAYMARK_E2E_SHOTS, `release-${form}.png`) });
    }
    assert.deepEqual(errors, [], form);
    await context.close();
  }
});
