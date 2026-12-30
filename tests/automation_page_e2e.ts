import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { waymarkHarness } from './fixtures/waymarkServer.js';

// One automation on one page (#481): its timers, its last result and its runs, with a script that really runs. A second
// window stands on the page of schedules, and what is done in one of them shows in the other. Pictures at four widths.
const out = process.env.WAYMARK_E2E_SHOTS ?? join(tmpdir(), 'waymark-automation-page');
mkdirSync(out, { recursive: true });
const folder = mkdtempSync(join(tmpdir(), 'wm-automation-')), h = await waymarkHarness({ '/': '<title>x</title>' });
const browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') });
const errors: string[] = [], WIDE = { width: 1280, height: 900 };
const open = async (hash: string, viewport = WIDE, phone = false) => {
  const page = await browser.newPage({ viewport, isMobile: phone, hasTouch: phone, locale: 'en' });
  page.setDefaultTimeout(15_000);
  await page.addInitScript('globalThis.__name = value => value');
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`${h.waymark}/home#/${hash}`);
  return page;
};
const fits = (page: Page) => page.evaluate(() => [...document.querySelectorAll('.rc-one, .rc-one *')].filter(node => { const { right, left, width } = node.getBoundingClientRect(); return width && !node.closest('.sc-table, pre') && (right > innerWidth + 1 || left < -1); }).map(node => node.className).slice(0, 5));
try {
  h.config.uiLanguage = 'en';
  const file = join(folder, 'stock.mjs'), mode = join(folder, 'mode.txt');
  writeFileSync(mode, 'well');
  writeFileSync(file, `// waymark name: Stock of the shops
// waymark about: Looks at three shops and tells of what runs low.
import { readFileSync } from 'node:fs';
console.log(JSON.stringify({ progress: [1, 3], now: 'shop 2' }));
await new Promise(done => setTimeout(done, 4000));
if (readFileSync(${JSON.stringify(mode)}, 'utf8') === 'ill') { console.error('The second shop did not answer'); process.exit(3); }
console.log(JSON.stringify({ summary: '2 things run low', rows: [{ item: 'shoes', left: 2 }, { item: 'hat', left: 4 }] }));
`);
  const { body: draft } = await h.api('/api/recipes/inspect', { path: file });
  await h.api('/api/recipes/add', { draft });
  const { body: { recipes } } = await h.api('/api/recipes'), id = recipes.find(({ mounted }: any) => mounted?.own).id, address = `automations?open=${encodeURIComponent(id)}`;

  // From the list by its name; before the first run it says so, and offers a timer.
  const page = await open('automations');
  await page.locator('.rc-mine h3 a').click();
  await page.locator('.rc-one h1', { hasText: 'Stock of the shops' }).waitFor();
  assert.ok(page.url().endsWith('#/' + address));
  await page.locator('.rc-at-last .rc-none').waitFor();
  await page.locator('.rc-at-top [data-rc=start]').click();
  await page.locator('.rc-top .rc-now', { hasText: '1 of 3' }).waitFor();
  await page.locator('.rc-told .rc-said', { hasText: '2 things run low' }).waitFor();
  assert.equal(await page.locator('.rc-told tbody tr').count(), 2, 'the table stands on the page');
  assert.equal(await page.locator('.rc-one .rc-said').count(), 1, 'what is the same thing is shown once');

  // A timer, made here.
  await page.locator('.rc-timers [data-rc=schedule]').click();
  await page.locator('.dialog .rc-often').waitFor();
  await page.locator('.dialog .acts .btn.primary').click();
  const timer = page.locator('.rc-timer'), turn = timer.locator('input[role=switch]');
  await timer.waitFor();
  assert.equal(await turn.isChecked(), true);

  // The page of schedules has the same thing: turned off there, it is off here, and the other way round.
  const beside = await open('schedules'), row = beside.locator('.wl-r[data-row]').first();
  await row.waitFor();
  await row.click();
  await beside.locator('.wl-pane a', { hasText: 'Stock of the shops' }).waitFor();
  await beside.locator('.wl-pane [data-do=toggle]').click();
  await page.waitForFunction(() => !(document.querySelector('.rc-timer input') as HTMLInputElement).checked, undefined, { timeout: 6000 });
  await timer.getByText('Paused').waitFor();
  await turn.click({ force: true });
  await beside.locator('.wl-pane [data-do=toggle]', { hasText: 'Pause' }).waitFor({ timeout: 6000 });
  assert.equal((await h.api('/api/schedules')).body.items[0].enabled, true);

  // It runs by its timer and fails: why, and the last one that went well.
  writeFileSync(mode, 'ill');
  await timer.locator('[data-rc=plan-run]').click();
  await page.locator('.rc-told .rc-why', { hasText: 'did not answer' }).waitFor({ timeout: 30_000 });
  assert.equal(await page.locator('.rc-told b').first().innerText(), 'Daily 09:00', 'begun by the timer');
  assert.deepEqual([await page.locator('.rc-at-runs .rc-run').count(), await page.locator('.rc-before').count()], [1, 0], 'the one that went well stands right below');
  await page.locator('.rc-told [data-rc=restart]').click();
  await page.locator('.rc-before', { hasText: '2 things run low' }).waitFor({ timeout: 30_000 });
  await page.locator('.rc-before [data-rc=found]').click();
  await page.locator('.dialog .sc-table').waitFor();
  await page.keyboard.press('Escape');

  // From Home, the run one came for is told whole. The address of up to 0.43.0 shows it in the list, as before.
  const first = (await h.api('/api/recipes/runs')).body.runs.at(-1).run;
  const home = await open('');
  await home.locator(`[data-key="run:${first}"] a, a[data-key="run:${first}"]`).first().click();
  await home.locator(`.rc-told .rc-run[data-run="${first}"]`).waitFor();
  assert.match(home.url(), /open=.*&run=/);
  await home.goto(`${h.waymark}/home#/automations?run=${first}`);
  await home.locator(`.rc-top .rc-run[data-run="${first}"]`).waitFor();
  await home.close();

  for (const [width, height, phone] of [[390, 844, true], [820, 1180, true], [1280, 900, false], [1920, 1080, false]] as const) {
    const shown = await open(address, { width, height }, phone);
    await shown.locator('.rc-told').waitFor();
    await shown.locator('.rc-timer').waitFor();
    assert.deepEqual(await fits(shown), [], `${width}: nothing sticks out`);
    const [timers, last] = await Promise.all(['.rc-timers', '.rc-told'].map(async one => (await shown.locator(one).boundingBox())!));
    if (width < 1000) assert.ok(timers.y < last.y, `${width}: the timers come before a table that may be long`);
    else assert.ok(timers.x >= last.x + last.width && Math.abs(timers.y - last.y) < 4, `${width}: the timers stand beside the last run`);
    if (phone) assert.deepEqual(await shown.locator('.rc-one :is(.btn,.switch input,.back)').evaluateAll(nodes => nodes.filter(node => node.getBoundingClientRect().height < 40).map(node => node.className)), [], `${width}: high enough for a finger`);
    await shown.screenshot({ path: join(out, `automation-${width}.png`), fullPage: true });
    await shown.close();
  }

  // Taken away here: back to the list, and the message brings it back. Another window, and an address of what is gone, say so.
  const other = await open(address);
  await other.locator('.rc-told').waitFor();
  await page.locator('.rc-at-top [data-rc=more]').click();
  await page.locator('.menu button.danger').click();
  await page.locator('.dialog .acts .btn.danger').click();
  await page.locator('.rc-drop').waitFor();
  assert.ok(page.url().endsWith('#/automations'));
  assert.equal(await page.locator('.pz-alert').isVisible(), false, 'whoever took it away knows');
  await other.locator('.pz-alert:not([hidden])', { hasText: 'no longer exists' }).waitFor();
  assert.ok(other.url().endsWith('#/automations'));
  await page.locator('#toast button').click();
  await page.locator('.rc-mine h3 a').waitFor();
  const lost = await open('automations?open=mine.gone');
  await lost.locator('.pz-alert:not([hidden])').waitFor();
  await lost.locator('.rc-mine').waitFor();
  assert.deepEqual(errors, []);
  console.log('One automation on one page: PASS');
  console.log(out);
} finally {
  await browser.close();
  await Promise.race([h.close(), new Promise(done => setTimeout(done, 5000))]);
}
process.exit(0);
