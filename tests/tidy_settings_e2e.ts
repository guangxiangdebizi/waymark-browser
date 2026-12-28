// Settings → tidyOnIdle & idleEndMinutes in the real console SPA, on a touch phone (narrow, coarse, no-hover) and a wide desktop (fine, hover).
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { consoleHtml } from '../src/web/console.js';
import { shellAsset } from './fixtures/shellAsset.js';

const output = process.env.WAYMARK_E2E_SHOTS || resolve('.wm-e2e-shots');
mkdirSync(output, { recursive: true });
const channel = process.env.WAYMARK_TEST_CHANNEL || 'msedge';
const browser = await chromium.launch({ channel, headless: true, args: ['--disable-gpu'] });
try {
  for (const mobile of [true, false]) {
    const viewport = mobile ? { width: 375, height: 812 } : { width: 1366, height: 850 };
    const page = await browser.newPage({ viewport, isMobile: mobile, hasTouch: mobile });
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });

    let state = {
      theme: 'system', historyDays: 7, notifyWhenStuck: true,
      tidyOnFinish: true, tidyOnIdle: false, idleEndMinutes: 15,
      showWorking: true, lockInputWhileWorking: true, forbidCrossTask: false,
      profiles: []
    };
    const patches: Array<Record<string, unknown>> = [];

    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      const p = url.pathname;
      if (p === '/home') return route.fulfill({ contentType: 'text/html', body: consoleHtml(mobile ? 'zh-CN' : 'en') });
      if (p.startsWith('/assets/')) return route.fulfill(shellAsset(p));
      if (p === '/api/notifications' || p === '/api/state') return route.fulfill({ contentType: 'application/json', body: 'null' });
      if (p === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': connected\n\n' });
      if (p === '/api/settings') {
        if (route.request().method() === 'POST') {
          const patch = route.request().postDataJSON();
          patches.push(patch);
          state = { ...state, ...patch };
          return route.fulfill({ json: { ok: true, ...state } });
        }
        return route.fulfill({ json: state });
      }
      if (p === '/api/safety') return route.fulfill({ json: { config: { mode: 'guard', confirmTimeoutMs: 30000, allowlistOrigins: [] } } });
      return route.fulfill({ json: p === '/api/human-help' ? [] : {} });
    });

    const name = mobile ? 'phone' : 'desktop';
    await page.goto('http://waymark.test/home#/settings?section=tabs');
    const idleSelect = page.locator('#idle-end-minutes');
    const tidyToggle = page.locator('#tidy-on-idle');
    await idleSelect.waitFor();

    const media = await page.evaluate(() => ({
      coarse: matchMedia('(pointer: coarse)').matches,
      noHover: matchMedia('(hover: none)').matches
    }));
    assert.equal(media.coarse, mobile, `${name} pointer media`);
    assert.equal(media.noHover, mobile, `${name} hover media`);
    assert.equal(await tidyToggle.isChecked(), false, `${name} default tidyOnIdle false`);
    assert.equal(await idleSelect.inputValue(), '15', `${name} default idleEndMinutes 15`);

    await idleSelect.scrollIntoViewIfNeeded();
    const layoutIssues = await page.evaluate(() => {
      const failures: string[] = [];
      if (document.documentElement.scrollWidth > innerWidth + 1) failures.push(`horizontal overflow: ${document.documentElement.scrollWidth} > ${innerWidth}`);
      for (const selector of ['#tidy-on-idle', '#idle-end-minutes']) {
        const el = document.querySelector(selector)!;
        const control = (el.closest('label.switch') || el) as HTMLElement;
        const row = control.closest('.setting') as HTMLElement;
        const txt = row.querySelector('.txt')!.getBoundingClientRect();
        const box = control.getBoundingClientRect();
        if (box.left < 0 || box.right > innerWidth + 1) failures.push(`${selector} clipped (${box.left}..${box.right} vs ${innerWidth})`);
        if (box.width < 32 || box.height < 22) failures.push(`${selector} collapsed (${box.width}x${box.height})`);
        if (txt.width < 120) failures.push(`${selector} text squeezed (${txt.width}px)`);
        const overlapX = Math.min(txt.right, box.right) - Math.max(txt.left, box.left);
        const overlapY = Math.min(txt.bottom, box.bottom) - Math.max(txt.top, box.top);
        if (overlapX > 1 && overlapY > 1) failures.push(`${selector} overlaps description (${overlapX}x${overlapY})`);
      }
      return failures;
    });
    assert.deepEqual(layoutIssues, [], `${name} layout checks`);
    await page.screenshot({ path: join(output, `${name}-tidy-settings-before.png`), fullPage: false });

    await page.locator('label.switch:has(#tidy-on-idle)').click();
    for (let i = 0; i < 40 && patches.length < 1; i++) await new Promise(r => setTimeout(r, 25));
    await idleSelect.selectOption('30');
    for (let i = 0; i < 40 && patches.length < 2; i++) await new Promise(r => setTimeout(r, 25));
    assert.deepEqual(patches, [{ tidyOnIdle: true }, { idleEndMinutes: 30 }]);

    await page.goto('http://waymark.test/home#/');
    await page.goto('http://waymark.test/home#/settings?section=tabs');
    await page.locator('#idle-end-minutes').waitFor();
    assert.equal(await page.locator('#tidy-on-idle').isChecked(), true);
    assert.equal(await page.locator('#idle-end-minutes').inputValue(), '30');
    await page.locator('#idle-end-minutes').scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(output, `${name}-tidy-settings-after.png`), fullPage: false });
    assert.deepEqual(errors, [], `${name} console/page errors`);
    await page.close();
  }
  console.log('TIDY SETTINGS DUAL-VIEWPORT E2E PASS:', output);
} finally {
  await browser.close();
}
