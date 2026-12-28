// #330: what a person does with the ready-made strategies, on a phone and on a desktop, in Chinese and in English: finds
// one, fills in a line, reads what came, has it looked at every six hours, and changes that. Against made-up sites.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { existingRecipes } from '../src/ecosystem/recipes/service.js';
import { consoleLook } from './fixtures/consoleLook.js';
import { strategySites } from './fixtures/strategySites.js';
import { waymarkHarness } from './fixtures/waymarkServer.js';

const out = process.env.WAYMARK_E2E_SHOTS ?? join(tmpdir(), 'waymark-strategies-console');
mkdirSync(out, { recursive: true });
const { clips, web, folder, state, close } = await strategySites();
const h = await waymarkHarness({ '/': 'home' }, config => { config.ecosystem = { ...config.ecosystem, plazaFolders: [folder] }; });
await h.api('/api/recipes');
existingRecipes(h.runtime)!.pause = () => 0;
assert.equal((await h.api('/api/plaza/packages/site.clips.localhost/install', { grant: [`origin:${clips}`, 'origin:https://clips.localhost'] })).status, 200);
// Some sites have ids of 70 signs, and an account that is not there has no other name: it stays inside its card.
const { body: lost } = await h.api('/api/recipes/watch.accounts/run', { inputs: { links: `${clips}/u/${'MS4w'.repeat(18)}` } });
for (let i = 0; i < 600 && (await h.api(`/api/recipes/runs/${lost.run}`)).body.status === 'running'; i++) await new Promise(done => setTimeout(done, 100));
const browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') });
const problems: string[] = [], look = consoleLook(out, problems), started = Date.now();
let looks = 0;
const WORDS = {
  'zh-CN': { first: '第一次看，已记下 2 个商品的价格', changed: '2 个商品里 1 个有变化：Printer', every: '每隔几小时', once: '只看这一次', plan: '每 6 小时', renamed: '打印机的价格', plain: '第一次看，已记下 1 个网页' },
  en: { first: 'First check done (products: 2)', changed: '1 of 2 changed: Printer', every: 'Every few hours', once: 'Just this once', plan: 'Every 6 hours', renamed: 'Printer prices', plain: 'First check done (pages: 1)' }
} as const;

for (const language of ['zh-CN', 'en'] as const) for (const phone of [true, false]) {
  h.config.uiLanguage = language;
  const tag = `${language}-${phone ? 'phone' : 'desktop'}`, say = WORDS[language], english = language === 'en';
  const page = await browser.newPage({ viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 }, isMobile: phone, hasTouch: phone, locale: language });
  await page.addInitScript('globalThis.__name = value => value');
  page.on('pageerror', error => problems.push(`${tag}: ${error.message}`));
  page.on('response', response => { if (response.status() >= 400 && response.url().startsWith(h.waymark)) problems.push(`${tag}: HTTP ${response.status()} ${response.url()}`); });
  const device = await page.evaluate(() => [matchMedia('(pointer: coarse)').matches, matchMedia('(hover: hover)').matches]);
  assert.deepEqual(device, [phone, !phone]);
  const card = (id: string) => page.locator('.rc-strategy').filter({ has: page.locator(`[data-rc="setup"][data-id="${id}"]`) });
  const start = page.locator('.dialog .btn.primary');
  await page.goto(`${h.waymark}/home#/automations`);
  await page.waitForSelector('.rc-strategy');
  const cards = await page.locator('.rc-strategy').count();
  if (cards !== 5) problems.push(`${tag}: ${cards} strategies of 5`);
  if ((await page.locator('.rc-card').first().boundingBox())!.y > 400) problems.push(`${tag}: the first strategy is not on the first screen`);
  await look(page, `${tag}-strategies`, english, phone);

  // A look at two products, now. Left empty, the form says what is missing and keeps what was chosen.
  await page.locator('[data-rc="setup"][data-id="watch.prices"]').click();
  await page.waitForSelector('.rc-form');
  await page.locator('.rc-way', { hasText: say.once }).locator('input[type=radio]').check();
  await start.click();
  const missing = await page.locator('.dialog .pz-fail').innerText();
  if (/\p{Script=Han}/u.test(missing) === english) problems.push(`${tag}: what is missing is said in another language: ${missing}`);
  if (!await page.locator('.rc-way', { hasText: say.once }).locator('input[type=radio]').isChecked()) problems.push(`${tag}: the choice of when is lost after an error`);
  await look(page, `${tag}-form-empty`, english, phone, false);
  // What to be told about is asked in the person's words, and the value stays the one of the recipe (#386).
  const about = await page.locator('[data-field="when"] option').evaluateAll(options => options.map(option => [(option as HTMLOptionElement).value, option.textContent]));
  if (about.map(([value]) => value).join() !== 'any,cheaper,restock' || about.some(([value, said]) => value === said || /\p{Script=Han}/u.test(said!) === english)) problems.push(`${tag}: the choices are not in the person's words: ${JSON.stringify(about)}`);
  await page.fill('[data-field="links"]', `${web}/p/printer\n${web}/p/paper`);
  await start.click();
  await page.waitForFunction(() => document.querySelector('.rc-now'));
  await page.waitForFunction(() => !document.querySelector('.rc-now') && document.querySelector('.rc-runs .rc-said'), undefined, { timeout: 90_000 });
  await look(page, `${tag}-run`, english, phone);
  if (!await page.locator('.rc-top [data-rc="found"]').isVisible()) problems.push(`${tag}: what came of the run is not on top`);
  // A window so low that the result is longer than it, as a real one is on a phone: it is read from its beginning (#354).
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: size.width, height: 320 });
  await page.locator('.rc-top [data-rc="found"]').first().click();
  await page.waitForSelector('.dialog .sc-result');
  const at = await page.locator('.dialog').evaluate(dialog => ({ top: dialog.scrollTop, longer: dialog.scrollHeight > dialog.clientHeight + 40, focus: dialog.contains(document.activeElement) }));
  if (at.top || !at.longer || !at.focus) problems.push(`${tag}: a long result does not open at its beginning: ${JSON.stringify(at)}`);
  await page.setViewportSize(size);
  const found = await page.locator('.dialog').innerText();
  if (!found.includes('Printer') || !found.includes('Paper') || !/EUR\s?129|EUR\s?99/.test(found)) problems.push(`${tag}: the result does not show both prices: ${found.slice(0, 200)}`);
  if (!found.includes(looks++ ? say.changed : say.first)) problems.push(`${tag}: the sentence is not there: ${found.slice(0, 160)}`);
  await look(page, `${tag}-result`, english, phone, false);
  await page.keyboard.press('Escape');

  // The same with what it had, now every six hours. The first look is made at once.
  await page.locator('[data-rc="again"]').first().click();
  await page.waitForSelector('.rc-form');
  if (!(await page.inputValue('[data-field="links"]')).includes('/p/paper')) problems.push(`${tag}: "again" forgot what was filled in`);
  await page.fill('[data-field="links"]', `${web}/terms`).catch(() => undefined);
  await page.keyboard.press('Escape');
  await page.locator('[data-rc="setup"][data-id="watch.pages"]').click();
  await page.waitForSelector('.rc-form');
  await page.fill('[data-field="links"]', `${web}/terms`);
  await page.locator('.rc-way', { hasText: say.every }).locator('input[type=number]').fill('6');
  if (!await page.locator('.rc-way', { hasText: say.every }).locator('input[type=radio]').isChecked()) problems.push(`${tag}: a number of hours does not choose them`);
  await look(page, `${tag}-form-schedule`, english, phone, false);
  await start.click();
  await page.waitForFunction(text => [...document.querySelectorAll('.rc-setup')].some(line => (line as HTMLElement).innerText.includes(text)), say.plain, { timeout: 90_000 });
  const line = await card('watch.pages').locator('.rc-setup').innerText();
  if (!line.includes(say.plan)) problems.push(`${tag}: the card does not say when: ${line}`);
  await look(page, `${tag}-set-up`, english, phone);

  // From the card to the schedule, whose form is the same one.
  await card('watch.pages').locator('.rc-setup').click();
  await page.waitForSelector('.wl-pane .sc-item');
  await look(page, `${tag}-schedule`, english, phone);
  if (await page.locator('.wl-pane [data-result="json"]').count()) problems.push(`${tag}: the card of the schedule shows JSON`);
  await page.locator('[data-do="edit"]').first().click();
  await page.waitForSelector('.rc-form [data-name]');
  if (await page.inputValue('[data-field="links"]') !== `${web}/terms`) problems.push(`${tag}: the form of the schedule lost the address`);
  await page.fill('.rc-form [data-name]', say.renamed);
  await look(page, `${tag}-edit`, english, phone, false);
  await start.click();
  await page.waitForFunction(name => document.querySelector('.wl-pane')?.textContent?.includes(name), say.renamed, { timeout: 15_000 });
  const { body: { items } } = await h.api('/api/schedules'), [plan] = items.filter((item: { recipe?: { id: string } }) => item.recipe?.id === 'watch.pages');
  assert.deepEqual([plan.name, plan.interval.every, plan.interval.unit, plan.recipe.inputs.links], [say.renamed, 6, 'hours', `${web}/terms`]);
  const next = (Date.parse(plan.interval.anchor) - Date.now()) / 3_600_000;
  assert.ok(next > 5.9 && next < 6.1, `the first look was just made, and the next is in six hours, not in ${next}`);
  assert.equal((await h.api(`/api/schedules/${plan.id}/remove`, {})).status, 200);
  Object.assign(state, { price: state.price === 129 ? 99 : 129 });
  await page.close();
}
await browser.close();
console.log(problems.length ? `PROBLEMS\n${problems.join('\n')}` : `Every view of the strategies fits (${Math.round((Date.now() - started) / 1000)} s)`);
console.log(out);
await Promise.race([h.close(), new Promise(done => setTimeout(done, 5000))]);
close();
process.exit(problems.length ? 1 : 0);
