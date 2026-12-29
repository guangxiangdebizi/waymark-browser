import assert from 'node:assert/strict';
import test, { after, before, type TestContext } from 'node:test';
import { chromium, type Browser, type BrowserContextOptions, type Locator, type Page } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { agentsHtml } from '../src/web/agents.js';
import { consoleHtml } from '../src/web/console.js';
import { dashboardHtml } from '../src/web/dashboard.js';
import { consoleLoad, serveConsole, type ConsoleLoad } from './fixtures/consoleLoad.js';

// The console while things change: agents take steps, answers come late or not at all, and somebody is in the middle of
// a press, a word or a dialog. The page and its scripts are the real ones; the API and its stream are played here.
const STREAM = `globalThis.streams = []; globalThis.down = false;
  globalThis.EventSource = class {
    constructor() { this.on = {}; streams.push(this); setTimeout(() => down ? this.onerror?.() : this.onopen?.(), 5); }
    addEventListener(type, heard) { (this.on[type] ??= []).push(heard); }
    close() { this.closed = true; }
  };
  globalThis.tell = (type, data) => { for (const stream of streams) if (!stream.closed) for (const heard of stream.on[type] ?? []) heard({ data: JSON.stringify(data) }); };
  globalThis.cut = () => { for (const stream of [...streams]) if (!stream.closed) stream.onerror?.(); };`;
const PHONE: BrowserContextOptions = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
let browser: Browser;
before(async () => { browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') }); });
after(() => browser.close());

async function open(t: TestContext, hash: string, { form = { viewport: { width: 1440, height: 900 } }, change, timezone }: { form?: BrowserContextOptions; change?: (load: ConsoleLoad, page: Page) => unknown; timezone?: string } = {}) {
  const load = consoleLoad(1), context = await browser.newContext({ locale: 'en', ...form }), page = await context.newPage(), errors: string[] = [];
  t.after(() => context.close());
  page.setDefaultTimeout(10_000);
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(STREAM);
  const served = await serveConsole(page, load, form.locale);
  if (timezone) await page.route('**/home', route => route.fulfill({ contentType: 'text/html', body: consoleHtml('en', { timezone }) }));
  await change?.(load, page);
  await page.goto(`http://waymark.test/home#/${hash}`);
  await page.waitForFunction(`document.querySelector('#view')?.children.length && !document.querySelector('#view .skeleton')`);
  const tell = (type: string, data: unknown = {}) => page.evaluate(`tell(${JSON.stringify(type)}, ${JSON.stringify(data)})`);
  return { page, load, served, tell, errors, go: (to: string) => page.evaluate(`location.hash = '#/${to}'`) };
}
/** The answer as it is now, on its way for `ms`. */
async function late(page: Page, path: RegExp, answer: () => unknown, ms: () => number) {
  await page.route(path, async route => {
    const json = JSON.parse(JSON.stringify(answer())), wait = ms();
    if (wait) await new Promise(done => setTimeout(done, wait));
    await route.fulfill({ json }).catch(() => undefined);
  });
}
const now = () => new Date().toISOString();

/** A press that lasts while the agents go on. */
async function pressDuring(page: Page, target: Locator, between: () => Promise<unknown>) {
  const box = (await target.boundingBox())!;
  await page.mouse.move(box.x + 8, box.y + box.height / 2);
  await page.mouse.down();
  await between();
  await page.mouse.up();
}

test('marked words, the focus and a press on the page of a task outlast its steps', async t => {
  const steps = Array.from({ length: 5 }, (_, i) => ({ id: `s${i}`, at: now(), action: 'click', text: `Clicked: button ${i}`, status: 'success' })), work = { more: 0 };
  const { page, load, tell, errors } = await open(t, 'history/working0', { change: (load, page) => page.route(url => url.pathname === '/api/tasks/working0', route => route.fulfill({ json: { task: { ...load.running[0], stats: { actions: 12 + work.more } }, steps, tabs: [] } })) });
  const step = async () => { work.more++; steps.unshift({ id: `more${work.more}`, at: now(), action: 'click', text: `Clicked: next ${work.more}`, status: 'success' }); await tell('task', load.running[0]); await page.getByText(`Clicked: next ${work.more}`).waitFor(); };
  const stop = page.locator('[data-act=stop]');
  await pressDuring(page, stop, step);
  await page.getByRole('dialog').waitFor();
  await page.keyboard.press('Escape');
  await stop.focus();
  await step();
  assert.equal(await page.evaluate('document.activeElement.dataset.act'), 'stop');
  await page.evaluate(`getSelection().selectAllChildren([...document.querySelectorAll('.step .what')].find(node => node.textContent === 'Clicked: button 3'))`);
  await step();
  assert.equal(await page.evaluate('getSelection().toString()'), 'Clicked: button 3');
  assert.deepEqual(errors, []);
});

test('a press on Home outlasts a step of the task it is about', async t => {
  const { page, load, tell } = await open(t, ''), task = load.running[1];
  await pressDuring(page, page.locator(`[data-key="task:${task.id}"] [data-act=stop]`), async () => { await tell('task', { ...task, currentStep: 'Clicked: Next page' }); await page.getByText('Next page').first().waitFor(); });
  await page.getByRole('dialog').waitFor();
});

test('a press on the navigation goes there while its numbers change', async t => {
  const { page, load, tell } = await open(t, ''), count = Number(await page.locator('#nav .badge').first().innerText());
  await pressDuring(page, page.locator('#nav a[href^="#/history"]'), async () => { load.requests.push({ ...load.requests[0], id: 'later' }); await tell('summary'); await page.waitForFunction(`document.querySelector('#nav .badge').innerText === '${count + 1}'`); });
  await page.locator('.wl.tk').waitFor();
});

test('a button that turns into another one is not pressed by a press that began before', async t => {
  const { page } = await open(t, '');
  const said = await page.evaluate(`(() => {
    const { patch } = WaymarkPatch, host = document.body.appendChild(document.createElement('div')), row = (act, label, more = '') => [{ key: 'row', html: '<div class="row"><b>' + more + '</b><button data-act="' + act + '">' + label + '</button><input value="as saved"><img src="data:,"></div>' }];
    patch(host, row('run', 'Run'));
    const [button, field, picture] = ['button', 'input', 'img'].map(name => host.querySelector(name));
    field.focus(); field.value = 'half a w';
    patch(host, row('run', 'Run', 'one step on'));
    const kept = [host.querySelector('button') === button, document.activeElement === field && field.value, host.querySelector('img') === picture, host.querySelector('b').textContent];
    patch(host, row('stop', 'Stop'));
    const other = host.querySelector('button') !== button;
    field.blur();
    patch(host, row('stop', 'Stop', 'again'));
    return [...kept, other, host.querySelector('input').value];
  })()`);
  assert.deepEqual(said, [true, 'half a w', true, 'one step on', true, 'as saved']);
});

const rowOf = (page: Page, id: string) => page.locator(`.wl-table [data-row="${id}"]`);
test('a request that is over leaves nothing behind in the list of AI tasks', async t => {
  const { page, load, tell } = await open(t, 'history'), chip = page.locator('.wl-chips').getByText('Needs a look');
  await tell('task', { ...load.running[0], status: 'waiting_human', needsLook: { kind: 'login', reason: 'Please sign in', since: now() } });
  await chip.waitFor();
  await tell('task', load.running[0]);
  await chip.waitFor({ state: 'detached' });
});

test('a task that is cleared away leaves the list of AI tasks', async t => {
  const { page, load, tell } = await open(t, 'history'), gone = load.ended.shift()!;
  await tell('task-removed', { id: gone.id });
  await rowOf(page, gone.id).waitFor({ state: 'detached' });
});

test('what happened to the AI tasks while Waymark started again is in the list', async t => {
  const { page, load } = await open(t, 'history'), [task] = load.running, cleared = load.ended[0];
  await page.evaluate('cut()');
  Object.assign(task, { status: 'stopped', endedAt: now() });
  load.ended.shift();
  await rowOf(page, task.id).getByText('Stopped').waitFor();
  assert.equal(await rowOf(page, cleared.id).count(), 0);
});

test('the tab that takes over the stream from a closed one reads what nobody told it', async t => {
  const load = consoleLoad(1), context = await browser.newContext({ locale: 'en' });
  t.after(() => context.close());
  // One stream for all tabs needs what a browser gives to an address of this computer only.
  const tab = async () => { const page = await context.newPage(); await page.addInitScript(STREAM); await serveConsole(page, load); await page.goto('http://localhost/home#/history'); await rowOf(page, load.running[0].id).waitFor(); return page; };
  const first = await tab(), second = await tab();
  assert.deepEqual([await first.evaluate('streams.length'), await second.evaluate('streams.length')], [1, 0]);
  await second.waitForTimeout(1200);
  Object.assign(load.running[0], { status: 'stopped', endedAt: now() });
  await first.close();
  await rowOf(second, load.running[0].id).getByText('Stopped').waitFor();
});

test('an answer that was on its way when a task ended does not bring it back', async t => {
  const { page, load, tell } = await open(t, 'history'), [task] = load.running, done = rowOf(page, task.id).getByText('Done');
  await late(page, /\/api\/tasks\?/, () => ({ tasks: load.running, nextBefore: load.running.at(-1)!.startedAt }), () => 700);
  await page.evaluate(`location.hash = '#/tabs'`);
  await page.locator('.wl.tb').waitFor();
  await page.evaluate(`location.hash = '#/history'`);
  await page.waitForTimeout(200);
  await tell('task', { ...task, status: 'done', endedAt: now() });
  await done.waitFor();
  await page.waitForTimeout(900);
  assert.deepEqual([await done.count(), await page.locator('[data-do=older]').count()], [1, 1], 'and older ones can still be asked for');
});

test('steps that come by the dozen are drawn together', async t => {
  const { page, load } = await open(t, 'history');
  const drawn = await page.evaluate(`new Promise(done => {
    const row = document.querySelector('.wl-table [data-row="${load.running[0].id}"]'), names = new Set();
    new MutationObserver(() => names.add(row.isConnected ? row.innerText : document.querySelector('.wl-table [data-row="${load.running[0].id}"]').innerText)).observe(document.querySelector('.wl-table'), { childList: true, subtree: true, characterData: true, attributes: true });
    let sent = 0;
    const timer = setInterval(() => {
      tell('task', { ...${JSON.stringify(load.running[0])}, name: 'Step ' + ++sent });
      if (sent === 60) { clearInterval(timer); setTimeout(() => done([names.size, document.querySelector('.wl-table [data-row="${load.running[0].id}"]').innerText.includes('Step 60')]), 700); }
    }, 10);
  })`) as [number, boolean];
  assert.ok(drawn[0] < 15, `60 steps were drawn ${drawn[0]} times`);
  assert.ok(drawn[1], 'the last one is there');
});

test('what waits for the person is counted alike on every page', async t => {
  const { page, load, tell, go } = await open(t, 'tabs');
  const badge = page.locator('#nav .badge').first(), says = (count: number) => page.waitForFunction(`document.querySelector('#nav .badge')?.innerText === '${count}'`);
  let count = Number(await badge.innerText());
  for (const hash of ['tabs', 'history/working0', 'settings']) {
    await go(hash);
    await page.waitForTimeout(500);
    load.requests.push({ ...load.requests[0], id: 'asked-' + count });
    await tell('help', load.requests.at(-1));
    await says(++count);
  }
});

test('one lost answer changes nothing on Home', async t => {
  const { page, tell } = await open(t, ''), next = page.locator('.hm-part[data-key=next]'), badge = page.locator('#nav .badge').first(), count = await badge.innerText();
  await next.waitFor();
  await page.route('**/api/schedules', route => route.abort());
  await page.evaluate('{ const now = Date.now; Date.now = () => now() + 60_000; }');
  await tell('summary');
  await page.waitForTimeout(1200);
  assert.deepEqual([await badge.innerText(), await next.count()], [count, 1]);
});

test('a console that gets no answer says so, and is up to date again as soon as it does', async t => {
  for (const [name, form] of [['desktop', undefined], ['phone', PHONE]] as const) {
    const { page, load, errors } = await open(t, '', form ? { form } : {});
    const lost = page.locator('#lost'), clock = page.locator('.hm [data-elapsed]:visible').first();
    assert.ok(await lost.isHidden());
    await page.route(/\/api\//, route => route.abort());
    await page.evaluate('down = true; cut()');
    await lost.getByText('No answer from Waymark since').waitFor();
    const at = (await lost.boundingBox())!, stood = await clock.innerText(), { width, height } = page.viewportSize()!;
    assert.ok(at.x >= 0 && at.x + at.width <= width && at.y + at.height <= height, `${name}: in sight`);
    for (const link of await page.locator('#nav-links a:visible').all()) { const box = (await link.boundingBox())!; assert.ok(box.y >= at.y + at.height || box.y + box.height <= at.y, `${name}: and over nothing`); }
    await page.waitForTimeout(2200);
    assert.equal(await clock.innerText(), stood, 'no clock runs for what nobody knows');
    // It is there again, and lets no browser in without a token (docs/access.md).
    await page.unroute(/\/api\//);
    await page.route(/\/api\//, route => route.fulfill({ status: 401, json: { error: 'This Waymark requires an access token', code: 'TOKEN_REQUIRED' } }));
    await lost.getByText('Waymark now asks for an access token').waitFor();

    Object.assign(load.running[0], { name: 'Went on alone' });
    await page.unroute(/\/api\//);
    await page.evaluate('down = false');
    await page.getByText('Went on alone').first().waitFor();
    assert.ok(await lost.isHidden());
    assert.deepEqual(errors, []);
  }
});

test('why an act failed can be read until the next press, whatever is read again meanwhile', async t => {
  // Schedules are read again every other second while one of them runs.
  const { page, tell, go } = await open(t, 'tabs?open=1', { change: load => { load.schedules[1].last.status = 'running'; } }), why = page.getByRole('alert').getByText('not possible now');
  await page.route(/\/api\/(tabs\/close|schedules\/[^/]+\/run)$/, route => route.fulfill({ status: 500, json: { error: 'not possible now' } }));
  await page.locator('.wl-pane [data-do=close]').click();
  await why.waitFor();
  const read = page.waitForResponse('**/api/tabs');
  await tell('summary');
  await read;
  await page.waitForTimeout(300);
  assert.ok(await why.isVisible());
  await go('schedules?open=plan0');
  await page.locator('.wl-pane [data-do=run]').click();
  await why.waitFor();
  await page.waitForResponse(/\/api\/schedules\?/);
  await page.waitForTimeout(300);
  assert.ok(await why.isVisible());
  await page.locator('.wl-pane [data-shut]').click();
  await why.waitFor({ state: 'detached' });
});

/** What is written in a field is marked to write something else, and the mouse let go outside the box around it. */
async function markPast(page: Page, field: Locator) {
  const box = (await field.boundingBox())!, y = box.y + box.height / 2;
  await page.mouse.move(box.x + 60, y);
  await page.mouse.down();
  await page.mouse.move(20, y, { steps: 4 });
  await page.mouse.up();
}

test('a dialog, and the search, stay open when words are marked past their edge', async t => {
  const { page } = await open(t, 'network'), name = page.locator('#prof-new-label'), find = page.locator('.fd input'), dialog = page.getByRole('dialog');
  await page.locator('.wl-top [data-do=new]').click();
  await name.fill('A shop with a long name');
  await markPast(page, name);
  assert.ok(await name.isVisible());
  assert.equal(await name.inputValue(), 'A shop with a long name');
  await page.mouse.click(20, 20);
  await dialog.waitFor({ state: 'detached' });
  await page.keyboard.press('Control+k');
  await find.fill('orders');
  await markPast(page, find);
  assert.ok(await find.isVisible());
  await page.mouse.click(20, 20);
  await find.waitFor({ state: 'hidden' });
});

test('Tab stays in an open dialog', async t => {
  const { page } = await open(t, 'network');
  await page.locator('.wl-top [data-do=new]').focus();
  await page.keyboard.press('Enter');
  await page.getByRole('dialog').waitFor();
  for (let i = 0; i < 20; i++) {
    await page.keyboard.press('Tab');
    assert.ok(await page.evaluate(`document.activeElement === document.body || Boolean(document.activeElement.closest('#layer'))`), `after ${i + 1}`);
  }
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate('document.activeElement.dataset.do'), 'new', 'back to where it was opened');
});

test('a menu is used with the arrows and gives the focus back', async t => {
  const { page } = await open(t, 'network');
  const button = page.locator('.wl-top [data-do=files]'), menu = page.getByRole('menu'), at = () => page.evaluate(`[...document.querySelectorAll('.menu button')].indexOf(document.activeElement)`);
  await button.focus();
  await page.keyboard.press('Enter');
  const last = await menu.getByRole('menuitem').count() - 1, seen = [];
  for (const key of ['ArrowDown', 'End', 'ArrowDown', 'ArrowUp', 'Home']) { await page.keyboard.press(key); seen.push(await at()); }
  assert.deepEqual(seen, [1, last, 0, last, 0]);
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate('document.activeElement.dataset.do'), 'files');
  await button.click();
  await button.click();
  assert.equal(await menu.count(), 0, 'the button that opened it closes it');
});

test('a menu that is higher than a phone held sideways can be read to its end', async t => {
  const { page } = await open(t, 'history', { form: { ...PHONE, viewport: { width: 780, height: 360 } } });
  await page.locator('[data-arrange]').tap();
  const items = page.getByRole('menuitem');
  for (const item of [items.last(), items.first()]) {
    await item.scrollIntoViewIfNeeded();
    const box = (await item.boundingBox())!;
    assert.ok(box.y >= 0 && box.y + box.height <= 360, `at ${box.y}`);
  }
});

/** The questions of the safety policy that wait for a yes. */
async function questions(t: TestContext, hash: string, form?: BrowserContextOptions) {
  const ask = (requestId: string, targetLabel: string) => ({ requestId, actionKind: 'click', targetLabel, url: 'https://shop.test/', remainingMs: 60_000, signals: [], reasons: ['It cannot be undone'], draftPreview: [] });
  const wait = { pending: [] as ReturnType<typeof ask>[], ms: 0 }, opened = await open(t, hash, { form, change: (_load, page) => late(page, /\/api\/safety\/pending$/, () => ({ pending: wait.pending }), () => wait.ms) });
  await opened.page.route('**/decide', route => { const id = route.request().url().split('/').at(-2)!; decided.push(id); wait.pending = wait.pending.filter(({ requestId }) => requestId !== id); return route.fulfill({ json: { ok: true } }); });
  const decided: string[] = [];
  return { ...opened, ask, wait, decided, panel: opened.page.locator('.confirm-panel') };
}

test('one press answers one question, and not the next one that takes its place', async t => {
  const { page, tell, panel, ask, wait, decided } = await questions(t, ''), allow = panel.locator('[data-decide=allow]');
  wait.pending = [ask('one', 'Publish'), ask('two', 'Pay 480')];
  await tell('safety.confirm_required');
  await allow.click({ trial: true });
  const at = (await allow.boundingBox())!;
  await allow.click();
  await panel.getByText('Pay 480').waitFor();
  await page.mouse.click(at.x + at.width / 2, at.y + at.height / 2); // the second press of a double click
  await page.waitForTimeout(200);
  assert.deepEqual(decided, ['one'], 'nobody has read the second one yet');
  await allow.click();
  await panel.waitFor({ state: 'hidden' });
  assert.deepEqual(decided, ['one', 'two']);
});

test('a question whose time runs is seen above an open dialog', async t => {
  for (const form of [undefined, PHONE]) {
    const { page, tell, panel, ask, wait, decided } = await questions(t, 'network', form);
    await page.locator('.wl-top [data-do=new]').click();
    wait.pending = [ask('one', 'Delete')];
    await tell('safety.confirm_required');
    await panel.getByText('Delete').waitFor();
    if (form) {
      const dialog = (await page.getByRole('dialog').boundingBox())!, card = (await panel.boundingBox())!;
      assert.ok(dialog.y >= 0 && dialog.y + dialog.height <= card.y + 1, 'and the form stays in reach above it');
    }
    await panel.locator('[data-decide=deny]').click();
    await panel.waitFor({ state: 'hidden' });
    assert.deepEqual(decided, ['one']);
    assert.ok(await page.getByRole('dialog').isVisible());
  }
});

test('the answers to a question stand in their buttons on a small phone, in every language', async t => {
  for (const locale of ['de', 'en', 'es', 'fr', 'ja', 'ko', 'pt', 'zh-CN', 'zh-TW']) {
    const { tell, panel, ask, wait } = await questions(t, '', { ...PHONE, viewport: { width: 360, height: 780 }, locale });
    wait.pending = [ask('one', 'Publish')];
    await tell('safety.confirm_required');
    await panel.waitFor();
    assert.deepEqual(await panel.locator('button').evaluateAll(all => all.filter(button => button.scrollWidth > button.clientWidth).map(button => button.textContent)), [], locale);
  }
});

test('a question that is over does not come back with an answer that was asked for before', async t => {
  const { page, tell, panel, ask, wait } = await questions(t, '');
  Object.assign(wait, { pending: [ask('one', 'Send')], ms: 600 });
  await tell('safety.confirm_required');
  await page.waitForTimeout(100);
  Object.assign(wait, { pending: [], ms: 0 });
  await tell('safety.confirm_resolved');
  await page.waitForTimeout(1200);
  assert.ok(await panel.isHidden());
});

test('every time of the console is in the zone that was chosen, and every day begins there', async t => {
  // It is 01:30 in Tokyo, still yesterday noon in New York.
  const time = Date.parse('2026-12-28T16:30:00Z');
  const { page, load, go } = await open(t, 'history?open=done0', {
    form: { viewport: { width: 1440, height: 900 }, timezoneId: 'America/New_York' }, timezone: 'Asia/Tokyo',
    change: async (load, page) => {
      await page.clock.setFixedTime(time);
      load.running.length = 0;
      load.ended.forEach((task, i) => Object.assign(task, { startedAt: new Date(time - (i * 3 + 1) * 3_600_000).toISOString(), endedAt: new Date(time - (i * 3 + 1) * 3_600_000 + 60_000).toISOString() }));
    }
  });
  assert.match(await page.locator('.wl-pane .wl-dl').innerText(), /00:30/);
  assert.deepEqual(await page.locator('.wl-g button span').evaluateAll(heads => heads.slice(0, 2).map(head => head.textContent)), ['Today', 'Yesterday']);
  await page.locator('.wl-pane [data-shut]').click();
  assert.match(await page.locator(`.wl-table [data-row="${load.ended[0].id}"]`).innerText(), /00:30/);
  assert.match(await page.locator(`.wl-table [data-row="${load.ended[1].id}"]`).innerText(), /21:30/);
  await go('');
  await page.locator('.hm').waitFor();
  assert.equal(await page.locator('h1').first().innerText(), await page.evaluate(`WaymarkI18n.t('夜深了')`));
});

test('the day and how long a tab is idle go on in a console where nothing happens', async t => {
  const noon = new Date().setHours(12, 0, 0, 0), { page, load, go } = await open(t, 'history', { change: async (load, page) => { load.running[0].startedAt = new Date(noon).toISOString(); await page.clock.install({ time: noon }); } });
  const day = page.locator('.wl-table .wl-g').first();
  await day.getByText('Today').waitFor();
  await page.clock.fastForward(86_400_000);
  await day.getByText('Yesterday').waitFor();
  await go('tabs');
  const tab = load.tabList.tabs[1], row = rowOf(page, String(tab.id));
  await row.getByText('min').waitFor();
  tab.idleMs = 5 * 3_600_000;
  await page.clock.fastForward(60_000);
  await row.getByText('5 h').waitFor();
});

test('a setting that was just changed is not set back by an answer from before', async t => {
  let first: string | undefined, wait = 0;
  const { page, go } = await open(t, 'settings?section=tabs', { change: async (_load, page) => {
    page.on('response', async response => { if (response.url().endsWith('/api/settings') && response.request().method() === 'GET') first ??= await response.text(); });
    // What it is when somebody asks, and then on its way for a while.
    await page.route(/\/api\/settings$/, async route => {
      if (route.request().method() !== 'GET' || !wait) { await route.fallback(); return; }
      await new Promise(done => setTimeout(done, wait));
      await route.fulfill({ contentType: 'application/json', body: first });
    });
  } });
  const box = page.locator('#tidy-on-finish'), was = await box.isChecked();
  await go('history');
  await page.locator('.wl.tk').waitFor();
  wait = 700;
  await go('settings?section=tabs');
  await page.locator('[data-setting="tidy-on-finish"] .switch').click();
  await page.waitForTimeout(100);
  wait = 0;
  assert.equal(await box.isChecked(), !was);
  await page.waitForTimeout(1200);
  assert.equal(await box.isChecked(), !was, 'what was saved is what is shown');
});

test('a console that stays open for days gathers nothing from visit to visit', async t => {
  const { page, go } = await open(t, '', { change: (_load, page) => page.addInitScript(`globalThis.left = {}; for (const kind of [MediaQueryList, Window]) { const add = kind.prototype.addEventListener; kind.prototype.addEventListener = function (type, ...rest) { left[type] = (left[type] ?? 0) + 1; return add.call(this, type, ...rest); }; }`) });
  for (const hash of ['network', 'settings']) { await go(hash); await page.waitForTimeout(300); }
  const count = () => page.evaluate('({ change: left.change, sync: left["waymark-sync"] })'), after = await count();
  for (let i = 0; i < 4; i++) for (const hash of ['network', 'settings']) { await go(hash); await page.waitForTimeout(150); }
  assert.deepEqual(await count(), after);
});

test('a task that is slow to answer does not come up under the address of the next one', async t => {
  const steps = (name: string) => Array.from({ length: 160 }, (_, i) => ({ id: name + i, at: now(), action: 'click', text: `${name} step ${i}`, status: 'success' }));
  const first = Promise.withResolvers<void>();
  const { page, go } = await open(t, 'history', { change: (load, page) => page.route('**/api/tasks/working*', async route => {
    const url = new URL(route.request().url()), id = url.pathname.split('/').pop()!;
    if (id === 'working0') await first.promise;
    const all = steps(id), newest = Number(url.searchParams.get('steps'));
    await route.fulfill({ json: { task: load.running.find(task => task.id === id), steps: newest ? all.slice(0, newest) : all, stepsTotal: all.length, tabs: [] } });
  }) });
  const opened = page.waitForRequest(url => url.url().includes('/api/tasks/working0?'));
  await go('history/working0');
  const stale = await opened;
  await go('history/working1');
  await page.getByText('working1 step 0').waitFor();
  first.resolve();
  await (await stale.response())!.finished();
  assert.equal(await page.locator('.step').count(), 150);
  await page.getByRole('button', { name: /earlier/i }).click();
  await page.getByText('working1 step 159', { exact: true }).waitFor();
  assert.equal(await page.locator('.step .what', { hasText: 'working0' }).count(), 0);
  assert.equal(await page.locator('.step').count(), 160);
});

test('the audit page shows the record that was chosen last, and counts today by the clock of the reader', async t => {
  const context = await browser.newContext({ locale: 'en', timezoneId: 'Asia/Shanghai' }), page = await context.newPage(), served = consoleLoad(1);
  t.after(() => context.close());
  await serveConsole(page, served);
  // 07:00 on 29 December in Shanghai; in UTC it is still the 28th.
  const time = Date.parse('2026-12-28T23:00:00Z'), event = (id: string, timestamp: string) => ({ id, timestamp, action: 'click', status: 'failure', session: 'one', target: { ref: id } });
  await page.clock.setFixedTime(time);
  const events = [event('new', '2026-12-28T22:30:00Z'), event('old', '2026-12-28T15:00:00Z')];
  await page.route('**/audit', route => route.fulfill({ contentType: 'text/html', body: dashboardHtml('en') }));
  await page.route('**/api/audit/events**', async route => {
    const id = new URL(route.request().url()).pathname.split('/')[4];
    if (id === 'old') await new Promise(done => setTimeout(done, 500));
    await route.fulfill({ json: id ? { event: events.find(one => one.id === id) } : events }).catch(() => undefined);
  });
  await page.route('**/api/status', route => route.fulfill({ json: { uiLanguage: 'en', clipboardProvider: 'system', ambientMouse: { enabled: false }, todayActions: 1, session: 'one', challenges: [] } }));
  await page.goto('http://waymark.test/audit');
  await page.locator('.row[data-id=old]').click();
  await page.locator('.row[data-id=new]').click();
  await page.waitForTimeout(900);
  assert.match(await page.locator('#detail').innerText(), /"ref":"new"/);
  assert.equal(await page.locator('#t-fail').innerText(), '1');
});

test('the page of the sessions shows the one that was chosen last, and leaves alone what has not changed', async t => {
  const context = await browser.newContext({ locale: 'en', timezoneId: 'America/New_York' }), page = await context.newPage();
  t.after(() => context.close());
  await serveConsole(page, consoleLoad(1));
  await page.clock.install({ time: Date.parse('2026-12-28T17:00:00Z') });
  const session = (key: string) => ({ key, agent: 'codex', agentLabel: 'Codex', label: `Session ${key}`, identity: 'declared', start: '2026-12-28T15:00:00Z', end: '2026-12-28T16:30:00Z', durationMs: 5_400_000, actions: 1, failures: 0, tokensEstimated: 900, tabs: [], hosts: [] });
  const agents = [{ agent: 'codex', label: 'Codex', identity: { declared: 2 }, actions: 2, failures: 0, lastSeen: '2026-12-28T16:30:00Z', sessions: [session('slow'), session('quick')] }];
  await page.route('**/legacy/agents', route => route.fulfill({ contentType: 'text/html', body: agentsHtml('en', 'Asia/Tokyo') }));
  await page.route(/\/api\/agents\?/, route => route.fulfill({ json: { agents } }));
  await page.route('**/api/sessions/*', async route => {
    const key = new URL(route.request().url()).pathname.split('/')[3];
    if (key === 'slow') await new Promise(done => setTimeout(done, 500));
    await route.fulfill({ json: { session: session(key), tabs: [], timeline: [{ id: key, timestamp: '2026-12-28T16:30:00Z', action: 'navigate', status: 'success' }] } }).catch(() => undefined);
  });
  await page.goto('http://waymark.test/legacy/agents');
  const detail = page.locator('#detail'), step = detail.locator('.step');
  await page.locator('[data-key=slow]').click();
  await page.locator('[data-key=quick]').click();
  await page.waitForTimeout(900);
  assert.equal(await detail.locator('h2').innerText(), 'Session quick');
  assert.match(await step.innerText(), /^01:30:00/, 'in the zone that was chosen');
  await step.evaluate(node => { node.dataset.mine = ''; });
  const read = page.waitForResponse('**/api/sessions/quick');
  await page.clock.fastForward(20_000);
  await read;
  await page.waitForTimeout(200);
  assert.equal(await step.getAttribute('data-mine'), '');
});

test('the page of automations stays in the hands while a run goes on, and one that begins elsewhere stands above it', async t => {
  let step = 1;
  const recipe = (id: string, name: string, more: object) => ({ id, name, description: `What ${name} does`, version: '1.0.0', effects: 'draft', sites: ['shop.example'], phases: [{ name: 'read', title: 'Read', effect: 'read' }, { name: 'fill', title: 'Fill', effect: 'draft' }], inputs: { type: 'object', properties: {}, required: [] }, permissions: [], installed: { version: '1.0.0', hash: 'h' }, ...more });
  const run = (id: string, recipe: string, more: object) => ({ run: id, recipe: { id: recipe }, status: 'running', startedAt: '2026-12-28T10:00:00.000Z', profile: 'default', grant: 'draft', checks: [], phases: [{ name: 'read', effect: 'read', status: step > 2 ? 'done' : 'running' }, { name: 'fill', effect: 'draft', status: step > 2 ? 'running' : 'waiting' }], phase: step > 2 ? 'fill' : 'read', ...more });
  const runs = () => [...(step > 3 ? [run('later', 'site.orders', {})] : []), run('orders', 'site.orders', {}), run('prices', 'mine.prices', { programs: {}, counted: { done: step, total: 9, now: `shop ${step}` } })];
  const { page, errors } = await open(t, 'automations', { change: async (_load, page) => {
    await page.route(/\/api\/recipes\?/, route => route.fulfill({ json: { recipes: [recipe('mine.prices', 'Prices', { mounted: { file: 'prices.py', own: true } }), recipe('site.orders', 'Orders', {})], runs: runs(), proposals: [] } }));
    await page.route(/\/api\/recipes\/runs\/prices\/log/, route => route.fulfill({ json: { text: Array.from({ length: step }, (_, i) => `10:00:0${i} looking at shop ${i}`).join('\n'), more: 0 } }));
  } });
  const on = async () => { step++; await page.getByText(`looking at shop ${step - 1}`).waitFor(); }, stop = (id: string) => page.locator(`.rc-run[data-run="${id}"] [data-rc="stop"]`);
  await page.getByText('looking at shop 0').waitFor();
  for (const id of ['orders', 'prices']) { await stop(id).focus(); await on(); assert.equal(await page.evaluate(`document.activeElement.closest('[data-run]')?.dataset.run`), id, `after step ${step}`); }
  await page.evaluate(`getSelection().selectAllChildren([...document.querySelectorAll('.rc-mine p')].find(node => node.textContent === 'What Prices does'))`);
  await on();
  assert.equal(await page.evaluate('getSelection().toString()'), 'What Prices does');
  assert.equal(await page.locator('.rc-top .rc-run').first().getAttribute('data-run'), 'later');
  assert.deepEqual(errors, []);
});
