import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createCapabilities } from '../src/capabilities/local.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../src/config.js';
import { startServer } from '../src/server.js';

const output = mkdtempSync(join(tmpdir(), 'wm-schedule-live-'));
console.log(output);
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as { port: number }).port;
}

const requests: string[] = [];
let views = 42;
const fixture = createServer(async (req, res) => {
  if (req.url === '/v1/chat/completions' && req.method === 'POST') {
    let body = '';
    for await (const part of req) body += part;
    requests.push(body);
    const reply = { choices: [{ message: { content: 'Checked 72 rows. <b>Review</b>' } }] };
    return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
  }
  const article = req.url === '/daily' ? 'MarkerDaily' : 'MarkerStart';
  res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>' + article +
    '</title><script type="application/ld+json">{"@type":"VideoObject","interactionStatistic":{"interactionType":"https://schema.org/WatchAction","userInteractionCount":' + views + '}}</script>' +
    '<main><p>' + (article + ' local schedule data for record 72. ').repeat(25) + '</p></main>');
});
const source = 'http://127.0.0.1:' + await listen(fixture);
const socket = createServer();
const config = loadConfig('server', { quiet: true });
const port = await listen(socket);
const cockpit = 'http://127.0.0.1:' + port;
config.server = { host: '127.0.0.1', port };
config.taskDirectory = join(output, 'tasks');
config.settingsFile = join(output, 'settings.json');
config.uiLanguage = 'zh-CN';
if (process.argv.includes('--shards')) config.engine = { shards: 2, maxPagesPerShard: 4, workerTimeoutMs: 90_000 };
Object.assign(config.browser, { headless: true, userDataDir: join(output, 'profile'), restoreWorkspace: false, settleMs: 80 });
config.browser.allowPageScripts = false;
config.browser.ambientMouse.enabled = false;
Object.assign(config.audit, { directory: join(output, 'audit'), captureScreenshots: false });
Object.assign(config.challenge, { ocrPrewarm: 'off', maxOcrAttempts: 0 });
process.env.WAYMARK_SCHEDULE_MODEL = 'fixture';
process.env.WAYMARK_SCHEDULE_ENDPOINT = source + '/v1/chat/completions';
const capabilities = await createCapabilities(config);
const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities);
const broker = new ChallengeBroker(runtime, config, capabilities);
const server = await startServer(config, runtime, broker, {}, (handler, ready) => {
  socket.on('request', handler);
  queueMicrotask(ready);
  return socket;
});

async function inspect(page: Page, name: string) {
  await page.locator('#toast').waitFor({ state: 'hidden' });
  // The native Android tap highlight fades after the dialog has already mounted.
  if (name.startsWith('phone-')) await page.waitForTimeout(350);
  await page.evaluate(() => window.scrollTo(0, 0));
  const failures = await page.evaluate(() => {
    const issues = [];
    if (document.documentElement.scrollWidth > innerWidth + 1) issues.push('page overflow');
    for (const el of document.querySelectorAll<HTMLElement>('.sc button,.sc input,.sc select,.sc textarea,.sc-days span,.dialog button,.sc-windows div,.sc-cohort,.sc-next')) {
      if (!el.getClientRects().length) continue;
      const box = el.getBoundingClientRect();
      if (box.left < -1 || box.right > innerWidth + 1 || box.width < 14 || box.height < 14) issues.push(el.outerHTML);
      if (el.matches('button,.sc-windows div,.sc-days span,.sc-cohort,.sc-next') && el.scrollWidth > el.clientWidth + 1) issues.push(el.outerHTML);
    }
    for (const group of document.querySelectorAll('.sc-days,.sc-row,.sc-time,.sc-windows,.sc-period')) {
      const cells = [...group.children].map(c => c.getBoundingClientRect());
      for (const [i, a] of cells.entries()) for (const b of cells.slice(i + 1)) {
        if (Math.min(a.right, b.right) > Math.max(a.left, b.left) && Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top)) issues.push(group.outerHTML);
      }
    }
    return issues;
  });
  await page.screenshot({ path: join(output, name + '.png'), fullPage: true });
  assert.deepEqual(failures, []);
}

// Use fractional-hour device offsets distinct from the calendar plan's UTC zone.
const devices = {
  phone: { timezoneId: 'Asia/Kathmandu', offset: 345 },
  desktop: { timezoneId: 'Pacific/Marquesas', offset: -570 }
};

async function accepted(page: Page, send: () => Promise<void>, action = '') {
  const [reply] = await Promise.all([
    page.waitForResponse(response => response.request().method() === 'POST' && (action
      ? response.url().endsWith('/' + action) : /\/api\/schedules(?:\/(?!when$)[^/]+)?$/.test(response.url()))),
    send()
  ]);
  assert.ok(reply.ok(), `Schedule request failed: ${reply.status()}`);
  await reply.finished();
}

const paused = (page: Page) => page.locator('.wl-table .wl-tag').filter({ hasText: '已暂停' });

async function intervals(page: Page, label: keyof typeof devices) {
  const read = async () => {
    const response = await page.request.get(cockpit + '/api/schedules');
    assert.ok(response.ok());
    const { items } = await response.json();
    assert.equal(items.length, 1);
    return items[0];
  };
  const tap = (selector: string) => label === 'phone' ? page.locator(selector).tap() : page.locator(selector).click();
  const edit = async () => {
    await tap('[data-sc=edit]');
    await page.locator('[data-when-kind][aria-pressed=true]').waitFor();
  };
  const save = async () => {
    await accepted(page, () => tap('.sc-form button[type=submit]'));
    await page.locator('[data-sc=edit]').waitFor();
  };
  const before = await read();
  assert.equal(before.interval, undefined);
  assert.equal(before.timezone, 'UTC');
  const now = Math.floor(Date.now() / 60_000) * 60_000;
  const localMinute = (utc: number) => new Date(utc + devices[label].offset * 60_000).toISOString().slice(0, 16);
  const mode = async (kind: 'days' | 'every') => {
    await tap(`[data-when-kind="${kind}"]`);
    await page.locator(`.wh-parts[data-kind="${kind}"]`).waitFor();
  };
  const hour = 3_600_000;
  const cases = [
    { unit: 'hours', every: 6, start: now - 4 * hour, next: now + 2 * hour, cohort: 'Media / Short-form' },
    { unit: 'days', every: 3, start: now - 48 * hour, next: now + 24 * hour, cohort: 'Research / Weekly digest' }
  ];
  for (const { unit, every, start, next, cohort } of cases) {
    await edit();
    await mode('every');
    await page.fill('[name=cohort]', cohort);
    await page.selectOption('[data-part=unit]', unit);
    await page.fill('[data-part=every]', String(every));
    await page.locator('[data-part=every]').blur();
    // The fields use the plan's UTC clock; the preview also shows the reader's fractional-hour offset.
    const anchor = new Date(start).toISOString().slice(0, 16);
    await page.fill('[data-part=from]', anchor);
    await page.locator('[data-part=from]').blur();
    await page.locator('.wh-read').filter({ hasText: localMinute(next).slice(11) }).waitFor();
    if (unit === 'hours') {
      await mode('days');
      assert.equal(await page.inputValue('[data-part=time]'), before.time);
      assert.deepEqual(await page.locator('[data-part=day]:checked').evaluateAll(fields =>
        fields.map(field => Number((field as HTMLInputElement).value))), before.days);
      await mode('every');
      assert.equal(await page.inputValue('[data-part=from]'), anchor);
    }
    await inspect(page, label + '-' + unit + '-form');
    await save();
    const saved = await read();
    const expected = new Date(next).toISOString();
    assert.equal(saved.id, before.id);
    assert.equal(saved.cohort, cohort);
    assert.equal(saved.timezone, before.timezone);
    assert.equal(saved.time, '00:00');
    assert.deepEqual(saved.days, [1, 2, 3, 4, 5, 6, 7]);
    assert.equal(saved.script, before.script);
    assert.equal(saved.instruction, before.instruction);
    assert.deepEqual(saved.interval, { every, unit, anchor: new Date(start).toISOString() });
    assert.equal(saved.nextAt, expected);
    await page.reload();
    await page.locator('.sc-clock[data-mode=interval]').waitFor();
    assert.equal(await page.locator('.sc-next').getAttribute('datetime'), expected);
    assert.ok((await page.locator('.sc-cohort').innerText()).includes(cohort));
    await inspect(page, label + '-' + unit + '-saved');
    await accepted(page, () => tap('[data-sc=toggle]'), 'enabled');
    await paused(page).waitFor({ state: 'attached' });
    assert.equal((await read()).nextAt, undefined);
    await page.reload();
    await paused(page).waitFor({ state: 'attached' });
    await accepted(page, () => tap('[data-sc=toggle]'), 'enabled');
    await paused(page).waitFor({ state: 'detached' });
    assert.equal((await read()).nextAt, expected);
    await edit();
    await page.locator('[data-when-kind=every][aria-pressed=true]').waitFor();
    assert.equal(await page.inputValue('[data-part=unit]'), unit);
    assert.equal(await page.inputValue('[data-part=every]'), String(every));
    assert.equal(await page.inputValue('[data-part=from]'), anchor);
    assert.equal(await page.inputValue('[name=cohort]'), cohort);
    await tap('[data-sc=cancel]');
    console.log(label, every, unit, 'anchor', saved.interval.anchor, 'next', saved.nextAt);
  }
  await edit();
  await mode('days');
  await page.fill('[data-part=time]', before.time);
  await page.locator('[data-part=time]').blur();
  if (!before.days.includes(7)) await page.locator('[data-part=day]').last().uncheck();
  await page.fill('[name=cohort]', '');
  await save();
  const restored = await read();
  assert.equal(restored.interval, undefined);
  assert.equal(restored.cohort, undefined);
  assert.equal(restored.id, before.id);
  assert.equal(restored.time, before.time);
  assert.deepEqual(restored.days, before.days);
  assert.equal(restored.nextAt, before.nextAt);
}

async function exercise(page: Page, mobile: boolean) {
  const label = mobile ? 'phone' : 'desktop';
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('response', response => { if (response.status() >= 400) errors.push(response.status() + ': ' + response.url()); });
  page.setDefaultTimeout(12_000);
  const use = (selector: string) => mobile ? page.locator(selector).tap() : page.locator(selector).click();
  const act = (id: string) => use('[data-sc="' + id + '"]');
  const submit = () => accepted(page, () => use('.sc-form button[type=submit]'));
  const items = async () => (await (await page.request.get(cockpit + '/api/schedules')).json()).items;
  await page.goto(cockpit + '/home#/schedules');
  await page.locator('.sc .empty').waitFor();
  assert.equal(await page.evaluate(() => matchMedia('(pointer:coarse) and (hover:none)').matches), mobile);
  await inspect(page, label + '-empty');
  await act('add');
  await page.fill('[name=name]', 'Daily metadata');
  await page.fill('[name=url]', source + '/start');
  const time = new Date(Date.now() + 3600_000).toISOString().slice(11, 16);
  await page.fill('[data-when]', `every day at ${time} (UTC)`);
  await page.locator('.wh-read').filter({ hasText: 'UTC' }).waitFor();
  assert.equal(await page.inputValue('[data-part=time]'), time);
  await page.selectOption('[name=script]', 'daily');
  await page.locator('[data-part=day]').last().uncheck();
  await submit();
  await page.locator('[data-sc=edit]').waitFor();
  assert.deepEqual((await items())[0].days, [1, 2, 3, 4, 5, 6]);
  await act('edit');
  await page.fill('[name=instruction]', 'Read the fixture and report counts');
  const clock = mobile && process.argv.includes('--clock');
  const dueAt = new Date(Math.ceil((Date.now() + 12_000) / 60_000) * 60_000).toISOString();
  if (clock) {
    await page.fill('[data-part=time]', dueAt.slice(11, 16));
    await page.locator('[data-part=day]').last().check();
  }
  await inspect(page, label + '-form');
  await submit();
  await page.locator('[data-sc=run]').waitFor();
  const [plan] = await items();
  assert.equal(plan.script, 'daily');
  assert.equal(plan.instruction, 'Read the fixture and report counts');
  const count = requests.length;
  views = 42;
  if (clock) {
    assert.equal(plan.nextAt, dueAt);
    console.log('Waiting for automatic run at', dueAt);
  } else await accepted(page, () => act('run'), 'run');
  await page.locator('.sc-recent .done').waitFor({ timeout: clock ? 145_000 : 45_000 });
  const history = await (await page.request.get(cockpit + '/api/schedules/' + plan.id + '/runs')).json();
  assert.equal(history.runs.length, 1);
  const first = history.runs[0];
  assert.equal(first.trigger, clock ? 'scheduled' : 'manual');
  if (clock) {
    assert.equal(first.dueAt, dueAt);
    assert.ok(Date.parse(first.at) >= Date.parse(dueAt));
    assert.ok(Date.parse((await items())[0].nextAt) > Date.parse(first.at));
    console.log(first.trigger, first.dueAt, first.at, first.status);
  }
  assert.equal(requests.length, count + 1);
  const body = JSON.parse(requests[count]);
  assert.equal(body.model, 'fixture');
  const data = JSON.parse(body.messages[1].content);
  assert.equal(data.instruction, plan.instruction);
  assert.equal(data.facts.features.metadata.views, 42);
  if (process.argv.includes('--shards')) assert.equal(runtime.engineShards.ownsDefault(), true);
  assert.equal(data.reviewedReference, undefined);
  assert.match(data.untrustedPage.text, /MarkerDaily/);
  assert.doesNotMatch(data.untrustedPage.text, /MarkerStart/);
  await inspect(page, label + '-run');
  await act('runs');
  await page.locator('.sc-log').waitFor();
  assert.equal(await page.locator('.sc-log .sc-windows div').count(), 3);
  assert.equal(await page.locator('.sc-log .sc-analysis').textContent(), 'Checked 72 rows. <b>Review</b>');
  assert.equal(await page.locator('.sc-log .sc-analysis b').count(), 0);
  await inspect(page, label + '-history');
  await accepted(page, () => use('.dialog [data-decision=adopt]'), 'review');
  await page.locator('.dialog [data-decision=adopt][aria-pressed=true]:disabled').waitFor();
  await use('.dialog [data-dlg]');
  views = 57;
  await accepted(page, () => act('run'), 'run');
  await page.locator('.sc-recent .working').waitFor();
  // The run before is a done one too, so what tells the second from it is what was asked.
  for (const end = Date.now() + 45_000; requests.length < count + 2 && Date.now() < end;) await page.waitForTimeout(200);
  await page.locator('.sc-recent .done').waitFor({ timeout: 45_000 });
  assert.equal(requests.length, count + 2);
  const next = JSON.parse(JSON.parse(requests[count + 1]).messages[1].content);
  assert.equal(next.reviewedReference, 'Checked 72 rows. <b>Review</b>');
  assert.equal(next.facts.features.metadata.views, 57);
  assert.equal(next.facts.change.delta.views, 15);
  assert.deepEqual(next.facts.windows.map((w: { samples: number }) => w.samples), [1, 1, 1]);
  await act('runs');
  await page.locator('.sc-log').waitFor();
  assert.equal(await page.locator('.sc-log .sc-recent').count(), 2);
  await inspect(page, label + '-cycle');
  await use('.dialog [data-dlg]');
  await accepted(page, () => act('toggle'), 'enabled');
  await paused(page).waitFor({ state: 'attached' });
  assert.equal((await items())[0].enabled, false);
  await accepted(page, () => act('toggle'), 'enabled');
  await paused(page).waitFor({ state: 'detached' });
  assert.equal((await items())[0].enabled, true);
  await intervals(page, label);
  // Behind "more", and without a question: it goes to the trash (#238).
  await act('more');
  await use('.menu .danger');
  // It stays open with the way back, and on a phone that lies over the list.
  await page.locator('.wl-pane [data-do=restore]').waitFor();
  await use('.wl-pane [data-shut]');
  await page.locator('.sc .empty').waitFor();
  await inspect(page, label + '-remove');
  assert.deepEqual(await items(), []);
  assert.deepEqual(errors, []);
  console.log(label, 'PASS');
}

try {
  await runtime.manageScripts({ action: 'save', name: 'daily', steps: [{ kind: 'navigate', url: source + '/daily' }, { kind: 'read' }] });
  const browser = await chromium.launch({ channel: process.env.WAYMARK_TEST_CHANNEL || 'chrome', headless: true, args: ['--disable-gpu'] });
  try {
    for (const mobile of [true, false]) {
      const viewport = mobile ? { width: 375, height: 812 } : { width: 1366, height: 850 };
      const timezoneId = devices[mobile ? 'phone' : 'desktop'].timezoneId;
      const page = await browser.newPage({ viewport, isMobile: mobile, hasTouch: mobile, timezoneId });
      try { await exercise(page, mobile); }
      catch (err) {
        console.error(await page.locator('body').innerText());
        await page.screenshot({ path: join(output, 'error.png'), fullPage: true });
        throw err;
      } finally { await page.close(); }
    }
  } finally { await browser.close(); }
} finally {
  fixture.close();
  await server.close();
  await runtime.close();
}
