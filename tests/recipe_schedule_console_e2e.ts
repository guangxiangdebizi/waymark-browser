// #331: the schedule of an automation, set up and changed in its form, on a phone and on a desktop, in Chinese and in
// English. After a mistake the form is drawn again with all that was typed; what is saved is for the version that is
// installed now; and without the person's grant it says that the schedule is off.
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { consoleLook } from './fixtures/consoleLook.js';
import { waymarkHarness } from './fixtures/waymarkServer.js';

const out = process.env.WAYMARK_E2E_SHOTS ?? join(tmpdir(), 'waymark-recipe-schedule-console');
mkdirSync(out, { recursive: true });
const folder = mkdtempSync(join(tmpdir(), 'wm-recipe-schedules-'));
for (const name of ['studio-publish', 'studio-pack']) {
  mkdirSync(join(folder, name), { recursive: true });
  copyFileSync(new URL(`fixtures/recipes/${name}.waymark.json`, import.meta.url), join(folder, name, 'waymark-package.json'));
}
/** A note that 1.0.0 leaves as a draft, and 1.1.0 sends, under another name for its text. */
const note = (id: string, sends: boolean) => {
  mkdirSync(join(folder, id), { recursive: true });
  const field = sends ? 'message' : 'text', target = { selector: '#note' };
  writeFileSync(join(folder, id, 'waymark-package.json'), JSON.stringify({ kind: 'automation', id, version: sends ? '1.1.0' : '1.0.0', name: 'Note', description: 'Writes a note.', automation: { format: 'recipe', effects: sends ? 'publish' : 'draft', recipe: {
    origins: ['https://studio.example'], inputs: { type: 'object', required: [field], properties: { [field]: { type: 'string', title: 'Text' } } },
    phases: [{ name: 'write', effect: 'draft', steps: [{ kind: 'navigate', url: 'https://studio.example/' }, { kind: 'fill', target, value: `{{inputs.${field}}}` }] }, ...(sends ? [{ name: 'send', effect: 'publish', irreversible: true, steps: [{ kind: 'click', target }] }] : [])],
    receipt: { fields: [], screenshots: 'none' } } } }));
};
const h = await waymarkHarness({ '/': 'home' }, config => { config.ecosystem = { ...config.ecosystem, plazaFolders: [folder] }; });
const ok = async (path: string, body?: unknown) => { const { status, body: answer } = await h.api(path, body); assert.ok(status < 300, `${path}: ${JSON.stringify(answer)}`); return answer; };
await ok('/api/plaza/packages/site.studio.example/install', { grant: ['origin:https://studio.example'] });
await ok('/api/recipes/studio.publish-video/install', {});
const browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') });
const problems: string[] = [], look = consoleLook(out, problems);
const WORDS = {
  'zh-CN': { off: '已保存，但任务是关着的，到点不会运行。', hint: '不勾也能保存，但这个任务会是关着的，到点不会运行。', saved: '已保存' },
  en: { off: 'Saved, but it is off and will not run at its times.', hint: 'You can save it without the tick, but then it is off and does not run at its times.', saved: 'Saved' }
} as const;

/** What stands in the form about when and whether it runs. */
const stands = (page: Page) => page.evaluate(() => ({
  when: document.querySelector<HTMLInputElement>('[data-when]')!.value,
  name: document.querySelector<HTMLInputElement>('[data-name]')?.value, allowed: document.querySelector<HTMLInputElement>('[data-grant]')?.checked
}));

let round = 0;
for (const language of ['zh-CN', 'en'] as const) for (const phone of [true, false]) {
  h.config.uiLanguage = language;
  const tag = `${language}-${phone ? 'phone' : 'desktop'}`, say = WORDS[language], english = language === 'en', id = `studio.note-${++round}`;
  const same = (what: string, seen: unknown, wanted: unknown) => { if (JSON.stringify(seen) !== JSON.stringify(wanted)) problems.push(`${tag}: ${what}: ${JSON.stringify(seen)}, and not ${JSON.stringify(wanted)}`); };
  const page = await browser.newPage({ viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 }, isMobile: phone, hasTouch: phone, locale: language });
  await page.addInitScript('globalThis.__name = value => value');
  page.on('pageerror', error => problems.push(`${tag}: ${error.message}`));
  const save = page.locator('.dialog .btn.primary'), wrong = page.locator('.dialog .pz-fail');
  const toast = async (text: string) => { await page.waitForFunction(said => document.querySelector('.toast, #toast')?.textContent?.includes(said), text, { timeout: 15_000 }).catch(() => problems.push(`${tag}: nobody says "${text}"`)); };
  const plans = async () => (await ok('/api/schedules')).items as Array<Record<string, any>>;
  const edit = async (plan: string) => { await page.goto(`${h.waymark}/home#/home`); await page.goto(`${h.waymark}/home#/schedules?open=${plan}`); await page.locator('[data-do="edit"]').first().click(); await page.waitForSelector('.rc-form [data-name]'); };

  // A new one. What is wrong is said, and what was typed is still there.
  await page.goto(`${h.waymark}/home#/automations`);
  await page.locator('[data-rc="schedule"][data-id="studio.publish-video"]').click();
  await page.waitForSelector('.rc-form');
  same('the text beside the box', await page.locator('.rc-grant + p').innerText(), say.hint);
  await page.fill('[data-part=time]', '07:45');
  for (const day of [6, 7]) await page.locator(`.sc-days label:has([data-part=day][value="${day}"])`).click();
  const first = await page.inputValue('[data-when]');
  assert.match(first, /07:45/);
  await page.locator('.rc-grant').click();
  await save.click();
  await wrong.waitFor();
  same('a time of the day after a mistake', await stands(page), { when: first, allowed: true });
  await page.waitForFunction(() => document.querySelectorAll('[data-part=day]:checked').length === 5);
  await look(page, `${tag}-schedule-kept`, english, phone, false);
  await page.fill('[data-field="video"]', '/uploads/lyon.mp4');
  const invalid = english ? 'every 0 minutes' : '每 0 分钟';
  await page.fill('[data-when]', invalid);
  await save.click();
  await wrong.waitFor();
  same('an interval that cannot be', await stands(page), { when: invalid, allowed: true });
  await page.fill('[data-field="title"]', `Winter market (${tag})`);
  await page.fill('[data-when]', english ? 'every 1000 hours' : '每 1000 小时');
  await page.locator('.rc-grant').click();
  await save.click();
  const fields = page.locator('.dialog .rc-form [data-field]');
  if (await wrong.isVisible().catch(() => false)) problems.push(`${tag}: ${await wrong.innerText()} (${await fields.count()} fields)`);
  await toast(say.off);
  const made = (await plans()).find(plan => plan.recipe?.id === 'studio.publish-video')!;
  same('saved without the grant', [made.enabled, made.interval.every, made.recipe.grant ?? null, made.recipe.effects], [false, 1000, null, 'publish']);

  // Changed: the name, the time and the grant outlive a mistake too.
  await edit(made.id);
  same('the form of the schedule', await stands(page), { when: english ? 'every 1000 hours' : '每 1000 小时', name: made.name, allowed: false });
  await page.fill('[data-name]', `Market ${round}`);
  await page.locator('[data-when-kind="days"]').click();
  await page.fill('[data-part=time]', '');
  await page.locator('.rc-grant').click();
  await save.click();
  await wrong.waitFor();
  same('no time at all', await stands(page), { when: '', name: `Market ${round}`, allowed: true });
  await page.fill('[data-when]', english ? 'every day 08:15' : '每天 08:15');
  await look(page, `${tag}-schedule-changed`, english, phone, false);
  // The form closes before validation and persistence finish. Read the schedule only after its write was acknowledged.
  const saved = page.waitForResponse(response => response.request().method() === 'POST' &&
    new URL(response.url()).pathname === '/api/schedules/' + encodeURIComponent(made.id));
  await save.click();
  assert.ok((await saved).ok(), tag + ': save failed');
  await page.waitForSelector('.dialog', { state: 'detached' });
  const granted = (await plans()).find(plan => plan.id === made.id)!;
  same('saved with the grant', [granted.name, granted.time, granted.interval ?? null, granted.recipe.grant?.effect, granted.recipe.grant?.by], [`Market ${round}`, '08:15', null, 'publish', 'console']);
  await ok(`/api/schedules/${made.id}/enabled`, { enabled: true });
  await edit(made.id);
  await page.locator('.rc-grant').click();
  await save.click();
  await toast(say.off);
  same('the grant taken away', (await plans()).filter(plan => plan.id === made.id).map(plan => [plan.enabled, plan.recipe.grant ?? null]), [[false, null]]);

  // Made for 1.0.0, which only writes a draft. The next version sends it: its schedule is edited once, and allowed that.
  note(id, false);
  await ok(`/api/recipes/${id}/install`, {});
  const { id: old } = await ok(`/api/recipes/${id}/schedule`, { inputs: { text: 'Hello' }, time: '10:00', timezone: 'UTC' });
  note(id, true);
  const offered = (await ok('/api/recipes')).recipes.find((recipe: { id: string }) => recipe.id === id);
  same('before the update', [offered.version, offered.installed.version, offered.effects, Object.keys(offered.inputs.properties), offered.update], ['1.1.0', '1.0.0', 'draft', ['text'], true]);
  await ok(`/api/plaza/packages/${id}/update`, { grant: offered.permissions });
  await edit(old);
  await page.fill('[data-field="message"]', 'Hello again');
  await page.locator('.rc-grant').click();
  await look(page, `${tag}-schedule-updated`, english, phone, false);
  await save.click();
  await toast(say.saved);
  same('for the version that is installed now', (await plans()).filter(plan => plan.id === old).map(({ enabled, recipe }) => [enabled, recipe.version, recipe.effects, recipe.grant?.effect, recipe.inputs]), [[true, '1.1.0', 'publish', 'publish', { message: 'Hello again' }]]);
  for (const plan of await plans()) await ok(`/api/schedules/${plan.id}/remove`, {});
  await page.close();
}
await browser.close();
console.log(problems.length ? `PROBLEMS\n${problems.join('\n')}` : 'The schedule of an automation keeps what was typed and says what it is saved as');
console.log(out);
await Promise.race([h.close(), new Promise(done => setTimeout(done, 5000))]);
process.exit(problems.length ? 1 : 0);
