import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { probePageDirty } from '../src/browser/session/tabDirtyProbe.js';
import { consoleLook } from './fixtures/consoleLook.js';
import { waymarkHarness } from './fixtures/waymarkServer.js';

test('opening a grouped console list does not hold a restart; an unsaved edit still does', async t => {
  const h = await waymarkHarness({ '/': '<title>Example</title>' });
  t.after(() => h.close());
  const browser = await chromium.launch({ executablePath: resolveBrowserExecutable('auto'), headless: true });
  t.after(() => browser.close());
  const problems: string[] = [], shots = process.env.WAYMARK_E2E_SHOTS;
  if (shots) mkdirSync(shots, { recursive: true });
  for (const phone of [false, true]) {
    const width = phone ? 390 : 1440;
    const page = await browser.newPage({ viewport: { width, height: phone ? 844 : 900 }, isMobile: phone, hasTouch: phone });
    await page.bringToFront();
    await page.addInitScript('globalThis.__name = value => value');
    page.on('pageerror', e => problems.push(e.message));
    page.on('response', r => { if (r.status() >= 400) problems.push(r.status() + ' ' + r.url()); });
    const check = async (route: string, group: string) => {
      const list = page.locator('[data-list="' + route.split('?')[0] + '"]');
      await list.waitFor();
      await list.locator('[data-key=wait]').waitFor({ state: 'detached' });
      assert.equal(await list.locator('.wl-group').inputValue(), group);
      for (const strict of [false, true]) assert.equal(await probePageDirty(page, 5000, strict), false, route);
      if (shots) {
        await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        await consoleLook(shots, problems)(page, width + '-' + route.replace(/[^a-z]+/g, '-'), false, phone, false);
      }
    };
    for (const [route, group] of [['history', 'day'], ['downloads', 'day'], ['network', 'group'], ['tabs', ''], ['history?show=needs&group=ai', 'ai']]) {
      await page.goto(h.waymark + '/home#/' + route);
      await check(route, group);
    }
    assert.equal(await page.evaluate(() => matchMedia('(pointer:coarse) and (hover:none)').matches), phone);
    const select = page.locator('.wl-group');
    if (phone) {
      const label = await select.locator('option[value=account]').textContent();
      assert.ok(label);
      await page.locator('.wl-arrange').tap();
      await page.getByRole('menuitem', { name: label, exact: true }).tap();
    } else await select.selectOption('account');
    await page.waitForURL(/group=account/);
    await check('history?group=account', 'account');
    await page.goto(h.waymark + '/home#/history?show=needs');
    await page.waitForFunction(() => document.querySelector<HTMLSelectElement>('.wl-group')?.value === 'day');
    await check('history?show=needs', 'day');
    const input = page.locator('.wl-search input');
    if (phone) await input.tap(); else await input.click();
    await input.fill('draft');
    assert.equal(await probePageDirty(page, 5000, true), true, 'the list must not clear a typed draft');
    await page.close();
  }
  assert.deepEqual(problems, []);
});
