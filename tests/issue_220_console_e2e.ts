// #220 and the hosts that go around a proxy, in a real browser: the settings, the form of a schedule, a run whose files
// went, and the lists on the pages Proxies and Accounts. Pictures go to WAYMARK_SHOTS, or to a temporary folder.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { createNetworkPool } from '../src/browser/network/runtime.js';
import { runtimeStateOf } from '../src/browser/session/profileCookieJar.js';
import type { RuntimeState } from '../src/browser/session/RuntimeState.js';
import { breakerFor } from '../src/ecosystem/CircuitBreaker.js';
import { PluginRuntime } from '../src/ecosystem/PluginRuntime.js';
import { accessServer } from './fixtures/accessServer.js';
import { removeDir } from './fixtures/removeDir.js';

const output = process.env.WAYMARK_SHOTS || mkdtempSync(join(tmpdir(), 'waymark-220-ui-'));
mkdirSync(output, { recursive: true });
console.log(output);
const dir = mkdtempSync(join(tmpdir(), 'wm-220-ui-'));
const s = await accessServer({ access: 'legacy-loopback' });
// A pool without nodes, as every Waymark has one, and a window that takes new settings; the pretend browser of this server comes without.
const pool = createNetworkPool(s.config, () => undefined);
Object.assign(runtimeStateOf<RuntimeState>(s.runtime)!.driver!, { poolControl: () => pool, reconfigureProfile: async () => undefined });
const browser = await chromium.launch({ channel: process.env.WAYMARK_TEST_CHANNEL || 'chrome', headless: true, args: ['--disable-gpu'] });
try {
  writeFileSync(join(dir, 'daily.mjs'), `export async function run(ctx) { const { writeFileSync } = await import('node:fs'); const { join } = await import('node:path'); writeFileSync(join(ctx.folder, '日报.html'), '<p>x</p>'); return { summary: '17 个商品，5 个降价。', blocks: [{ type: 'file', title: '日报', path: '日报.html' }] }; }\n`);
  writeFileSync(join(dir, 'daily.json'), JSON.stringify({ id: 'daily', version: '1.0.0', module: './daily.mjs' }));
  s.config.ecosystem = { pluginsDir: dir, trustedModules: [] };
  const eco = new PluginRuntime(s.runtime, new ChallengeBroker(s.runtime, s.config, createLocalCapabilities(s.config)), breakerFor(s.audit));
  s.config.ecosystem.trustedModules!.push((await eco.load('daily')).module!.sha256);
  const plan = (name: string, more: object) => ({ name, enabled: true, time: '09:00', timezone: 'Asia/Shanghai', days: [1, 2, 3, 4, 5, 6, 7], ...more });
  const created = await s.send('/api/schedules', { body: plan('每日监价', { module: 'daily' }) }), daily = created.body.id as string;
  assert.ok(daily, created.text);
  assert.equal((await s.send(`/api/schedules/${daily}/run`, { body: {} })).status, 200);
  for (;;) { const { runs } = (await s.send(`/api/schedules/${daily}/runs`)).body; if (runs[0] && runs[0].status !== 'running') break; await new Promise(done => setTimeout(done, 50)); }
  const items = Array.from({ length: 700 }, (_, n) => ({ name: `频道 ${n + 1}`, url: `https://news.example/channel/${n + 1}` }));
  const list = (await s.send('/api/schedules', { body: plan('七百个频道', { items, visits: 90, maxAgeDays: 600, interval: { every: 60, unit: 'days', anchor: '2026-12-01T00:00:00.000Z' } }) }));
  assert.equal(list.status, 200, list.text);

  for (const [name, options] of [['phone', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }], ['desktop', { viewport: { width: 1440, height: 900 } }]] as const) for (const language of ['zh-CN', 'en'] as const) {
    assert.equal((await s.send('/api/settings', { body: { uiLanguage: language, schedules: { pagesAtOnce: 2, resultRetentionDays: 0 } } })).status, 200);
    assert.equal((await s.send('/api/network', { body: { action: 'settings', directHosts: [] } })).status, 200);
    const context = await browser.newContext({ ...options, locale: language }), tab = await context.newPage(), errors: string[] = [];
    await tab.addInitScript('globalThis.__name = value => value'); // esbuild names functions with it
    tab.on('pageerror', error => errors.push(error.message));
    const shot = async (what: string) => { await tab.locator('.toast').waitFor({ state: 'hidden' }); await tab.waitForTimeout(200); await fits(tab, `${name} ${language} ${what}`); await tab.screenshot({ path: join(output, `${name}-${language}-${what}.png`) }); };
    const saved = async () => (await s.send('/api/settings')).body, press = (selector: string) => name === 'phone' ? tab.locator(selector).first().tap() : tab.locator(selector).first().click();

    // How many pages are read at once.
    await tab.goto(`${s.base}/home#/settings?section=tabs`);
    assert.equal(await tab.evaluate(() => matchMedia('(pointer:coarse) and (hover:none)').matches), name === 'phone');
    const pages = tab.locator('#pages-at-once');
    await pages.waitFor();
    await pages.fill('0');
    await pages.blur();
    assert.equal((await saved()).schedules.pagesAtOnce, 2, 'none at all is not a number of pages');
    await pages.fill('24');
    await pages.blur();
    await tab.locator('.toast').waitFor();
    assert.equal((await saved()).schedules.pagesAtOnce, 24, 'the owner may ask for as many as this computer bears');
    await pages.evaluate(el => el.scrollIntoView({ block: 'center' }));
    await shot('settings-pages');

    // How long the files of runs stay.
    await tab.goto(`${s.base}/home#/settings?section=storage`);
    const days = tab.locator('#result-days');
    await days.waitFor();
    assert.equal(await days.inputValue(), '0', 'they stay unless somebody says otherwise');
    await days.selectOption('90');
    await tab.waitForFunction(async () => (await (await fetch('/api/settings')).json()).schedules.resultRetentionDays === 90);
    await days.evaluate(el => el.scrollIntoView({ block: 'center' }));
    await shot('settings-files');

    // A list of 700 pages, 90 a round, every 60 days: the form takes it back as it is.
    await tab.goto(`${s.base}/home#/schedules?open=${encodeURIComponent(list.body.id)}`);
    await tab.locator('[data-do=edit]').first().waitFor();
    await press('[data-do=edit]');
    const form = tab.locator('form.sc-form');
    await form.locator('[name=items]').waitFor();
    assert.equal((await form.locator('[name=items]').inputValue()).split('\n').length, 700);
    assert.equal(await form.evaluate((el: HTMLFormElement) => el.checkValidity()), true, 'no field has a ceiling of its own');
    const limit = form.locator('[name=limitMinutes]:visible');
    await limit.fill('400');
    await limit.scrollIntoViewIfNeeded();
    await shot('form-list');
    await form.evaluate((el: HTMLFormElement) => el.requestSubmit());
    await form.waitFor({ state: 'detached' });
    const back = (await s.send('/api/schedules')).body.items.find((item: { id: string }) => item.id === list.body.id);
    assert.deepEqual([back.limitMinutes, back.visits, back.maxAgeDays, back.interval.every, back.items.length], [400, 90, 600, 60, 700]);

    // A run whose files went says so. The files themselves go in tests/issue_220_retention.test.ts; here it is the words.
    await tab.route(/\/api\/schedules\/[^/]+\/runs/, async route => { const response = await route.fetch(), body = await response.json(); for (const run of body.runs) run.cleared = { at: '2026-12-24T03:00:00.000Z', days: 90 }; await route.fulfill({ json: body }); });
    await tab.goto(`${s.base}/home#/schedules?open=${encodeURIComponent(daily)}`);
    await tab.locator('[data-do=runs]').first().waitFor();
    await press('[data-do=runs]');
    await tab.locator('.sc-log').waitFor();
    assert.match(await tab.locator('.sc-log').innerText(), language === 'en' ? /90 days/ : /超过 90 天/);
    assert.equal(await tab.locator('.sc-log .sc-file a').count(), 0, 'nothing to open that is no longer there');
    await shot('cleared');
    await tab.unroute(/\/api\/schedules\/[^/]+\/runs/);
    await tab.keyboard.press('Escape');

    // Hosts that go around the proxy: for all accounts, and for one.
    await tab.goto(`${s.base}/home#/proxies`);
    await tab.locator('[data-do=direct]').waitFor();
    await shot('proxies-none');
    await press('[data-do=direct]');
    const area = tab.locator('#nw-direct textarea');
    await area.fill('https://git.example.com/x');
    await press('#nw-direct .btn.primary');
    await tab.locator('#nw-err:visible').waitFor();
    assert.match(await tab.locator('#nw-err').innerText(), language === 'en' ? /“https:\/\/git\.example\.com\/x” is neither/ : /“https:\/\/git\.example\.com\/x”不是网站名/);
    assert.equal(await area.inputValue(), 'https://git.example.com/x', 'what was typed stays');
    await shot('direct-refused');
    await area.fill('*.corp.example.com\n10.0.0.0/8，git.example.com a-rather-long-name-of-a-machine.department.subsidiary.example.com');
    await press('#nw-direct .btn.primary');
    await tab.locator('#nw-direct').waitFor({ state: 'detached' });
    assert.deepEqual((await s.send('/api/network')).body.directHosts, ['*.corp.example.com', '10.0.0.0/8', 'git.example.com', 'a-rather-long-name-of-a-machine.department.subsidiary.example.com']);
    await tab.waitForFunction(() => document.querySelector('.nw-feeds')?.textContent?.includes('10.0.0.0/8'));
    await shot('proxies');

    await tab.goto(`${s.base}/home#/network?open=work`);
    await tab.locator('.wl-acts [data-do=more]').first().waitFor();
    await press('.wl-acts [data-do=more]');
    const entry = tab.getByRole('menuitem', { name: language === 'en' ? 'Sites that skip the proxy' : '不走代理的网站' });
    await entry.waitFor();
    await shot('account-menu');
    if (name === 'phone') await entry.tap(); else await entry.click();
    await area.fill('intranet\n192.168.1.0/24');
    await shot('direct-account');
    await press('#nw-direct .btn.primary');
    await tab.waitForFunction(() => !document.querySelector('#nw-direct') || !(document.querySelector('#nw-err') as HTMLElement).hidden);
    assert.equal(await tab.locator('#nw-err').count() && await tab.locator('#nw-err').innerText(), 0);
    assert.deepEqual((await saved()).profiles.find((item: { name: string }) => item.name === 'work').directHosts, ['intranet', '192.168.1.0/24']);
    await tab.waitForFunction(() => document.querySelector('.wl-dl')?.textContent?.includes('192.168.1.0/24'));
    await shot('account');
    assert.equal((await s.send('/api/profiles/work', { method: 'PATCH', body: { directHosts: [] } })).status, 200);
    assert.deepEqual(errors, []);
    await context.close();
    console.log(`${name} ${language} PASS`);
  }
} finally {
  await browser.close();
  await pool.close();
  await s.close();
  removeDir(dir);
}

/** Nothing wider than the screen, nothing cut off, and on a phone nothing too small to touch. */
async function fits(tab: Page, where: string): Promise<void> {
  const wrong = await tab.evaluate(() => {
    const found: string[] = [], name = (el: Element) => `${el.tagName.toLowerCase()}.${el.className} "${(el.textContent ?? '').trim().slice(0, 30)}"`;
    if (document.documentElement.scrollWidth > innerWidth + 1) found.push(`page ${document.documentElement.scrollWidth}`);
    const scrolls = (el: Element): boolean => { for (let at = el.parentElement; at; at = at.parentElement) if (/auto|scroll/.test(getComputedStyle(at).overflowX) && at.scrollWidth > at.clientWidth) return true; return false; };
    for (const el of document.querySelectorAll<HTMLElement>('.setting *,.dialog *,.nw-feeds *,.wl-dl *')) {
      const box = el.getBoundingClientRect();
      if (box.width && box.height && (box.right > innerWidth + 1 || box.left < -1) && !scrolls(el)) found.push(`outside: ${name(el)}`);
    }
    if (matchMedia('(pointer:coarse)').matches) for (const el of document.querySelectorAll<HTMLElement>('.nw-feeds :is(.icon-btn,.btn),#nw-direct .btn,.dialog .acts .btn')) {
      const { width, height } = el.getBoundingClientRect();
      if (width && (height < 43.5 || width < 43.5)) found.push(`small: ${name(el)} ${width}x${height}`);
    }
    return [...new Set(found)].slice(0, 12);
  });
  assert.deepEqual(wrong, [], where);
}
