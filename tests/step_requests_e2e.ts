// b79, the example of #38: somebody looks at a task, presses the step that sent a form, and sees the request to the
// interface with its two fields and its 403, the statistics of the page apart from it, and copies a report without values.
// On a phone and on a desktop, in Chinese and in English; in English where AIs may only use their own tabs, which keeps nothing from a person (#507).
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { reading } from './fixtures/consoleChecks.js';
import { consoleLook } from './fixtures/consoleLook.js';
import { eventually, waymarkHarness } from './fixtures/waymarkServer.js';

const out = process.env.WAYMARK_E2E_SHOTS ?? join(tmpdir(), 'waymark-step-requests');
mkdirSync(out, { recursive: true });
/** The interface is on another host than the form, as is usual: the browser asks first whether it may. */
const FORM = `<title>Form</title><h1>Book a room</h1><form id=f><input name=city aria-label=City><input name=note aria-label=Note><button type=button id=go>Submit</button></form><p id=said></p><script>
const api = 'http://localhost:' + location.port;
setInterval(() => navigator.sendBeacon('/statistics?visitor=4711471147114711', 'seen'), 600);
go.onclick = async () => {
  const answer = await fetch(api + '/v1/rooms/90210/submit', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ city: f.city.value, note: f.note.value }) });
  said.textContent = answer.ok ? 'Booked' : 'Access restricted';
};</script>`;
const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
const h = await waymarkHarness(({ method, url }) => url.startsWith('/v1/') ? method === 'OPTIONS' ? { json: {}, headers: cors } : { json: { error: { code: 'restricted' } }, status: 403, headers: cors } : url.startsWith('/statistics') ? { json: {} } : { html: FORM });
const problems: string[] = [], look = consoleLook(out, problems), agent = await h.agent('codex');
const same = (what: string, seen: unknown, wanted: unknown) => { if (JSON.stringify(seen) !== JSON.stringify(wanted)) problems.push(`${what}: ${JSON.stringify(seen)}, and not ${JSON.stringify(wanted)}`); };

const opened = await agent.call('tabs', { action: 'new', url: `${h.base}/` }), tab = Number(opened.data.id ?? opened.data.page);
assert.ok(opened.ok && tab, opened.text);
const filled = await agent.call('act', { page: tab, kind: 'fill', selector: '[name=city]', value: 'Lisbon' });
assert.ok(filled.ok, filled.text);
const sent = await agent.call('act', { page: tab, kind: 'click', selector: '#go' });
assert.ok(sent.ok, sent.text);
const { tasks: [task] } = (await h.api('/api/tasks')).body as { tasks: Array<{ id: string }> };
const click = sent.data.traceId as string;
await eventually(async () => (await h.api('/api/requests', { action: 'steps', task: task.id })).body.steps?.[click]?.refused === 1, 'the refusal in the record');
assert.equal((await h.api('/api/requests', { action: 'steps', task: 'none' })).status, 400);
assert.equal((await h.api('/api/requests', { action: 'steps' })).status, 400);

const browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') });
for (const language of ['zh-CN', 'en'] as const) for (const phone of [true, false]) {
  h.config.uiLanguage = language;
  h.config.taskSettings = { ...h.config.taskSettings!, forbidCrossTask: language === 'en' };
  const english = language === 'en', tag = `${language}-${phone ? 'phone' : 'desktop'}`;
  const context = await browser.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 }, isMobile: phone, hasTouch: phone, locale: language, permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await context.newPage(), step = (id: string) => page.locator(`.step[data-key="step:${id}"]`), press = async (selector: string) => { const it = step(click).locator(selector); await (phone ? it.tap() : it.click()); };
  await page.addInitScript('globalThis.__name = value => value');
  page.on('pageerror', error => problems.push(`${tag}: ${error.message}`));
  // By way of the history, as somebody comes to it later.
  await page.goto(`${h.waymark}/home#/history?open=${task.id}`);
  const steps = page.locator('.wl-pane [data-f="steps"]');
  await steps.waitFor();
  await (phone ? steps.tap() : steps.click());
  await step(click).locator('.rq-open').waitFor({ timeout: 15_000 }).catch(async error => { await page.screenshot({ path: join(out, `${tag}-nothing.png`) }); throw new Error(`${tag}: ${page.url()}: ${error}\n${JSON.stringify((await h.api('/api/requests', { action: 'steps', task: task.id })).body)}`); });
  same(`${tag}: the steps that asked for something`, await page.locator('.rq-open').allInnerTexts().then(list => list.slice(0, 2).map(text => text.replace(/\s+/g, ' ').trim())), english ? ['1 request', '1 request · 1 refused'] : ['请求 1', '请求 1 · 1 个被拒']);
  await look(page, `${tag}-closed`, english, phone);

  await press('.rq-open');
  await step(click).locator('.rq-acts').waitFor();
  const [request, ...others] = await step(click).locator('.rq>.rq-one').all();
  same(`${tag}: one request`, others.length, 0);
  same(`${tag}: open, as it was the first to be refused`, await request.getAttribute('open'), '');
  const told = (await request.innerText()).replace(/\s+/g, ' ');
  for (const part of ['POST', '403', 'localhost', '/v1/rooms/90210/submit', 'city', 'Lisbon', 'note', english ? 'empty' : '空的', english ? 'first to be refused' : '最先被拒的', '"code":"restricted"']) if (!told.includes(part)) problems.push(`${tag}: the request does not say ${part}: ${told}`);
  if (/statistics/.test(told)) problems.push(`${tag}: the statistics are told as the step's`);
  await press('.rq-apart>summary');
  const beside = (await step(click).locator('.rq-apart').innerText()).replace(/\s+/g, ' ');
  if (!beside.includes('/statistics') || !beside.includes(english ? 'the page reports in the background' : '页面在后台上报')) problems.push(`${tag}: the statistics do not stand apart: ${beside}`);
  await step(click).scrollIntoViewIfNeeded();
  await look(page, `${tag}-open`, english, phone);
  const { faint } = await reading(page);
  if (faint.length) problems.push(`${tag}: hard to read: ${faint.join('; ')}`);

  await press('[data-act="step-report"]');
  await page.waitForFunction(said => document.querySelector('#toast,.toast')?.textContent?.includes(said), english ? 'nothing that was filled in' : '没有填写的内容', { timeout: 5000 }).catch(() => problems.push(`${tag}: nobody says that it was copied`));
  const report = await page.evaluate(() => navigator.clipboard.readText());
  for (const part of [`POST localhost:${new URL(h.base).port}/v1/rooms/…/submit → 403`, 'city: ', 'note: ', '/statistics']) if (!report.includes(part)) problems.push(`${tag}: the report lacks ${part}:\n${report}`);
  for (const value of ['Lisbon', '90210', '4711', 'restricted', 'Book a room']) if (report.includes(value)) problems.push(`${tag}: the report has ${value}:\n${report}`);
  if (english && !phone) console.log(report);
  await press('.rq-open');
  same(`${tag}: closed again`, await step(click).locator('.rq').count(), 0);

  // A step that comes while somebody looks at the task gets its requests as well, and nothing that is open closes.
  await press('.rq-open');
  await step(click).locator('.rq-acts').waitFor();
  // Another note each time: the same press again and again would be taken for a loop.
  await agent.call('act', { page: tab, kind: 'fill', selector: '[name=note]', value: tag });
  const again = await agent.call('act', { page: tab, kind: 'click', selector: '#go' });
  await step(again.data.traceId as string).locator('.rq-open').waitFor({ timeout: 15_000 }).catch(() => problems.push(`${tag}: a new step does not get its requests: ${again.text}`));
  same(`${tag}: what was open stays open`, await step(click).locator('.rq-acts').count(), 1);
  await context.close();
}
await browser.close();
console.log(problems.length ? `PROBLEMS\n${problems.join('\n')}` : 'A step tells what it sent, what was refused, and what the page did of itself');
console.log(out);
await agent.close().catch(() => undefined);
await Promise.race([h.close(), new Promise(done => setTimeout(done, 5000))]);
process.exit(problems.length ? 1 : 0);
