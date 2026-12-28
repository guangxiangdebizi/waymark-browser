import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { sharedSite } from './fixtures/sharedSite.js';
import { waymarkHarness } from './fixtures/waymarkServer.js';

// #123 in the console, on a phone and on a desktop, in Chinese and English, with fourteen accounts in every state sync
// knows: nothing runs out of the window or over something else, and a finger can hit everything. One account is turned
// on for real, by hand, against the server; the states of the others are what a server with several computers answers.
process.env.WAYMARK_KEY_BACKEND = 'file';
const out = process.env.WAYMARK_E2E_SHOTS ?? join(tmpdir(), 'waymark-sync-console'), cloud = mkdtempSync(join(tmpdir(), 'waymark-sync-cloud-'));
mkdirSync(out, { recursive: true });
const { site } = sharedSite(), h = await waymarkHarness(site), problems: string[] = [];
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const versions = (...computers: string[]) => computers.map((computer, n) => ({ id: `${n}a3f${n}09c4e1b7`.slice(0, 12), computer, at: ago(35 + n * 190), files: 40 + n, bytes: 7_340_032 - n * 400_000, ...(n < 2 ? { newest: true } : {}), ...(n === 1 ? { here: true } : {}), ...(n === 4 ? { aside: true } : {}) }));
const STATES: Array<[name: string, label: string, status: Record<string, unknown> | undefined]> = [
  ['shop-de', 'Shop Germany', { state: 'synced', at: ago(35), versions: versions('DESKTOP-7QK2', 'LAPTOP-ANNA', 'LAPTOP-ANNA', 'DESKTOP-7QK2').map((version, n) => ({ ...version, newest: n === 0 || undefined, here: n === 0 || undefined })) }],
  ['shop-fr', 'Shop France', { state: 'in-use', computer: 'LAPTOP-ANNA', since: ago(95) }],
  ['press', 'Press office', { state: 'conflict', needsPerson: true, versions: versions('DESKTOP-7QK2', 'LAPTOP-ANNA', 'LAPTOP-ANNA') }],
  ['shop-with-a-rather-long-name', '', { state: 'ask', needsPerson: true, computer: 'server-in-the-basement.home.example', since: ago(400), reasons: [{ reason: 'other-system', detail: { from: 'server-in-the-basement.home.example', system: 'Linux' } }, { reason: 'proxy', detail: { from: 'server-in-the-basement.home.example' } }] }],
  ['research', '', { state: 'review', needsPerson: true, since: ago(12), versions: versions('DESKTOP-7QK2', 'LAPTOP-ANNA') }],
  ['news-1', 'News 1', { state: 'open', since: ago(5) }], ['news-2', 'News 2', { state: 'overlap', needsPerson: true, computer: 'LAPTOP-ANNA', since: ago(20) }],
  ['news-3', 'News 3', { state: 'arriving' }], ['news-4', 'News 4', { state: 'offline', cause: 'sign-in' }],
  ['news-5', 'News 5', { state: 'unsent' }], ['news-6', 'News 6', { state: 'newer', computer: 'LAPTOP-ANNA', since: ago(3) }],
  ['news-7', 'News 7', { state: 'review-there', needsPerson: true, computer: 'LAPTOP-ANNA', since: ago(600) }], ['plain-1', 'Not in sync', undefined], ['plain-2', 'Turned on by hand', undefined]
];
for (const [name, label] of STATES) { const { status, body } = await h.api('/api/profiles', { name }); assert.ok(status < 300, JSON.stringify(body)); if (label) await fetch(`${h.waymark}/api/profiles/${name}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ label }) }); }
const where = 'C:\\Users\\Anna Example\\OneDrive - Example Trading GmbH\\Waymark accounts';
const answer = { computer: 'DESKTOP-7QK2', chooser: true, storage: 'sync.storage.folder', storages: [], places: [{ id: 'one', where, storage: 'sync.storage.folder', profiles: [], ready: true }], profiles: STATES.flatMap(([profile, , status]) => status ? [{ profile, where, place: 'one', text: '', ...status }] : []) };

const browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') });
async function look(page: Page, name: string, english: boolean, phone: boolean) {
  await page.waitForTimeout(250);
  await page.screenshot({ path: join(out, `${name}.png`) });
  const seen = await page.evaluate(({ phone }) => {
    const layer = document.querySelector('#layer') as HTMLElement, root = layer.hidden ? document.body : layer;
    const shown = (el: Element) => (el as HTMLElement).checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    const name = (el: Element) => `${el.localName}.${el.className} "${(el.textContent ?? '').trim().slice(0, 30)}"`;
    const wide = [...root.querySelectorAll('*')].filter(el => shown(el) && !el.closest('svg,.sr-only') && el.getBoundingClientRect().right > innerWidth + 1).map(name);
    const small = !phone ? [] : [...root.querySelectorAll('button,select,input:not([type=checkbox]):not([type=radio]),label:has(input[type=radio]),summary')].filter(shown).filter(el => { const r = el.getBoundingClientRect(); return r.height < 43.5 || r.width < 43.5; }).map(el => `${name(el)} ${Math.round(el.getBoundingClientRect().width)}x${Math.round(el.getBoundingClientRect().height)}`);
    // What stands side by side or below each other must not lie on each other.
    const parts = [...root.querySelectorAll('.wl-pane-body>*,.sy-line>*,.nt-row>*,.sy-version>*,.sy-box>*,.nw-form>*')].filter(shown), over: string[] = [];
    for (const el of parts) for (const next of el.parentElement!.children) { if (next === el || !shown(next)) continue; const a = el.getBoundingClientRect(), b = next.getBoundingClientRect(); if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1.5 && !el.matches('.sy-line .sy-do') && !next.matches('.sy-line .sy-do')) over.push(`${name(el)} / ${name(next)}`); }
    const cut = [...root.querySelectorAll('.sy-line span,.sy-box p,.sy-facts dd,.sy-version b,.btn')].filter(shown).filter(el => el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).display !== 'inline').map(name);
    return { wide: [...new Set(wide)].slice(0, 5), small: [...new Set(small)].slice(0, 8), over: over.slice(0, 5), cut: cut.slice(0, 5), text: (root as HTMLElement).innerText };
  }, { phone });
  for (const [what, found] of Object.entries({ 'runs out of the window': seen.wide, 'too small for a finger': seen.small, 'lies on something': seen.over, 'is cut off': seen.cut })) if (found.length) problems.push(`${name}: ${what}: ${found.join('; ')}`);
  if (english && /[\u4e00-\u9fff]/.test(seen.text)) problems.push(`${name}: Chinese in English: ${seen.text.split('\n').filter(line => /[\u4e00-\u9fff]/.test(line)).slice(0, 4).join(' | ')}`);
}

for (const language of ['zh-CN', 'en'] as const) {
  h.config.uiLanguage = language;
  for (const phone of [true, false]) {
    const page = await browser.newPage({ viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 }, isMobile: phone, hasTouch: phone, locale: language });
    const at = `${language}-${phone ? 'phone' : 'desktop'}`, close = () => page.keyboard.press('Escape');
    await page.addInitScript('globalThis.__name = value => value');
    page.on('pageerror', error => problems.push(`${at}: ${error.message}`));
    let real = false;
    await page.route(/\/api\/sync(\?|$)/, route => real ? route.continue() : route.fulfill({ json: answer }));
    await page.route('**/api/sync/offered', route => route.fulfill({ json: { profiles: STATES.slice(0, 6).map(([profile], n) => ({ profile, computer: 'LAPTOP-ANNA', at: ago(60 * n + 9), synced: n % 2 === 0, here: true })) } }));
    const show = async (name: string) => {
      if (await page.locator(`[data-row="${name}"].on`).count()) return;
      if (phone && await page.locator('.wl-pane').isVisible()) await page.locator('.wl-pane [data-shut]').click();
      await page.locator(`[data-open="${name}"]`).click();
    };
    const menu = async (name: string) => { await show(name); await page.locator('.wl-pane [data-do=more]').click(); await page.locator('.menu button', { hasText: /^\s*(保持同步|同步|Keep in sync|Sync)\s*$/ }).click(); await page.locator('#layer .dialog').waitFor(); };
    await page.goto(`${h.waymark}/home#/network`);
    await page.locator('.wl-table [data-row]').first().waitFor();
    await look(page, `${at}-accounts`, language === 'en', phone);
    await show('research');
    await page.locator('.wl-pane .sy-line').waitFor();
    await look(page, `${at}-accounts-more`, language === 'en', phone);
    await show('press');
    await page.locator('.wl-pane [data-do=more]').click();
    await look(page, `${at}-menu`, language === 'en', phone);
    await close();
    for (const name of ['shop-de', 'shop-fr', 'press', 'shop-with-a-rather-long-name', 'research', 'news-4']) { await menu(name); await look(page, `${at}-${name}`, language === 'en', phone); await close(); }
    await menu('plain-1');
    await look(page, `${at}-turn-on-known`, language === 'en', phone);
    await page.locator('.sy-places label').last().click();
    await look(page, `${at}-turn-on-folder`, language === 'en', phone);
    await page.locator('#sy-kind').selectOption('s3');
    await look(page, `${at}-turn-on-s3`, language === 'en', phone);
    await close();
    await page.evaluate(() => { location.hash = '#/settings?section=storage'; });
    await page.locator('#sync-card').waitFor();
    await page.locator('#sync-card').scrollIntoViewIfNeeded();
    await look(page, `${at}-settings`, language === 'en', phone);
    await page.locator('[data-sy-set=get]').click();
    await page.locator('#sy-get .btn.primary').click();
    await page.locator('#sy-found .sy-version').first().waitFor();
    await look(page, `${at}-settings-get`, language === 'en', phone);
    await close();
    if (language === 'zh-CN' && !phone) {
      // By hand, against the server: a short passphrase, two that differ, and then the real one.
      real = true;
      await page.evaluate(() => { location.hash = '#/network'; });
      await page.locator('[data-row="plain-2"]').waitFor();
      await menu('plain-2');
      const submit = page.locator('#sy-on .btn.primary'), say = page.locator('#sy-err');
      await page.locator('#sy-folder').fill(cloud); await page.locator('#sy-pass').fill('short'); await submit.click();
      assert.match(await say.innerText(), /至少要 12 个字/);
      await page.locator('#sy-pass').fill('correct horse battery'); await page.locator('#sy-again').fill('correct horse batter'); await submit.click();
      assert.match(await say.innerText(), /不一样/);
      await page.locator('#sy-again').fill('correct horse battery'); await submit.click();
      await page.locator('.wl-pane .sy-line').waitFor();
      assert.match(await page.locator('.wl-pane .sy-line').innerText(), /已同步/);
      await menu('plain-2');
      await page.locator('[data-sy=off]').click();
      await page.locator('.wl-pane .sy-line').waitFor({ state: 'detached' });
    }
    await page.close();
  }
}
await browser.close();
console.log(problems.length ? `PROBLEMS\n${problems.join('\n')}` : 'Everything fits');
console.log(out);
await Promise.race([h.close(), new Promise(done => setTimeout(done, 5000))]);
process.exit(problems.length ? 1 : 0);
