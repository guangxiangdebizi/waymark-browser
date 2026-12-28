// The switcher between the Waymark instances of this computer (#242) over two real servers, in the console of a wide
// desktop and of a touch phone: what waits there is seen within 5 seconds, a stopped one within 10, and nothing else is.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type BrowserContextOptions, type Page } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { accessServer } from './fixtures/accessServer.js';
import { removeDir } from './fixtures/removeDir.js';

const out = process.env.WAYMARK_E2E_SHOTS ?? join(tmpdir(), 'waymark-instances');
mkdirSync(out, { recursive: true });
const FORMS: Record<string, BrowserContextOptions> = {
  desktop: { viewport: { width: 1440, height: 900 }, locale: 'zh-CN' },
  phone: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-CN' }
};
const browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') });
// Whatever hangs, no server of this script is left running.
setTimeout(() => { console.error('This took too long.', step); process.exit(1); }, 100_000).unref();
let step = '';
const before = process.env.WAYMARK_HOME, waited: Record<string, string> = {};

async function fits(page: Page, name: string): Promise<void> {
  step = name;
  await page.screenshot({ path: join(out, `${name}.png`) });
  const wrong = await page.evaluate(() => [
    ...(document.documentElement.scrollWidth > innerWidth + 1 ? ['the page runs out of the window'] : []),
    ...[...document.querySelectorAll('.menu,.dialog,.in-line,.brand')].filter(el => (el as HTMLElement).checkVisibility()).filter(el => { const box = el.getBoundingClientRect(); return box.left < -1 || box.right > innerWidth + 1 || box.bottom > innerHeight + 1; }).map(el => `${el.className} is cut off`),
    ...(matchMedia('(pointer: coarse)').matches ? [...document.querySelectorAll('.menu button,.dialog button,.in-line button')].filter(el => el.getBoundingClientRect().height < 43.5).map(el => `${el.textContent} is too small for a finger`) : [])
  ]);
  assert.deepEqual(wrong, [], name);
}

for (const [form, options] of Object.entries(FORMS)) {
  const home = mkdtempSync(join(tmpdir(), 'wm-242-e2e-')), hooks = { humanHelp: () => undefined };
  const one = await accessServer(), two = await accessServer({ hooks });
  const [here, there] = [one, two].map(({ base }) => Number(new URL(base).port));
  process.env.WAYMARK_HOME = home;
  let open = true;
  const context = await browser.newContext(options), page = await context.newPage(), errors: string[] = [];
  page.setDefaultTimeout(12_000);
  page.on('pageerror', error => errors.push(error.message));
  const press = async (selector: string) => { if (form === 'phone') await page.locator(selector).tap(); else await page.locator(selector).click(); };
  const list = async () => { if (form === 'phone') { await press('#nav-more'); await page.locator('.menu button', { hasText: '这台电脑上的 Waymark' }).tap(); } else await press('.brand'); await page.locator('.in-menu').waitFor(); };
  const seconds = async (what: string, most: number, work: () => Promise<unknown>) => { const from = Date.now(); await work(); const took = (Date.now() - from) / 1000; waited[`${form}: ${what}`] = `${took.toFixed(1)} s`; assert.ok(took <= most, `${what} took ${took} s`); };
  try {
    for (const { config } of [one, two]) config.uiLanguage = 'zh-CN';
    // One instance: nothing of this is there.
    await page.goto(`${one.base}/home#/`);
    await page.waitForFunction(() => !document.querySelector('#view .skeleton'));
    await page.waitForTimeout(500);
    assert.deepEqual([await page.locator('button.brand').count(), await page.locator('[data-instances]').count(), await page.locator('a.brand').count()], [0, 0, 1]);
    if (form === 'phone') { await press('#nav-more'); assert.equal(await page.locator('.menu button', { hasText: '这台电脑上的' }).count(), 0); await page.keyboard.press('Escape'); }

    for (const port of [here, there]) { mkdirSync(join(home, 'instances', String(port)), { recursive: true }); writeFileSync(join(home, 'instances', String(port), 'config.json'), '{}'); }
    await page.reload();
    await page.waitForFunction(() => document.querySelector('button.brand'));
    await list();
    await fits(page, `unnamed-${form}`);
    // A name for each, given here and known there.
    await press('.menu button:not(.in-row)');
    await page.locator(`.in-names [data-port="${here}"]`).fill('公司账号');
    await page.locator(`.in-names [data-port="${there}"]`).fill('采集');
    await fits(page, `names-${form}`);
    await press('.dialog .primary');
    await page.waitForFunction(() => document.querySelector('.brand b')?.textContent === '公司账号');

    // Something waits in the other one.
    const { value: tab } = await two.call(undefined, 'tabs', { action: 'new', url: 'https://very-private.test/orders' });
    assert.equal((await two.call(undefined, 'request_human_help', { kind: 'other', reason: 'Look at very-private.test', page: tab.id })).error, false);
    await seconds('a question of the other one is seen', 5, () => page.locator('.in-line').waitFor());
    assert.match(await page.locator('.in-line').innerText(), /“采集”里有 1 件事等你/);
    await fits(page, `home-${form}`);
    await list();
    assert.match(await page.locator('.in-menu').innerText(), /1 件等你/);
    await fits(page, `list-${form}`);
    assert.doesNotMatch(await page.content(), /very-private|orders/, 'no address or title of the other one');
    await page.keyboard.press('Escape');

    // The same place there; what is open here the other one does not have.
    await page.goto(`${one.base}/home#/schedules?show=failed`);
    await page.waitForFunction(() => document.querySelector('button.brand .badge') || document.querySelector('#nav-more .badge'));
    await list();
    await press('.in-row:not([aria-current])');
    await page.waitForURL(`${two.base}/home#/schedules`);
    await page.waitForFunction(() => document.querySelector('.brand b')?.textContent === '采集');
    await list();
    await press('.in-row:not([aria-current])');
    await page.waitForURL(`${one.base}/home#/schedules`);
    await page.waitForFunction(() => document.querySelector('.brand b')?.textContent === '公司账号');

    // It stops while the list stands open. Pressing it says so and starts nothing.
    await list();
    open = false;
    await two.close();
    process.env.WAYMARK_HOME = home;
    await seconds('a stopped one is seen', 10, () => page.locator('.in-row.off').waitFor());
    await fits(page, `stopped-${form}`);
    await press('.in-row.off');
    await page.locator('#toast', { hasText: '没在运行' }).waitFor();
    assert.ok(page.url().startsWith(one.base));
    assert.deepEqual(errors, []);
  } catch (error) {
    await page.screenshot({ path: join(out, `failed-${form}.png`) });
    throw error;
  } finally {
    await context.close();
    if (open) await two.close();
    await one.close();
    if (before === undefined) delete process.env.WAYMARK_HOME; else process.env.WAYMARK_HOME = before;
    removeDir(home);
  }
}
await browser.close();
console.log(JSON.stringify(waited));
console.log(`INSTANCES CONSOLE E2E PASS; screenshots in ${out}`);
process.exit(0);
