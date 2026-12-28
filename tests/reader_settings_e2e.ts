// The clock of the reader (#384) and the length of the skill (#383) in the real console, on a touch phone and a wide desktop.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { consoleHtml } from '../src/web/console.js';
import { shellAsset } from './fixtures/shellAsset.js';

const output = process.env.WAYMARK_E2E_SHOTS || resolve('.wm-e2e-shots');
mkdirSync(output, { recursive: true });
const browser = await chromium.launch({ executablePath: resolveBrowserExecutable('auto'), headless: true, args: ['--disable-gpu'] });
const AT = '2026-12-27T02:30:00.000Z';
try {
  for (const mobile of [true, false]) {
    // A browser on US Eastern time, for a reader in Shanghai.
    const context = await browser.newContext({ viewport: mobile ? { width: 375, height: 812 } : { width: 1366, height: 850 }, isMobile: mobile, hasTouch: mobile, timezoneId: 'America/New_York' });
    const page = await context.newPage(), errors: string[] = [], sent: Array<[string, any]> = [], name = mobile ? 'phone' : 'desktop';
    page.setDefaultTimeout(6000);
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    let settings: any = { theme: 'system', historyDays: 7, uiLanguage: mobile ? 'zh-CN' : 'en', uiTimezone: '', systemTimezone: 'America/New_York', profiles: [] }, length: any = { whole: 1566 };
    const task = { id: 'a1b2c3d4', name: 'Morning check', status: 'done', client: { kind: 'codex', label: 'Codex' }, startedAt: AT, endedAt: AT, lastActivityAt: AT, sites: [], stats: { actions: 1, failed: 0, tokensEst: 1, secondsSaved: 1 }, thumbnails: [], steps: [{ at: AT, what: 'Opened', status: 'success' }] };
    await page.route('**/*', async route => {
      const request = route.request(), path = new URL(request.url()).pathname, body = request.method() === 'POST' ? request.postDataJSON() : undefined;
      if (body && !path.startsWith('/api/ui-behavior')) sent.push([path, body]);
      if (path === '/home') return route.fulfill({ contentType: 'text/html', body: consoleHtml(settings.uiLanguage, { timezone: settings.uiTimezone || undefined }) });
      if (path.startsWith('/assets/')) return route.fulfill(shellAsset(path));
      if (path === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': connected\n\n' });
      if (path === '/api/settings') { if (body) settings = { ...settings, ...body }; return route.fulfill({ json: { ok: true, ...settings } }); }
      if (path === '/api/clients') return route.fulfill({ json: { mcp: 'http://127.0.0.1:9510/mcp', clients: [{ kind: 'codex', label: 'Codex', installed: true, connected: true, lastSeen: AT }] } });
      if (path === '/api/clients/install-skills') {
        if (body) length = { whole: 1566, ...(body.words === 'all' ? {} : { words: body.words }) };
        return route.fulfill({ json: body ? { ok: true, clients: [{ client: 'codex', label: 'Codex', path: 'C:\\Users\\me\\.agents\\skills\\waymark-browser\\SKILL.md', status: 'updated' }] } : length });
      }
      if (path === '/api/tasks/a1b2c3d4') return route.fulfill({ json: task });
      if (path === '/api/notifications' || path === '/api/state') return route.fulfill({ contentType: 'application/json', body: 'null' });
      return route.fulfill({ json: path === '/api/human-help' ? [] : {} });
    });
    const fits = async () => assert.deepEqual(await page.evaluate(() => {
      const wide = document.documentElement.scrollWidth > innerWidth + 1, box = document.querySelector('#layer:not([hidden]) .dialog')?.getBoundingClientRect();
      return { wide, out: Boolean(box && (box.left < -1 || box.right > innerWidth + 1 || box.top < -1)) };
    }), { wide: false, out: false }, name);

    await page.goto('http://waymark.test/home#/settings?section=general&setting=timezone');
    const zone = page.locator('#timezone'), said = page.locator('[data-setting=timezone] .set-also');
    await zone.waitFor();
    assert.equal(await zone.inputValue(), '');
    assert.match(await said.innerText(), /America\/New_York/);
    await zone.scrollIntoViewIfNeeded();
    if (mobile) assert.ok((await zone.boundingBox())!.height >= 40, 'high enough for a finger');
    await Promise.all([page.waitForEvent('load'), zone.selectOption('Asia/Shanghai')]);
    assert.deepEqual(sent.at(-1), ['/api/settings', { uiTimezone: 'Asia/Shanghai' }]);
    await said.filter({ hasText: 'Asia/Shanghai' }).waitFor();
    assert.equal(await page.evaluate(() => (window as any).WaymarkI18n.zone()), 'Asia/Shanghai');
    assert.match(await page.evaluate(at => (window as any).WaymarkI18n.at(at, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }), AT), /10:30/, 'the clock of Shanghai, not that of this browser');
    await zone.scrollIntoViewIfNeeded();
    await fits();
    await page.screenshot({ path: join(output, `reader-zone-${name}.png`) });

    await page.goto('http://waymark.test/home#/agents');
    await page.locator('[data-act=install-skills]').click();
    const words = page.locator('#skill-words');
    await words.waitFor();
    assert.equal(await words.inputValue(), '', 'no limit, as long as nobody says one');
    await fits();
    await page.screenshot({ path: join(output, `skill-length-${name}.png`) });
    await words.fill('700');
    await page.locator('#layer .btn.primary').click();
    await page.locator('.nt-skills').waitFor();
    assert.deepEqual(sent.at(-1), ['/api/clients/install-skills', { words: 700 }]);
    await page.locator('#layer .btn.primary').click();
    await page.locator('[data-act=install-skills]').click();
    assert.equal(await words.inputValue(), '700', 'the length that was chosen');
    await words.fill('');
    await page.locator('#layer .btn.primary').click();
    await page.locator('.nt-skills').waitFor();
    assert.deepEqual(sent.at(-1), ['/api/clients/install-skills', { words: 'all' }]);
    await page.locator('#layer .btn.primary').click();
    await page.locator('[data-act=install-skills]').click();
    const count = sent.length;
    await page.locator('#layer .btn').first().click();
    assert.equal(sent.length, count, 'cancel sends nothing');
    assert.deepEqual(errors, []);
    await context.close();
  }
  console.log('Reader clock and skill length: PASS');
} finally { await browser.close(); }
