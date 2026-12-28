import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import type { RecipeDriver, RecipePage } from '../src/ecosystem/recipes/driver.js';
import { RecipeRunner } from '../src/ecosystem/recipes/runner.js';
import { runtimeDriver } from '../src/ecosystem/recipes/runtimeDriver.js';
import { existingRecipes } from '../src/ecosystem/recipes/service.js';
import { consoleLook } from './fixtures/consoleLook.js';
import { sharedSite } from './fixtures/sharedSite.js';
import { CreatorSites, TEN } from './fixtures/recipes/creatorSites.js';
import { StudioBackOffice } from './fixtures/recipes/studioBackOffice.js';
import { waymarkHarness } from './fixtures/waymarkServer.js';

// #94: the automations page with real runs (the offline back office of tests/fixtures/recipes), on a phone and on a
// desktop, in both languages. Nothing runs out of the window, nothing a finger hits is too small, no script fails, in
// English no Chinese is left, and a newcomer gets from the list to a run without reading anything else.
const out = process.env.WAYMARK_E2E_SHOTS ?? join(tmpdir(), 'waymark-recipes-console');
mkdirSync(out, { recursive: true });
const folder = mkdtempSync(join(tmpdir(), 'wm-recipe-pkgs-'));
for (const name of ['studio-publish', 'studio-pack']) {
  mkdirSync(join(folder, name), { recursive: true });
  copyFileSync(new URL(`fixtures/recipes/${name}.waymark.json`, import.meta.url), join(folder, name, 'waymark-package.json'));
}
const { site } = sharedSite();
let locked = true;
const captcha = '<body><title>Notices</title><h1>Human verification</h1><form><p>Type what the picture shows</p><img alt="captcha" width="160" height="60" src="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%22160%22 height=%2260%22%3E%3Ctext x=%2220%22 y=%2240%22 font-size=%2230%22%3Ek7Qx%3C/text%3E%3C/svg%3E"><input name="captcha" placeholder="captcha"><button>Go on</button></form></body>';
const h = await waymarkHarness(request => locked && request.url.startsWith('/notices') ? { html: captcha } : site(request), config => { config.ecosystem = { ...config.ecosystem, plazaFolders: [folder] }; });
await h.api('/api/recipes');
const recipes = existingRecipes(h.runtime);
assert.ok(recipes, 'the server made the recipe service');
const office = new StudioBackOffice();
let slow = 0;
/** The back office answers each act after `slow` ms, so a run can be seen while it goes on. */
const slowed = (driver: RecipeDriver): RecipeDriver => ({ ...driver, open: async profile => {
  const page = await driver.open(profile);
  return new Proxy(page, { get: (target, key: keyof RecipePage) => key === 'act' ? async (...args: Parameters<RecipePage['act']>) => { await new Promise(done => setTimeout(done, slow)); return target.act(...args); } : typeof target[key] === 'function' ? (target[key] as Function).bind(target) : target[key] });
} });
recipes.runner = new RecipeRunner(recipes.journal, slowed(office.driver()), id => recipes.plaza.sitePack(id));
recipes.pause = () => 0;
const ok = async (path: string, body?: unknown) => { const { status, body: answer } = await h.api(path, body); assert.ok(status < 300, `${path}: ${JSON.stringify(answer)}`); return answer; };
await ok('/api/plaza/packages/site.studio.example/install', { grant: ['origin:https://studio.example'] });
await ok('/api/recipes/studio.publish-video/install', {});
const inputs = { video: '/uploads/coast.mp4', title: 'Three days on the coast', intro: 'Ferries, rain and one sunny afternoon.', tags: ['travel', 'coast'], collection: 'Trips', coverH: '/uploads/h.jpg', coverV: '/uploads/v.jpg', chapters: [{ at: 0, title: 'Arrival' }, { at: 95, title: 'The ferry' }] };
const settle = async (run: string) => { for (let i = 0; i < 200; i++) { const r = (await h.api(`/api/recipes/runs/${run}`)).body; if (r?.status && r.status !== 'running') return r; await new Promise(done => setTimeout(done, 50)); } throw new Error(`${run} still running`); };
const first = await ok('/api/recipes/studio.publish-video/run', { inputs });
await settle(first.run);
const stopped = await ok('/api/recipes/studio.publish-video/run', { inputs: { ...inputs, title: 'Winter market in Lyon', chapters: [] } });
await ok(`/api/recipes/runs/${stopped.run}/stop`, {});
await settle(stopped.run);
// The built-in creator tracker (#139) against the two offline sites: one creator renamed, so its receipt names a miss.
const sites = new CreatorSites(TEN);
sites.renamed.set('102', 'A new name');
const studio = recipes.runner;
recipes.runner = new RecipeRunner(recipes.journal, sites.driver(), id => recipes.plaza.sitePack(id));
await ok('/api/recipes/creators.works-tracker/install', {});
const tracked = await ok('/api/recipes/creators.works-tracker/run', { inputs: { creators: TEN } });
await settle(tracked.run);
recipes.runner = studio;
// A reading in a real tab of its own, of a site that asks for a person first.
mkdirSync(join(folder, 'notices'));
writeFileSync(join(folder, 'notices', 'waymark-package.json'), JSON.stringify({ kind: 'automation', id: 'studio.notices', name: 'Read the notices', version: '1.0.0', description: 'Reads what the site has to say.', automation: { format: 'recipe', effects: 'read', recipe: {
  origins: [h.base], inputs: { type: 'object', properties: { about: { type: 'string', title: 'About' } } }, phases: [{ name: 'read', title: 'Read', effect: 'read', steps: [{ kind: 'navigate', url: `${h.base}/notices/{{inputs.about}}` }] }], receipt: { fields: [], screenshots: 'none' } } } }));
await ok('/api/recipes/studio.notices/install', {});
const asksForPerson = async (about: string) => {
  locked = true;
  recipes.runner = new RecipeRunner(recipes.journal, runtimeDriver(h.runtime), id => recipes.plaza.sitePack(id));
  const run = await settle((await ok('/api/recipes/studio.notices/run', { inputs: { about } })).run);
  recipes.runner = studio;
  assert.equal(h.runtime.pageLocation(run.stands?.page).origin, h.base, `${run.status} ${run.error?.message}: its tab is open`);
  return run as { run: string; stands: { page: number } };
};
const browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') });
const problems: string[] = [];

const look = consoleLook(out, problems);

for (const language of ['zh-CN', 'en'] as const) {
  h.config.uiLanguage = language;
  for (const phone of [true, false]) {
    const tag = `${language}-${phone ? 'phone' : 'desktop'}`;
    const page = await browser.newPage({ viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 }, isMobile: phone, hasTouch: phone, locale: language });
    await page.addInitScript('globalThis.__name = value => value');
    page.on('pageerror', error => problems.push(`${tag}: ${error.message}`));
    const stands = await asksForPerson(tag);
    await page.goto(`${h.waymark}/home#/automations`);
    await page.waitForSelector('.rc-card');
    await look(page, `${tag}-automations`, language === 'en', phone);
    // Where a captcha stands, one press leads to that page: its picture, where there is no window.
    await page.locator(`.rc-run[data-run="${stands.run}"] [data-rc="stands"]`).click();
    await page.waitForURL(`**/copilot/${stands.stands.page}?**`).catch(() => problems.push(`${tag}: from the run to its page: ${page.url()}`));
    await page.goBack();
    await page.waitForSelector('.rc-card');
    if (tag === 'zh-CN-desktop') {
      // Nothing runs: the page looks again after 15 seconds and stays as it is. What somebody else begins shows by itself, and is followed closely.
      const asked: number[] = [], begun = Date.now();
      page.on('request', request => { if (/\/api\/recipes\?/.test(request.url())) asked.push(Date.now() - begun); });
      await page.evaluate(() => { document.querySelector<HTMLElement>('.rc')!.dataset.same = 'yes'; });
      await page.waitForTimeout(17_000);
      if (asked.length !== 1 || !await page.locator('.rc[data-same="yes"]').count()) problems.push(`${tag}: with nothing new the page asked at ${asked.join(', ')} ms, and was painted anew: ${!await page.locator('.rc[data-same="yes"]').count()}`);
      slow = 1500;
      const other = await ok('/api/recipes/studio.publish-video/run', { inputs: { ...inputs, title: 'Begun by somebody else' } });
      await page.waitForSelector('.rc-now', { timeout: 17_000 }).catch(() => problems.push(`${tag}: a run that somebody else began is not seen`));
      asked.length = 0;
      await page.waitForTimeout(4000);
      if (asked.length < 2) problems.push(`${tag}: a run under way is looked at ${asked.length} times in 4 seconds`);
      slow = 0;
      await ok(`/api/recipes/runs/${other.run}/stop`, {});
      await settle(other.run);
      await page.waitForFunction(() => !document.querySelector('.rc-now'), undefined, { timeout: 15_000 });
    }
    // The tracker's form: a list of rows, the site chosen from the ones its packs cover.
    await page.locator('[data-rc="run"][data-id="creators.works-tracker"]').click();
    await page.waitForSelector('.rc-list');
    await page.locator('[data-rc-add]').click();
    await page.locator('[data-rc-add]').click();
    await look(page, `${tag}-automations-tracker-form`, language === 'en', phone);
    // Opened a second time, one click still adds one row; and rows from a spreadsheet fill the list, whatever the order of its columns.
    await page.locator('.dialog .acts .btn:not(.primary)').click();
    await page.locator('[data-rc="run"][data-id="creators.works-tracker"]').click();
    await page.waitForSelector('.rc-list');
    await page.locator('[data-rc-add]').click();
    const rows = () => page.evaluate(() => [...document.querySelectorAll('.rc-rows .rc-row')].map(row => [...row.querySelectorAll<HTMLInputElement>('[data-sub]')].map(cell => cell.value).join('|')));
    if ((await rows()).length !== 2) problems.push(`${tag}: one click made ${(await rows()).length} rows of 2`);
    await page.locator('.rc-rows [data-sub="site"]').first().evaluate((cell, text) => { const clipboardData = new DataTransfer(); clipboardData.setData('text/plain', text); cell.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true })); }, `${language === 'en' ? 'Name' : '名字'}\tcreatorId\tsite\nAnna\t101\tdouyin.com\nBen\t102\tBilibili.com\nCara\t103\tnowhere.example\n`);
    const pasted = await rows();
    if (JSON.stringify(pasted) !== JSON.stringify(['douyin.com|101|Anna|', 'bilibili.com|102|Ben|', '|103|Cara|'])) problems.push(`${tag}: pasted rows are ${JSON.stringify(pasted)}`);
    if (language === 'zh-CN' && !(await page.locator('.dialog').innerText()).includes('追踪创作者新作品')) problems.push(`${tag}: the built-in recipe speaks English`);
    await page.locator('.dialog .acts .btn:not(.primary)').click();
    // Runs that are not among the newest are a press away.
    const receiptOf = async (run: string) => { const button = page.locator(`.rc-run[data-run="${run}"] [data-rc="receipt"]`); if (!await button.isVisible()) await page.locator('.rc-older summary').click(); await button.click(); };
    await receiptOf(tracked.run);
    await page.waitForSelector('.rc-dl');
    await look(page, `${tag}-automations-tracker-receipt`, language === 'en', phone);
    await page.locator('.dialog .acts .btn').click();
    // A newcomer: Run… opens the form drawn from the inputs; the receipt of a run says what happened.
    await page.locator('[data-rc="run"][data-id="studio.publish-video"]').click();
    await page.waitForSelector('.rc-form');
    await look(page, `${tag}-automations-form`, language === 'en', phone);
    await page.fill('[data-field="video"]', '/uploads/lyon.mp4');
    await page.fill('[data-field="title"]', `Winter market (${tag})`);
    slow = 700;
    await page.locator('.dialog .btn.primary').click();
    await page.waitForSelector('.rc-now');
    await look(page, `${tag}-automations-running`, language === 'en', phone);
    await page.locator('.rc-run [data-rc="stop"]').first().click();
    slow = 0;
    await page.waitForFunction(() => !document.querySelector('.rc-now'), undefined, { timeout: 15_000 });
    await receiptOf(first.run);
    await page.waitForSelector('.rc-dl');
    await look(page, `${tag}-automations-receipt`, language === 'en', phone);
    await page.keyboard.press('Escape');
    await page.close();
  }
}
await browser.close();
console.log(problems.length ? `PROBLEMS\n${problems.join('\n')}` : 'Every automations view fits');
console.log(out);
await Promise.race([h.close(), new Promise(done => setTimeout(done, 5000))]);
process.exit(problems.length ? 1 : 0);
