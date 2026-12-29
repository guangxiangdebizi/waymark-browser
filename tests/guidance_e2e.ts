import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { consoleLook } from './fixtures/consoleLook.js';
import { waymarkHarness } from './fixtures/waymarkServer.js';

const out = process.env.WAYMARK_E2E_SHOTS ?? join(tmpdir(), 'waymark-guidance');
mkdirSync(out, { recursive: true });
const problems: string[] = [], look = consoleLook(out, problems);
const h = await waymarkHarness({ '/': '<title>Example</title>' }, config => { config.uiLanguage = 'zh-CN'; });
const browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') });
try {
  const desktop = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  for (const [page, touch] of [[desktop, false], [phone, true]] as const) {
    await page.bringToFront();
    await page.addInitScript('globalThis.__name = value => value');
    page.on('pageerror', error => problems.push(error.message));
    page.on('response', res => { if (res.status() >= 400) problems.push(res.url() + ' ' + res.status()); });
    await page.goto(h.waymark + '/home#/');
    await page.locator('.hm-direct').waitFor();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await look(page, touch ? 'start-phone' : 'start-desktop', false, touch, false);
    const schedule = page.locator('[data-act=start-schedule]');
    if (touch) await schedule.tap(); else await schedule.click();
    await page.locator('[data-when]').waitFor({ timeout: 10000 }).catch(async error => {
      throw new Error([error.message, page.url(), await page.locator('body').innerText(), ...problems].join('\n'));
    });
    await page.keyboard.press('Escape');
    await page.goto(h.waymark + '/home#/');
    await page.locator('.hm-direct').waitFor();
    if (touch) {
      await page.locator('[data-act=start-script]').tap();
      await page.locator('[data-source]').waitFor();
      await page.keyboard.press('Escape');
    } else await page.locator('.hm-direct a').click();
    assert.equal(await page.evaluate(() => matchMedia('(pointer:coarse) and (hover:none)').matches), touch);
    await page.locator('.rc').waitFor();
    if (!touch) {
      await page.locator('.lede').first().waitFor();
      await look(page, 'first-desktop', false, false, false);
      // Four further visits to this same page; the phone has no browser state from this browser.
      for (let i = 0; i < 4; i++) assert.equal((await h.api('/api/ui-behavior/events', { type: 'console_route', target: 'automations' })).body.accepted, 1);
    }
  }
  const info = '.pg-top button[aria-expanded]';
  await phone.locator(info).waitFor();
  await phone.locator('.lede').first().waitFor({ state: 'hidden' });
  await look(phone, 'return-phone', false, true, false);
  await phone.locator(info).tap();
  await phone.locator('.lede').first().waitFor();
  await desktop.bringToFront();
  await desktop.goto(h.waymark + '/home#/settings?section=general');
  for (const choice of ['always', 'never', 'auto']) {
    const button = desktop.locator('#guidance [data-value="' + choice + '"]');
    await button.click();
    await desktop.locator('#guidance [data-value="' + choice + '"][aria-checked=true]').waitFor();
    if (choice === 'always') {
      await phone.locator(info).waitFor({ state: 'detached' });
      await look(desktop, 'settings-desktop', false, false, false);
    } else await phone.locator(info).waitFor();
  }
  await phone.bringToFront();
  await phone.goto(h.waymark + '/home#/settings?section=general');
  await phone.locator('#guidance [data-value=always]').tap();
  await desktop.locator('#guidance [data-value=always][aria-checked=true]').waitFor();
  await look(phone, 'settings-phone', false, true, false);
  assert.deepEqual(problems, []);
  console.log('Shared guidance, overrides and navigation passed on touch and desktop.');
} finally { await browser.close(); await h.close(); }
