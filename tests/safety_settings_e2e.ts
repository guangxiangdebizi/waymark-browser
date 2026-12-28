// Settings → safety mode in the real console SPA, on a touch phone and a wide desktop. Only network responses are fixtures.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { consoleHtml } from '../src/web/console.js';
import { shellAsset } from './fixtures/shellAsset.js';

const output = mkdtempSync(join(tmpdir(), 'waymark-safety-ui-'));
console.log(output);
const browser = await chromium.launch({ channel: process.env.WAYMARK_TEST_CHANNEL || 'chrome', headless: true, args: ['--disable-gpu'] });
try {
  for (const mobile of [true, false]) {
    const viewport = mobile ? { width: 375, height: 812 } : { width: 1366, height: 850 };
    const page = await browser.newPage({ viewport, isMobile: mobile, hasTouch: mobile });
    page.setDefaultTimeout(4000);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    let mode = 'guard';
    const posted: string[] = [];
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      const p = url.pathname;
      if (p === '/home') return route.fulfill({ contentType: 'text/html', body: consoleHtml(mobile ? 'zh-CN' : 'en') });
      if (p.startsWith('/assets/')) return route.fulfill(shellAsset(p));
      if (p === '/api/notifications' || p === '/api/state') return route.fulfill({ contentType: 'application/json', body: 'null' });
      if (p === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': connected\n\n' });
      if (p === '/api/settings') return route.fulfill({ json: { theme: 'system', historyDays: 7, notifyWhenStuck: true, tidyOnFinish: true, showWorking: true, profiles: [] } });
      if (p === '/api/safety') {
        if (route.request().method() === 'POST') {
          mode = route.request().postDataJSON().mode;
          posted.push(mode);
        }
        return route.fulfill({ json: { config: { mode, confirmTimeoutMs: 30000, allowlistOrigins: [] } } });
      }
      return route.fulfill({ json: p === '/api/human-help' ? [] : {} });
    });
    const name = mobile ? 'phone' : 'desktop';
    await page.goto('http://waymark.test/home#/settings?section=asking');
    const select = page.locator('#safety-mode');
    await select.waitFor();
    assert.equal(await select.inputValue(), 'guard');
    const issues = await page.evaluate(() => {
      const failures: string[] = [];
      if (document.documentElement.scrollWidth > innerWidth + 1) failures.push('page overflows horizontally');
      const sel = document.getElementById('safety-mode')!;
      const row = sel.closest('.setting')!;
      const text = row.querySelector('.txt')!.getBoundingClientRect();
      const box = sel.getBoundingClientRect();
      if (box.left < 0 || box.right > innerWidth + 1) failures.push('select clipped');
      if (box.height < 28) failures.push('select too small to tap: ' + box.height);
      if (Math.min(text.right, box.right) > Math.max(text.left, box.left) && Math.min(text.bottom, box.bottom) > Math.max(text.top, box.top)) failures.push('select overlaps its description');
      if (text.width < 120) failures.push('description squeezed to ' + text.width + 'px');
      return failures;
    });
    assert.deepEqual(issues, [], name);
    await select.scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(output, name + '-settings.png'), fullPage: false });
    await select.selectOption('review');
    await page.locator('#toast').waitFor();
    assert.deepEqual(posted, ['review']);
    await page.goto('http://waymark.test/home#/');
    await page.goto('http://waymark.test/home#/settings?section=asking');
    await page.locator('#safety-mode').waitFor();
    assert.equal(await page.locator('#safety-mode').inputValue(), 'review', 'reopened settings show the saved mode');
    await page.locator('#safety-mode').scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(output, name + '-saved.png'), fullPage: false });
    assert.deepEqual(errors, [], name + ' console errors');
    await page.close();
  }
  console.log('SAFETY SETTINGS E2E PASS');
} finally {
  await browser.close();
}
