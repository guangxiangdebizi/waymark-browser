// When a schedule runs is one sentence in the console: written, or put together by pressing. It is read back while one
// writes, on a phone and on a desktop, in both languages; and the list says of every schedule when it runs and what it
// waits for. The name of a screen (zh-CN-phone) as an argument looks at that one alone.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { consoleLook } from './fixtures/consoleLook.js';
import { waymarkHarness } from './fixtures/waymarkServer.js';

const out = process.env.WAYMARK_E2E_SHOTS ?? join(tmpdir(), 'waymark-when-console'), only = process.argv[2];
mkdirSync(out, { recursive: true });
const h = await waymarkHarness({ '/': '<title>Shop</title><p>Lamp 12.50</p>' });
const problems: string[] = [], look = consoleLook(out, problems);
const browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') });
const ok = async (path: string, body?: unknown) => { const { status, body: answer } = await h.api(path, body); if (status >= 300) throw new Error(`${path}: ${JSON.stringify(answer)}`); return answer; };
type Item = Record<string, any>;
const plans = async () => (await ok('/api/schedules')).items as Item[];

const SAY = {
  'zh-CN': { first: '抓价格', next: '写日报', inbox: '收表格', daily: '工作日 8:30', dailySaid: '周一–周五 08:30', half: '每天', halfWrong: '没说几点', quarter: '每 15 分钟', odd: '每天跳个舞', oddWrong: '没看懂', after: '“抓价格”成功后', gone: '没有这个文件夹', files: '里有新的 *.csv 文件时', there: '现在里面的 2 个不算', zone: '每天纽约时间 9 点', zoneSaid: '按你这里的时间', waits: '等“抓价格”', off: '已暂停。它不运行', watch: '等新文件' },
  en: { first: 'Fetch prices', next: 'Daily report', inbox: 'Take the lists', daily: 'weekdays 8:30', dailySaid: 'Mon–Fri 08:30', half: 'every day', halfWrong: 'what time', quarter: 'every 15 minutes', odd: 'every day a dance', oddWrong: 'not understood', after: 'after "Fetch prices" succeeds', gone: 'There is no such folder', files: 'when a file matching *.csv arrives in "', there: '2 that are there now do not count', zone: 'every day at 9 New York time', zoneSaid: 'By your clock', waits: 'Waits for “Fetch prices”', off: 'is paused', watch: 'Waits for new files' }
} as const;

for (const language of ['zh-CN', 'en'] as const) for (const phone of [true, false]) {
  const tag = `${language}-${phone ? 'phone' : 'desktop'}`;
  if (only && only !== tag) continue;
  h.config.uiLanguage = language;
  const say = SAY[language], english = language === 'en', inbox = mkdtempSync(join(tmpdir(), 'wm inbox '));
  for (const name of ['a.csv', 'b.csv', 'c.txt']) writeFileSync(join(inbox, name), 'x');
  const want = (right: unknown, what: string) => { if (!right) problems.push(`${tag}: ${what}`); };
  const page: Page = await browser.newPage({ viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 }, isMobile: phone, hasTouch: phone, locale: language, timezoneId: 'Asia/Shanghai' });
  await page.addInitScript('globalThis.__name = value => value');
  page.on('pageerror', error => problems.push(`${tag}: ${error.message}`));
  page.on('response', async response => { if (response.status() >= 400) problems.push(`${tag}: ${response.status()} ${response.url()} ${await response.text().catch(() => '')} for ${response.request().postData()}`); });
  page.setDefaultTimeout(12_000);
  const field = page.locator('[data-when]'), read = page.locator('.wh-read'), part = (name: string) => page.locator(`.wh-parts [data-part="${name}"]`), kind = (name: string) => page.locator(`[data-when-kind="${name}"]`);
  const reads = async (words: string, what: string) => { await page.waitForFunction(text => document.querySelector('.wh-read')?.textContent?.includes(text), words).catch(async () => problems.push(`${tag}: ${what}: "${await read.innerText()}" does not say "${words}"`)); };
  const press = async (locator: ReturnType<Page['locator']>) => { if (phone) await locator.tap(); else await locator.click(); };
  const save = async () => { await press(page.locator('.sc-form button[type=submit]')); await page.waitForSelector('.sc-form', { state: 'detached' }).catch(async () => problems.push(`${tag}: not saved: ${await page.locator('.sc-form [role=alert]').innerText()}`)); };
  const add = async (name: string) => { await page.goto(`${h.waymark}/home#/home`); await page.goto(`${h.waymark}/home#/schedules`); await press(page.locator('[data-sc="add"]').first()); await page.fill('[name=name]', name); await page.fill('[name=url]', `${h.base}/`); };
  try {
  const { id: first } = await ok('/api/schedules', { name: say.first, url: `${h.base}/`, when: 'every day at 9:00', timezone: 'Asia/Shanghai' });

  // A sentence is read while it is written, and one that says too little says what is missing.
  await add(say.next);
  await field.fill(say.daily);
  await reads(say.dailySaid, 'a sentence');
  want(await part('time').inputValue() === '08:30' && await page.locator('.wh-parts [data-part=day]:checked').count() === 5, 'the fields below do not show what was written');
  await page.locator('.wh').scrollIntoViewIfNeeded();
  await look(page, `${tag}-written`, english, phone, false);
  await field.fill(say.half);
  await reads(say.halfWrong, 'a sentence without a time');
  await look(page, `${tag}-half`, english, phone, false);
  await field.fill(say.odd);
  await reads(say.oddWrong, 'words that mean nothing');
  await press(page.locator('.sc-form button[type=submit]'));
  await page.locator('.sc-form [role=alert]:visible').waitFor();
  want((await page.locator('.sc-form [role=alert]').innerText()).includes(say.oddWrong), 'the form does not say what is wrong');
  await press(page.locator('.wh-try button').first());
  await reads('08:30', 'an example that was pressed');
  want(!await page.locator('.sc-form [role=alert]').isVisible(), 'the old warning remained after the correction');

  // The same without writing: each kind has its fields, and they write the sentence.
  await part('time').fill('07:15');
  await part('time').blur();
  await reads('07:15', 'a time that was picked');
  want((await field.inputValue()).includes('07:15'), `the sentence is ${await field.inputValue()}`);
  await press(kind('every'));
  await part('unit').selectOption('minutes');
  await part('every').fill('15');
  await part('every').blur();
  await page.waitForFunction(text => document.querySelector<HTMLInputElement>('[data-when]')!.value === text, say.quarter).catch(async () => problems.push(`${tag}: 15 minutes are "${await field.inputValue()}"`));
  await look(page, `${tag}-every`, english, phone, false);
  await press(kind('once'));
  want(/^\d{4}-\d{2}-\d{2}T09:00$|T07:15$/.test(await part('at').inputValue()), `once is ${await part('at').inputValue()}`);
  await look(page, `${tag}-once`, english, phone, false);
  await field.fill(say.zone);
  await reads(say.zoneSaid, 'the clock of another place');
  await look(page, `${tag}-elsewhere`, english, phone, false);

  // After another schedule, which is chosen and not guessed.
  await press(kind('after'));
  want(await part('schedule').inputValue() === '' && await field.inputValue() === '', 'a schedule is chosen that nobody named');
  await part('schedule').selectOption(first);
  await page.waitForFunction(text => document.querySelector<HTMLInputElement>('[data-when]')!.value === text, say.after).catch(async () => problems.push(`${tag}: after the other one is "${await field.inputValue()}"`));
  await reads(say.first, 'the other schedule');
  await look(page, `${tag}-after`, english, phone, false);
  await save();
  const second = (await plans()).find(plan => plan.name === say.next)!;
  want(second?.after?.schedule === first && second.after.on === 'success', `saved as ${JSON.stringify(second?.after)}`);

  // Opened again it says the same, and saving it without a change moves nothing.
  const edit = async (id: string) => { await page.goto(`${h.waymark}/home#/home`); await page.goto(`${h.waymark}/home#/schedules?open=${id}`); await press(page.locator('[data-do="edit"]').first()); await field.waitFor(); };
  for (const one of [second.id, first]) {
    const before = (await plans()).find(plan => plan.id === one)!;
    await edit(one);
    await page.waitForFunction(() => document.querySelector('.wh-read b'));
    await save();
    want((await plans()).find(plan => plan.id === one)!.revision === before.revision, `saving ${before.name} without a change changed it`);
  }

  // Files: a folder that is not there is said at once, and so is how many files are there already.
  await add(say.inbox);
  await press(kind('files'));
  await part('folder').fill(join(inbox, 'nowhere'));
  await part('folder').blur();
  await reads(say.gone, 'a folder that is not there');
  await part('pattern').fill('*.csv');
  await part('folder').fill(inbox);
  await part('folder').blur();
  await reads(say.there, 'what is in the folder now');
  want((await field.inputValue()).includes(say.files) && (await field.inputValue()).includes(inbox), `files are "${await field.inputValue()}"`);
  await look(page, `${tag}-files`, english, phone, false);
  await save();

  // The list says what each waits for, and why one will not run.
  await page.goto(`${h.waymark}/home#/schedules`);
  await page.waitForFunction(count => document.querySelectorAll('.wl-table [data-open], .wl-row').length >= count, 3);
  if (!phone) for (const words of [say.waits, say.watch]) want((await page.locator('.wl-table').innerText()).includes(words), `the list does not say "${words}": ${await page.locator('.wl-table').innerText()}`);
  await look(page, `${tag}-list`, english, phone);
  await page.goto(`${h.waymark}/home#/schedules?open=${second.id}`);
  await page.waitForSelector('.sc-clock[data-mode=after]');
  await look(page, `${tag}-follower`, english, phone, false);
  await ok(`/api/schedules/${first}/enabled`, { enabled: false });
  await page.goto(`${h.waymark}/home#/home`);
  await page.goto(`${h.waymark}/home#/schedules?open=${second.id}`);
  await page.waitForFunction(text => document.querySelector('.sc-clock[data-mode=after] + .sub')?.textContent?.includes(text), say.off).catch(() => problems.push(`${tag}: nobody says that the other schedule is paused`));
  await look(page, `${tag}-stranded`, english, phone, false);
  await ok(`/api/schedules/${first}/enabled`, { enabled: true });
  await page.goto(`${h.waymark}/home#/schedules?open=${first}`);
  await page.waitForFunction(name => document.querySelector('.wl-pane .wl-dl')?.textContent?.includes(name), say.next).catch(() => problems.push(`${tag}: nobody says what comes after it`));
  } catch (error) { await page.screenshot({ path: join(out, `${tag}-broken.png`) }); problems.push(`${tag}: ${(error as Error).stack?.split('\n').filter(line => !/node_modules|node:/.test(line)).slice(0, 4).join(' ')}`); }
  for (const plan of await plans()) await ok(`/api/schedules/${plan.id}/remove`, {});
  await page.close();
}
await browser.close();
console.log(problems.length ? `PROBLEMS\n${problems.join('\n')}` : 'When a schedule runs is written, pressed together, read back and kept');
console.log(out);
await Promise.race([h.close(), new Promise(done => setTimeout(done, 5000))]);
process.exit(problems.length ? 1 : 0);
