import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { chromium, type Browser } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { liveConsole, PHONE } from './fixtures/liveConsole.js';

// The console as people meet it: one act shows everywhere, nothing says what is not so, and nothing typed is lost. The
// page and its scripts are the real ones; the API and its stream are played (tests/fixtures/liveConsole.ts).
let browser: Browser;
before(async () => { browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') }); });
after(() => browser.close());

test('what is changed on another screen shows here at once: a schedule, a setting, the colours', async t => {
  const { page, load, served, tell, go, errors } = await liveConsole(t, browser, '');
  const first = load.schedules.filter(plan => plan.enabled && plan.nextAt).sort((a, b) => a.nextAt.localeCompare(b.nextAt))[0], next = page.locator('.hm-parts>[data-key=next]');
  await next.getByText(first.name, { exact: true }).waitFor();
  first.enabled = false;
  await tell('changed', { of: 'schedules' });
  await next.getByText(first.name, { exact: true }).waitFor({ state: 'detached', timeout: 4000 });
  await go('schedules');
  await page.locator('.wl-r[data-row]').first().waitFor();
  load.schedules[1].name = 'Renamed on the phone';
  await tell('changed', { of: 'schedules' });
  await page.getByText('Renamed on the phone').first().waitFor({ timeout: 4000 });
  await go('settings?section=storage');
  const kept = page.locator('#schedule-health');
  await kept.waitFor();
  const settings: any = await page.evaluate(`fetch('/api/settings').then(answer => answer.json())`);
  served.answers.set('GET settings', () => ({ ...settings, theme: 'dark', schedules: { ...settings.schedules, healthHistoryRuns: 77 } }));
  await tell('changed', { of: 'settings' });
  await page.waitForFunction(`document.querySelector('#schedule-health').value === '77'`, undefined, { timeout: 4000 });
  assert.equal(await page.evaluate('document.documentElement.dataset.theme'), 'dark');
  assert.deepEqual(errors, []);
});

test('another language or time zone begins the page anew, but not under the hands of somebody who fills in a form', async t => {
  const chosen = { zone: undefined as string | undefined };
  const { page, served, tell, go } = await liveConsole(t, browser, 'schedules', { timezone: () => chosen.zone });
  const settings: any = await page.evaluate(`fetch('/api/settings').then(answer => answer.json())`);
  const choose = (zone: string) => { chosen.zone = zone; served.answers.set('GET settings', () => ({ ...settings, uiTimezone: zone })); return tell('changed', { of: 'settings' }); };
  await Promise.all([page.waitForEvent('load'), choose('Asia/Tokyo')]);
  await page.waitForFunction(`globalThis.WaymarkI18n?.zone() === 'Asia/Tokyo'`);
  await page.locator('[data-do=add]').click();
  await page.fill('[name=name]', 'Half written');
  await choose('UTC');
  await page.waitForTimeout(1200);
  assert.equal(await page.inputValue('[name=name]'), 'Half written');
  await page.locator('[data-sc=cancel]').click();
  await page.waitForFunction(`globalThis.WaymarkI18n?.zone() === 'UTC'`, undefined, { timeout: 9000 });
  void go;
});

test('Home knows what somebody did without an AI: a script that ran is no first start any more, and its result is one press away', async t => {
  const run = { run: 'r1', recipe: { id: 'mine.stock', name: 'Stock of the shops' }, status: 'running', startedAt: new Date(Date.now() - 5000).toISOString(), counted: { done: 2, total: 9 }, programs: [{}], phases: [], checks: [], profile: 'default', inputs: {} } as Record<string, unknown>;
  const recipe = { id: 'mine.stock', name: 'Stock of the shops', description: '', version: '1.0.0', effects: 'draft', sites: [], phases: [], inputs: { type: 'object', properties: {} }, permissions: ['code'], installed: { version: '1.0.0' }, mounted: { file: 'stock.py', with: 'python', own: true } };
  const { page, tell, errors } = await liveConsole(t, browser, '', { change: (load, _page, served) => {
    Object.assign(load.summary, { happeningNow: [], recent: [], needsLook: [], working: 0 }); load.schedules.length = 0; load.requests.length = 0;
    served.answers.set('GET recipes/runs', () => ({ runs: [run] }));
    served.answers.set('GET recipes', () => ({ recipes: [recipe], runs: [run], proposals: [] }));
    served.answers.set('GET recipes/runs/r1', () => run);
    served.answers.set('GET recipes/runs/r1/log', () => ({ text: '' }));
  } });
  const row = page.locator('[data-key="run:r1"]');
  await row.waitFor();
  assert.equal(await page.locator('.hm-direct').count(), 0, 'not the page for a first start');
  assert.match(await row.innerText(), /Stock of the shops[\s\S]*2 of 9/);
  Object.assign(run, { status: 'succeeded', endedAt: new Date().toISOString(), report: { summary: '3 items run low' } });
  await tell('changed', { of: 'automations' });
  await page.locator('[data-key=done] [data-key="run:r1"]').getByText('3 items run low').waitFor({ timeout: 4000 });
  Object.assign(run, { status: 'failed', report: undefined, error: { reason: 'PACKAGE_MISSING', message: 'exit 1', about: { package: 'requests', python: 'C:\\Python312\\python.exe' } } });
  await tell('changed', { of: 'automations' });
  await row.getByText('requests').waitFor({ timeout: 4000 });
  Object.assign(run, { status: 'succeeded', report: { summary: '3 items run low' }, error: undefined });
  await row.click();
  // On the page of that automation.
  await page.locator('.rc-told .rc-run[data-run=r1]').getByText('3 items run low').waitFor();
  assert.equal(await page.locator('.rc-one h1').innerText(), 'Stock of the shops');
  assert.deepEqual(errors, []);
});

test('a schedule whose time is over waits for its turn, and does not come up "39 days ago"', async t => {
  const { page, load, errors, go } = await liveConsole(t, browser, '', { change: load => {
    for (const plan of load.schedules) plan.nextAt = new Date(Date.now() + 86_400_000).toISOString();
    Object.assign(load.schedules[0], { enabled: true, nextAt: new Date(Date.now() - 39 * 86_400_000).toISOString() });
  } });
  const late = load.schedules[0], row = page.locator(`[data-key="next:${late.id}"]`);
  await row.waitFor();
  assert.match(await row.innerText(), /waiting its turn/);
  assert.doesNotMatch(await row.innerText(), /ago/);
  await go(`schedules?open=${late.id}`);
  await page.locator('.wl-pane dl', { hasText: 'waiting its turn' }).waitFor();
  assert.match(await page.locator('.wl-chips').innerText(), /[Rr]unning|queue/, 'it is counted with those that are about to run');
  assert.deepEqual(errors, []);
});

test('no answer at all is said in the language of the page, and what was typed stays', async t => {
  const { page } = await liveConsole(t, browser, 'schedules', { language: 'zh-CN' });
  await page.locator('[data-do=add]').click();
  await page.fill('[name=name]', '每日价格');
  await page.fill('[name=url]', 'https://shop.example/');
  await page.waitForFunction(`document.querySelector('.wh-read')?.textContent`);
  await page.route('**/api/schedules', route => route.request().method() === 'POST' ? route.abort() : route.fallback());
  await page.locator('.sc-form [type=submit]').click();
  const said = page.locator('.sc-form [role=alert]');
  await said.waitFor();
  assert.match(await said.innerText(), /^没有收到 Waymark 的回答/);
  assert.equal(await page.inputValue('[name=name]'), '每日价格');
});

test('where the screen and the computer have different clocks, it is asked once which one counts', async t => {
  const chosen = { zone: '' }, zoned = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, timezoneId: 'Asia/Shanghai' };
  const { page, served, errors } = await liveConsole(t, browser, '', { form: zoned, timezone: () => chosen.zone || undefined, change: (_load, page) => page.route('**/api/settings', async route => {
    const sent = route.request().method() === 'POST' && route.request().postDataJSON();
    if (sent) { chosen.zone = sent.readerTimezone; served.sent.push({ method: 'POST', path: 'settings', body: sent }); }
    await route.fulfill({ json: { ok: true, theme: 'light', uiLanguage: 'en', uiTimezone: '', readerTimezone: chosen.zone, systemTimezone: 'America/New_York', profiles: [] } });
  }) });
  const asked = page.locator('[data-key=clocks]');
  await asked.waitFor();
  assert.equal((await asked.innerText()).match(/\d\d:\d\d/g)?.length, 2, 'both times are said');
  assert.ok((await asked.locator('button').first().boundingBox())!.height >= 40, 'high enough for a finger');
  await Promise.all([page.waitForEvent('load'), asked.locator('[data-zone="America/New_York"]').tap()]);
  await page.locator('.hm-rows').first().waitFor();
  assert.equal(await page.evaluate('WaymarkI18n.zone()'), 'America/New_York');
  assert.equal(await asked.count(), 0);
  assert.deepEqual(served.sent.at(-1).body, { readerTimezone: 'America/New_York' }, 'for this browser alone');
  assert.deepEqual(errors, []);
});

test('whoever reads on another clock than the one Waymark goes by is asked too, and answers for themselves (#481)', async t => {
  const own = { zone: '' }, sent: unknown[] = [];
  const settings = { theme: 'light', uiLanguage: 'en', uiTimezone: '', systemTimezone: 'America/New_York', profiles: [] };
  const { page, errors } = await liveConsole(t, browser, '', { form: { viewport: { width: 1440, height: 900 }, timezoneId: 'Europe/Berlin' }, timezone: () => own.zone || settings.uiTimezone || undefined, change: (_load, page) => page.route('**/api/settings', async route => {
    const body = route.request().method() === 'POST' && route.request().postDataJSON();
    if (body) { sent.push(body); own.zone = body.readerTimezone; settings.uiTimezone = body.uiTimezone ?? settings.uiTimezone; }
    await route.fulfill({ json: { ok: true, ...settings, readerTimezone: own.zone } });
  }) });
  const asked = page.locator('[data-key=clocks]'), answer = async (which: string) => { await Promise.all([page.waitForEvent('load'), asked.locator(which).click()]); await page.locator('.hm-rows').first().waitFor(); assert.equal(await asked.count(), 0); };
  await asked.waitFor();
  assert.match(await page.evaluate('document.cookie'), /waymark-here=Europe\/Berlin/, 'the server is told where this browser is');
  // The first who says "mine" is the one whom Waymark writes to.
  await answer('[data-f=here]');
  assert.deepEqual(sent, [{ readerTimezone: 'Europe/Berlin', uiTimezone: 'Europe/Berlin' }]);
  // Somebody else has set the clock of Waymark, and this browser has said nothing yet.
  Object.assign(settings, { uiTimezone: 'Asia/Shanghai' }); own.zone = '';
  await page.reload();
  await asked.waitFor();
  assert.match(await asked.innerText(), /Asia\/Shanghai/);
  await answer('[data-f=here]');
  assert.deepEqual([sent.at(-1), settings.uiTimezone], [{ readerTimezone: 'Europe/Berlin' }, 'Asia/Shanghai'], 'the clock of the others stays');
  assert.equal(await page.evaluate('WaymarkI18n.zone()'), 'Europe/Berlin');
  assert.deepEqual(errors, []);
});

test('two names of one clock are no question', async t => {
  const { page } = await liveConsole(t, browser, '', { form: { viewport: { width: 1440, height: 900 }, timezoneId: 'Asia/Shanghai' }, change: (_load, page) => page.route('**/api/settings', route => route.fulfill({ json: { theme: 'light', uiLanguage: 'en', uiTimezone: '', systemTimezone: 'Asia/Chongqing' } })) });
  await page.locator('.hm-rows').first().waitFor();
  await page.waitForTimeout(400);
  assert.equal(await page.locator('[data-key=clocks]').count(), 0);
});

test('the result of a script that only left a file is that file, and no text of a program', async t => {
  const run = { run: 'r2', recipe: { id: 'mine.report', name: 'Report' }, status: 'succeeded', startedAt: new Date().toISOString(), programs: [{}], phases: [], checks: [], profile: 'default', inputs: {}, report: { summary: 'The report is ready', blocks: [] }, files: [{ name: 'report.csv', bytes: 120 }] };
  const { page } = await liveConsole(t, browser, 'automations', { change: (_load, _page, served) => { served.answers.set('GET recipes', () => ({ recipes: [], runs: [run], proposals: [] })); served.answers.set('GET recipes/runs/r2', () => run); } });
  await page.locator('[data-run=r2] [data-rc=found]').click();
  const shown = page.getByRole('dialog');
  await shown.getByText('report.csv').waitFor();
  assert.equal(await shown.locator('[data-result=json]').count(), 0);
});

test('an account has one name, whichever page and form names it', async t => {
  const { page, load, go, errors } = await liveConsole(t, browser, 'schedules');
  await page.locator('[data-do=add]').click();
  const choice = page.locator('.sc-form [name=profile] option');
  assert.equal(await choice.first().textContent(), 'Default account');
  await page.locator('[data-sc=cancel]').click();
  await go(`history/${load.running[1].id}`);
  await page.locator('.detail-head').getByText(load.accounts[1].label, { exact: true }).waitFor();
  assert.deepEqual(errors, []);
});

test('an account with two hundred schedules says so, and leaves room for what goes on in it', async t => {
  const { page } = await liveConsole(t, browser, 'network?open=default', { form: PHONE, change: load => {
    const plans = Array.from({ length: 200 }, (_, i) => ({ ...load.schedules[0], id: `many${i}`, name: `Plan ${i}`, profile: 'default', enabled: true, nextAt: new Date(Date.now() + (i + 1) * 60_000).toISOString() }));
    load.schedules.splice(0, load.schedules.length, ...plans.reverse());
  } });
  const links = page.locator('.wl-links a');
  await links.first().waitFor();
  assert.deepEqual(await links.allTextContents(), ['Plan 0', 'Plan 1', 'Plan 2', 'Plan 3', 'Plan 4', 'All 200']);
  for (const box of await links.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().height))) assert.ok(box >= 40, `${box} px are little for a finger`);
  await links.last().tap();
  await page.waitForFunction(`location.hash.startsWith('#/schedules?q=')`);
});

test('what a pane covers on a phone is not there for a key or a screen reader, and is back when it is closed', async t => {
  const { page } = await liveConsole(t, browser, 'schedules', { form: PHONE });
  const reachable = () => page.evaluate(`[...document.querySelectorAll('#nav a, .wl-head button, .wl-main button, .wl-main a')].filter(node => node.checkVisibility({ checkVisibilityCSS: true })).length`) as Promise<number>;
  const all = await reachable();
  assert.ok(all > 10);
  await page.locator('.wl-table [data-open]').first().tap();
  await page.locator('.wl-pane [data-shut]').waitFor();
  assert.equal(await reachable(), 0);
  await page.locator('.wl-pane [data-shut]').tap();
  await page.waitForFunction(`document.querySelector('.wl-pane').hidden`);
  assert.equal(await reachable(), all);
});

test('a press beside the box of a row is a press on the box, and opens nothing', async t => {
  const { page } = await liveConsole(t, browser, 'schedules');
  // The rows move down for the bar of what is chosen, so each press looks where the box is.
  const press = async () => { const box = (await page.locator('.wl-table [data-pick]').nth(1).boundingBox())!; await page.mouse.click(box.x + 4, box.y - 5); };
  await press();
  assert.equal(await page.locator('[data-pick]:checked').count(), 1);
  assert.equal(await page.locator('.wl-pane').isVisible(), false);
  await press();
  assert.equal(await page.locator('[data-pick]:checked').count(), 0);
});

test('every button of the folded menu has a name', async t => {
  const { page } = await liveConsole(t, browser, '');
  await page.locator('#menu-fold').click();
  assert.equal(await page.getByRole('button', { name: 'Search everything' }).count(), 1);
});

const SCRIPT = { id: 'mine.stock', name: 'Stock of the shops', description: 'Tells what runs low.', version: '1.0.0', effects: 'draft', sites: [], phases: [], inputs: { type: 'object', properties: {} }, permissions: ['code'], installed: { version: '1.0.0' }, mounted: { file: 'C:\\kit\\stock.py', with: 'python', own: true } };

test('a script is found by its name wherever one looks: in the search over everything, and where a new schedule is made', async t => {
  const { page, served, errors } = await liveConsole(t, browser, 'schedules', { change: (_load, _page, served) => { served.answers.set('GET recipes', () => ({ recipes: [SCRIPT], runs: [], proposals: [] })); served.answers.set('POST recipes/mine.stock/schedule', () => ({ id: 'new' })); } });
  await page.locator('[data-do=add]').click();
  await page.fill('[name=name]', 'Kept');
  await page.locator('[name=kind] option', { hasText: 'Stock of the shops' }).waitFor({ state: 'attached' });
  const choose = () => page.locator('[name=kind]').selectOption({ label: 'Stock of the shops' });
  await choose();
  const form = page.getByRole('dialog', { name: /Stock of the shops/ });
  await form.getByRole('button', { name: 'Cancel' }).click();
  assert.deepEqual([await page.inputValue('[name=name]'), await page.inputValue('[name=kind]')], ['Kept', 'page'], 'given up, the form is as it was');
  await choose();
  await form.locator('.btn.primary').click();
  await page.locator('.sc-form').waitFor({ state: 'detached' });
  assert.ok(served.sent.some(({ path }) => path === 'recipes/mine.stock/schedule'));
  await page.keyboard.press('Control+k');
  await page.keyboard.type('stock');
  await page.locator('.fd-row', { hasText: 'Stock of the shops' }).waitFor();
  await page.keyboard.press('Enter');
  await page.waitForFunction(`document.activeElement === document.querySelector('.rc-one h1')`);
  assert.equal(await page.locator('.rc-one h1').innerText(), 'Stock of the shops', 'its page, and once more Enter runs nothing');
  assert.deepEqual(errors, []);
});

test('a half filled in form outlasts Escape, another page and a refresh, says so, and can begin anew', async t => {
  const recipe = { ...SCRIPT, inputs: { type: 'object', properties: { shop: { type: 'string', title: 'Shop' }, key: { type: 'string', title: 'Key', format: 'secret' } }, required: ['shop'] } };
  const { page, go, errors } = await liveConsole(t, browser, 'schedules', { change: (_load, _page, served) => { served.answers.set('GET recipes', () => ({ recipes: [recipe], runs: [], proposals: [] })); } });
  await page.locator('[data-do=add]').click();
  await page.fill('[name=name]', 'Half written');
  await page.fill('[data-when]', 'every monday 8:15');
  await page.waitForTimeout(350);
  await go('tabs');
  await page.locator('.wl.tb').waitFor();
  await page.reload();
  await go('schedules');
  await page.locator('[data-do=add]').click();
  await page.locator('.rc-kept').waitFor();
  assert.deepEqual([await page.inputValue('[name=name]'), await page.inputValue('[data-when]')], ['Half written', 'every monday 8:15']);
  await page.locator('[data-afresh]').click();
  assert.equal(await page.inputValue('[name=name]'), '');
  await page.fill('[name=name]', 'Given up');
  await page.locator('[data-sc=cancel]').click();
  await page.waitForTimeout(350);
  await page.locator('[data-do=add]').click();
  assert.equal(await page.locator('.rc-kept').count(), 0, 'what was given up does not come back');
  await go('automations');
  const start = page.locator('.rc-mine [data-rc=start]'), dialog = page.getByRole('dialog');
  await start.click();
  await dialog.locator('[data-field=shop]').fill('https://shop.example');
  await dialog.locator('[data-field=key]').fill('hunter2-hunter2');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.ok(!(await page.evaluate('JSON.stringify(Object.values(sessionStorage))') as string).includes('hunter2'), 'a password is kept nowhere');
  await page.reload();
  await start.click();
  assert.deepEqual([await dialog.locator('[data-field=shop]').inputValue(), await dialog.locator('[data-field=key]').inputValue()], ['https://shop.example', '']);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await start.click();
  assert.equal(await dialog.locator('[data-field=shop]').inputValue(), '');
  assert.deepEqual(errors, []);
});

test('a script whose form was closed by mistake is offered again, and its text is written down nowhere', async t => {
  const inputs = { type: 'object', properties: {}, required: [] }, draft = { name: 'Stock', description: '', source: { file: 'stock.mjs', content: 'const key = "sk-123456"' }, with: 'node', inputs, args: [], effect: 'draft', notes: [] };
  const { page } = await liveConsole(t, browser, 'automations', { change: (_load, _page, served) => { served.answers.set('GET recipes', () => ({ recipes: [], runs: [], proposals: [] })); served.answers.set('POST recipes/inspect', () => draft); } });
  const add = () => page.locator('[data-do=add]').click(), dialog = page.getByRole('dialog');
  await add();
  await page.fill('[data-source]', draft.source.content);
  await page.locator('[data-read]').click();
  await page.fill('[data-draft=name]', 'Stock of three shops');
  await page.mouse.click(5, 5);
  await dialog.waitFor({ state: 'hidden' });
  assert.ok(!(await page.evaluate('JSON.stringify(Object.values(sessionStorage))') as string).includes('sk-123456'));
  await add();
  await page.locator('[data-goon]').click();
  assert.deepEqual([await page.inputValue('[data-draft=name]'), await page.inputValue('[data-draft=content]')], ['Stock of three shops', draft.source.content]);
});

test('the schedule of a script is paused where the script is', async t => {
  const { page, load, served } = await liveConsole(t, browser, 'automations', { change: (load, _page, served) => {
    load.schedules.push({ ...load.schedules[0], id: 'by-clock', name: 'Stock, daily', enabled: true, recipe: { id: 'mine.stock' } } as never);
    served.answers.set('GET recipes', () => ({ recipes: [SCRIPT], runs: [], proposals: [] })); served.answers.set('POST schedules/by-clock/enabled', body => { Object.assign(load.schedules.find(({ id }) => id === 'by-clock')!, body); return { ok: true }; });
  } });
  await page.locator('.rc-mine [data-rc=more]').click();
  await page.getByRole('menuitem', { name: 'Pause its schedule' }).click();
  await page.locator('.rc-setup', { hasText: 'Paused' }).waitFor();
  assert.equal(load.schedules.find(({ id }) => id === 'by-clock')!.enabled, false);
  assert.deepEqual(served.sent.at(-1), { method: 'POST', path: 'schedules/by-clock/enabled', body: { enabled: false } });
});

test('a new account does not open over what was opened while it was made', async t => {
  const wait = { ms: 0 };
  const { page, load, go } = await liveConsole(t, browser, 'network', { change: (load, page) => page.route(/\/api\/(network|settings)$/, async route => { if (route.request().method() === 'GET') await new Promise(done => setTimeout(done, wait.ms)); await route.fallback(); }) });
  await page.locator('.wl-top [data-do=new]').click();
  await page.locator('#prof-new-label').fill('Visitor');
  load.accounts.push({ ...load.accounts[1], name: 'visitor', label: 'Visitor' });
  wait.ms = 1500;
  await page.locator('#prof-new-submit').click();
  await page.locator('#profile-create-form').waitFor({ state: 'hidden' });
  await go('network?open=acct-03');
  await page.waitForTimeout(2500);
  assert.equal(await page.evaluate('location.hash'), '#/network?open=acct-03');
});

test('a watch that could read nothing says why, and leads to the reason of each page', async t => {
  const { page, go } = await liveConsole(t, browser, 'schedules?open=watch', { form: PHONE, change: (load, _page, served) => {
    const last = { ...load.schedules[0].last, status: 'failed', mode: 'recipe', code: 'NOTHING_READ', run: 'r-plan', message: 'failed: None of the pages could be read. First reason: this site wants a sign-in now. The receipt says why, page by page.' };
    load.schedules.push({ ...load.schedules[0], id: 'watch', name: 'Changed pages', recipe: { id: 'watch.pages' }, last } as never);
    served.answers.set('GET schedules/watch/runs', () => ({ runs: [last] }));
    served.answers.set('GET recipes/runs/r-plan', () => ({ run: 'r-recipe', status: 'failed', recipe: { id: 'watch.pages', name: 'Watch pages' }, report: { summary: 'Nothing could be read', blocks: [{ type: 'table', title: 'Not read', columns: [{ key: 'what', label: 'Which' }, { key: 'why', label: 'Why' }], rows: [{ what: 'shop.example/terms', why: 'the page is gone' }] }] } }));
  } });
  const reasons = page.locator('.dialog', { hasText: 'the page is gone' }), closed = () => page.locator('.dialog').waitFor({ state: 'hidden' });
  assert.match(await page.locator('.wl-pane').innerText(), /Why the first one was not: this site wants a sign-in now\./);
  await page.locator('.wl-pane [data-receipt]').first().tap();
  await reasons.waitFor();
  await reasons.getByRole('button', { name: 'Got it' }).tap();
  await closed();
  // From the whole record as well.
  await page.locator('.wl-pane [data-do=runs]').tap();
  await page.locator('.sc-log [data-receipt]').tap();
  await reasons.waitFor();
  await page.keyboard.press('Escape');
  await closed();
  await go('home');
  assert.match(await page.locator('.hm-part.need', { hasText: 'Changed pages' }).innerText(), /this site wants a sign-in now/);
});

test('the first look of a watch shows what it read, and no text of a program', async t => {
  const { page } = await liveConsole(t, browser, 'schedules?open=watch', { change: load => {
    const result = { summary: 'First look', blocks: [{ type: 'table', title: 'What is there now', rows: [{ page: 'Terms' }] }], hits: 0, recipeRun: 'r-recipe' };
    load.schedules.push({ ...load.schedules[0], id: 'watch', name: 'Changed pages', recipe: { id: 'watch.pages' }, last: { ...load.schedules[0].last, status: 'succeeded', mode: 'recipe', run: 'r-plan', summary: 'First look', result } } as never);
  } });
  await page.locator('.wl-pane [data-block=table]').first().waitFor();
  assert.equal(await page.locator('.wl-pane [data-result=json]').count(), 0);
});
