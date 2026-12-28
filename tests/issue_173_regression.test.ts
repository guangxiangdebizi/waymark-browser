import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { mock, type TestContext } from 'node:test';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../src/config.js';
import { breakerFor } from '../src/ecosystem/CircuitBreaker.js';
import { PluginRuntime } from '../src/ecosystem/PluginRuntime.js';
import { createBrowserRunner } from '../src/schedules/browser.js';
import { createModuleRunner } from '../src/schedules/module.js';
import type { Pace } from '../src/schedules/pacing.js';
import { planSchema, type Plan, type Sample } from '../src/schedules/plan.js';
import { RESULT_LIMIT } from '../src/schedules/results.js';
import { Scheduler } from '../src/schedules/scheduler.js';
import { ScheduleStore } from '../src/schedules/store.js';
import { TaskStore } from '../src/tasks/TaskStore.js';
import { accessServer } from './fixtures/accessServer.js';
import { removeDir } from './fixtures/removeDir.js';

// Issue #173: a schedule can run a trusted workflow module; what it returns is the result of the run, what it throws its failure.

const base = { enabled: true, time: '00:00', timezone: 'UTC', days: [1, 2, 3, 4, 5, 6, 7] };
const modulePlan = (module: string, more: Partial<Plan> = {}): Plan => planSchema.parse({ ...base, name: module, module, ...more });
const pagePlan = (url: string, more: Partial<Plan> = {}): Plan => planSchema.parse({ ...base, name: url, url, ...more });
const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));
async function until<T>(what: string, check: () => T | undefined | false | Promise<T | undefined | false>, ms = 20_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) { const value = await check(); if (value) return value; }
  throw new Error(`timed out waiting for ${what}`);
}

/** Modules on disk, a real store, runtime and scheduler. `page` stands in for the visits of page plans. */
function setup(t: TestContext, options: { pace?: Partial<Pace>; page?: (url: string) => Promise<Sample>; exitOf?: (visit: { url: string; profile?: string }) => string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-173-')), plugins = join(dir, 'plugins');
  mkdirSync(plugins);
  const config = { ...loadConfig('server', { quiet: true }), profiles: { shopper: {} } };
  config.browser = { ...config.browser, headless: true, userDataDir: join(dir, 'profile'), restoreWorkspace: false, settleMs: 20, showAgentPointer: false, ambientMouse: { ...config.browser.ambientMouse, enabled: false } };
  config.audit = { ...config.audit, directory: join(dir, 'audit'), captureScreenshots: false };
  config.challenge = { ...config.challenge, ocrPrewarm: 'off', maxOcrAttempts: 0 };
  config.network = { ...config.network, checkEgress: false } as typeof config.network;
  config.ecosystem = { pluginsDir: plugins, trustedModules: [] };
  const capabilities = createLocalCapabilities(config);
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities);
  const tasks = runtime.tasks = new TaskStore(join(dir, 'tasks'));
  // As the server does when a task ends.
  tasks.on('finished', (task: { id: string }, close?: boolean) => { if (close) void runtime.tidyTask(task.id); });
  const eco = new PluginRuntime(runtime, new ChallengeBroker(runtime, config, capabilities), breakerFor(runtime.audit));
  const store = new ScheduleStore(join(dir, 'schedules.sqlite'), options.exitOf);
  const scheduler = new Scheduler(store, options.page ? plan => options.page!(plan.url) : createBrowserRunner(runtime, tasks), undefined, () => true, Date.now, 60_000,
    { gapMs: 0, jitter: 0, ...options.pace }, createModuleRunner(runtime, eco, tasks), { settleMs: 0, freeMb: async () => 8000 });
  t.after(async () => {
    await scheduler.stop();
    await runtime.close();
    await tasks.flush();
    try { removeDir(dir); } catch { /* files may still be held */ }
  });
  /** Writes a workflow and, unless told otherwise, trusts it. Without a pause between its own pages, or a test would wait. */
  const write = async (id: string, body: string, trust = true, manifest: Record<string, unknown> = {}) => {
    writeFileSync(join(plugins, `${id}.mjs`), `export async function run(ctx) { ${body} }\n`);
    writeFileSync(join(plugins, `${id}.json`), JSON.stringify({ id, version: '1.0.0', module: `./${id}.mjs`, guardrails: { dwellMsRange: [1, 1] }, ...manifest }));
    if (trust) config.ecosystem!.trustedModules!.push((await eco.load(id)).module!.sha256);
  };
  /** Runs a plan by hand and gives its record. */
  const run = async (plan: Plan) => {
    const id = store.save(plan, Date.now());
    scheduler.run(id);
    return await until(`the run of ${plan.name}`, () => { const [last] = store.history(id); return last && last.status !== 'running' && last; });
  };
  return { config, runtime, tasks, eco, store, scheduler, write, run };
}

test('#173: a plan has a url or a module, and a module decides the rest itself', () => {
  const fields = (plan: Record<string, unknown>) => { const { error } = planSchema.safeParse({ ...base, name: 'x', ...plan }); return error?.issues.map(issue => issue.path[0]) ?? []; };
  assert.deepEqual(fields({ module: 'price-watch' }), []);
  assert.deepEqual(fields({ module: 'price-watch', limitMinutes: 60 }), []);
  assert.deepEqual(fields({ url: 'https://a.test/' }), []);
  assert.deepEqual(fields({}), ['url']);
  assert.deepEqual(fields({ url: 'https://a.test/', module: 'price-watch' }), ['module']);
  assert.deepEqual(fields({ url: 'https://a.test/', limitMinutes: 5 }), [], 'since #220 the time of a page is its owner\'s');
  assert.deepEqual(fields({ module: 'price-watch', profile: 'work', script: 's', cohort: 'c', instruction: 'i' }), ['script', 'profile', 'cohort', 'instruction']);
  for (const module of ['../evil.mjs', 'C:\\evil.json', 'evil.mjs', '']) assert.deepEqual(fields({ module }), ['module'], module);
});

test('#173: on time, a trusted module runs, its rows are in the history, and what it throws is a failed run', async t => {
  const { store, scheduler, tasks, write } = setup(t);
  await write('rows', `return { rows: [{ product: 'Lamp', price: 12.5 }, { product: 'Desk', price: 80 }], profile: ctx.profileFor('read'), waits: ctx.signal instanceof AbortSignal };`, true, { tracks: { readProfile: 'shopper' } });
  await write('broken', `throw new Error('The price list is empty.');`);
  const at = Date.now() - 60_000;
  const interval = { unit: 'hours' as const, every: 1, anchor: new Date(Math.floor(at / 60_000) * 60_000 - 3600_000).toISOString() };
  // Saved an hour ago, so that both are due now; the scheduler's own poll starts them.
  const ids = ['rows', 'broken'].map(name => store.save(modulePlan(name, { interval }), Date.parse(interval.anchor)));
  scheduler.start();
  const [good, bad] = await until('both runs', () => { const last = ids.map(id => store.history(id)[0]); return last.every(run => run && run.status !== 'running') && last; });
  assert.deepEqual(good.result, { rows: [{ product: 'Lamp', price: 12.5 }, { product: 'Desk', price: 80 }], profile: 'shopper', waits: true });
  assert.deepEqual([good.status, good.trigger, good.mode, good.module, good.rows, good.message], ['succeeded', 'scheduled', 'module', 'rows', 2, '2 rows']);
  assert.match(good.moduleHash, /^[0-9a-f]{64}$/);
  assert.ok(good.durationMs >= 0 && good.dueAt);
  assert.deepEqual([bad.status, bad.message, bad.result], ['failed', 'The price list is empty.', undefined]);
  assert.deepEqual(store.list().map(item => [item.name, item.last.status, item.last.rows]).sort(), [['broken', 'failed', undefined], ['rows', 'succeeded', 2]]);
  assert.deepEqual(tasks.ordered().map(task => [task.name, task.status]).sort(), [['broken', 'failed'], ['rows', 'done']]);
});

test('#173: an untrusted, a changed and an unknown module are refused before any of their code runs', async t => {
  const { run, write, eco } = setup(t);
  const marker = `globalThis.ran173 = (globalThis.ran173 ?? 0) + 1; return [];`;
  const ran = () => (globalThis as { ran173?: number }).ran173 ?? 0;
  await write('mine', marker, false);
  const refused = await run(modulePlan('mine'));
  const said = await eco.run('mine').then(() => '', (error: Error) => error.message);
  assert.match(said, /has not trusted/);
  assert.deepEqual([refused.status, refused.code, refused.message], ['failed', 'CODE_NOT_TRUSTED', said], 'the words of plugins run');
  await write('mine', marker);
  assert.equal((await run(modulePlan('mine'))).status, 'succeeded');
  assert.equal(ran(), 1);
  await write('mine', `${marker} // changed`, false);
  assert.equal((await run(modulePlan('mine'))).code, 'CODE_NOT_TRUSTED');
  // The manifest picks the accounts, so it is part of what is trusted.
  await write('mine', marker, false, { tracks: { writeProfile: 'shopper' } });
  assert.equal((await run(modulePlan('mine'))).code, 'CODE_NOT_TRUSTED');
  assert.equal(ran(), 1);
  assert.match((await run(modulePlan('nobody'))).message, /Unknown workflow plugin "nobody"/);
});

test('#173: a workflow of steps is not code and cannot be scheduled; its steps could write with nobody there', async t => {
  const { run, write } = setup(t);
  await write('steps', '', false, { module: undefined, steps: [{ track: 'write', kind: 'act', selector: '#buy' }] });
  const record = await run(modulePlan('steps'));
  assert.deepEqual([record.status, record.code], ['failed', 'NO_CODE_MODULE']);
});

test('#173: what cannot be kept fails the run and says why; large results are listed once and read by themselves', async t => {
  const { run, write, store, scheduler } = setup(t);
  await write('nothing', '');
  await write('circle', 'const a = {}; a.a = a; return a;');
  await write('large', `return ['x'.repeat(${RESULT_LIMIT - 1024})];`);
  await write('odd', `throw { code: 7, message: 'not an error' };`);
  const nothing = await run(modulePlan('nothing'));
  assert.deepEqual([nothing.status, 'result' in nothing, nothing.message], ['succeeded', false, 'The module returned nothing.']);
  assert.match((await run(modulePlan('circle'))).message, /cannot be kept as JSON/);
  assert.equal((await run(modulePlan('odd'))).status, 'failed');
  for (let i = 0; i < 5; i++) await run(modulePlan('large'));
  const ids = store.list().filter(item => item.name === 'large').map(item => item.id);
  assert.equal(store.history(ids[0])[0].result[0].length, RESULT_LIMIT - 1024);
  const again = async () => { const count = store.history(ids[0]).length; scheduler.run(ids[0]); await until('another run', () => store.history(ids[0]).length > count && store.history(ids[0])[0].status === 'succeeded'); };
  for (let i = 0; i < 5; i++) await again();
  const listed = store.history(ids[0]);
  assert.deepEqual(listed.map(item => item.resultOmitted ?? false), [false, false, false, false, true, true], 'the newest within a megabyte');
  assert.equal(store.runOf(ids[0], listed[5].run).result[0].length, RESULT_LIMIT - 1024);
  assert.throws(() => store.runOf(ids[1], listed[5].run), /Run not found/);
});

/** A site with pages that answer as told; `asked` has the addresses it was asked for, with the time. */
async function site(t: TestContext) {
  const asked: Array<{ host: string; path: string; at: number }> = [];
  const article = `<main>${'<p>A long enough paragraph of ordinary text for this page to be read as content.</p>'.repeat(12)}</main>`;
  const server = createServer((req, res) => {
    if (req.url === '/favicon.ico') return void res.writeHead(204).end();
    asked.push({ host: req.headers.host!.split(':')[0], path: req.url!, at: Date.now() });
    res.writeHead(/^\/(403|429)/.test(req.url!) ? Number(req.url!.slice(1, 4)) : 200, { 'content-type': 'text/html; charset=utf-8' })
      .end(`<!doctype html><title>${req.url}</title><a href="/429-link">more</a>${article}`);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address() as { port: number };
  return { asked, a: `http://127.0.0.1:${port}`, b: `http://localhost:${port}` };
}
const open = (url: string) => `(await ctx.runtime.tabs('new', undefined, ${JSON.stringify(url)}, {}))`;

test('#173: the module drives real tabs under the user\'s name for the plan, and its tabs close with the run', async t => {
  const { a, asked } = await site(t);
  const { run, write, runtime, tasks } = setup(t);
  await write('reader', `
    const { id } = ${open(`${a}/one`)};
    const first = await ctx.runtime.read(id);
    await ctx.runtime.navigateAction(id, 'url', '${a}/two');
    const second = await ctx.runtime.read(id, 4000, 'text', { url: '${a}/three' });
    const page = await ctx.runtime.getPage(id);
    await page.goto('${a}/four');
    return [first.title, second.title, await page.title()];`);
  const record = await run(modulePlan('reader', { name: 'Morning prices' }));
  assert.deepEqual([record.status, record.result], ['succeeded', ['/one', '/three', '/four']], record.message);
  assert.deepEqual(asked.map(item => item.path), ['/one', '/two', '/three', '/four']);
  assert.equal(tasks.ordered()[0].name, 'Morning prices');
  await until('the tab to close', () => runtime.pageCount() === 0 || !runtime.audit.all().some(event => event.action === 'tabs.new') || runtime.audit.all().some(event => event.action === 'tabs.close'));
  assert.ok(runtime.audit.all().some(event => event.action === 'navigate' && event.actor?.agent === 'waymark-scheduler' && event.actor.transport === 'schedule'), 'the ledger names the schedule');
});

test('#173: a module waits while another schedule is on the site and for the gap after it, and holds the site until it ends', async t => {
  const { a, b, asked } = await site(t);
  let leave!: () => void;
  const visits: Array<{ url: string; at: number }> = [];
  const page = (url: string) => new Promise<Sample>(done => { visits.push({ url, at: Date.now() }); leave = () => done({ title: 'x', text: 'text', url }); });
  // The gap is long, so that what a busy computer takes for a page is not mistaken for one.
  const gapMs = 2000;
  const { store, scheduler, write } = setup(t, { page, pace: { gapMs }, exitOf: () => 'one-exit' });
  await write('tour', `
    const { id } = ${open(`${b}/free`)};
    await ctx.runtime.navigateAction(id, 'url', '${a}/busy');
    await ctx.runtime.navigateAction(id, 'url', '${a}/next');
    await new Promise(done => { globalThis.end173 = done; });
    return [];`);
  // Due an hour ago, so the scheduler starts it and the gap applies.
  const interval = { unit: 'hours' as const, every: 1, anchor: new Date(Math.floor(Date.now() / 60_000) * 60_000 - 3600_000).toISOString() };
  // In a profile of its own: a profile reads one page at a time, and this one stays.
  const visitor = store.save(pagePlan(`${a}/visitor`, { profile: 'shopper' }), Date.now());
  scheduler.run(visitor);
  const tour = store.save(modulePlan('tour', { interval }), Date.parse(interval.anchor));
  scheduler.tick();
  await until('the free site', () => asked.some(item => item.path === '/free'));
  await sleep(500);
  assert.deepEqual(asked.map(item => item.path), ['/free'], 'it waits for the visitor of the other site');
  const left = Date.now();
  leave();
  const busy = await until('the module\'s turn', () => asked.find(item => item.path === '/busy'));
  assert.ok(busy.at - left >= gapMs - 10, `came ${busy.at - left} ms after the visitor left`);
  const next = await until('its next page', () => asked.find(item => item.path === '/next'));
  assert.ok(next.at - busy.at < gapMs - 100, `one stay: no gap between its own pages (${next.at - busy.at} ms)`);
  // Until it ends nobody else gets in. Another module may run beside it (#218), but not the same one twice.
  assert.throws(() => scheduler.run(visitor), /Another schedule is visiting this site/);
  assert.throws(() => scheduler.run(store.save(modulePlan('tour'), Date.now())), /Workflow module "tour" is already running, for the schedule "tour"/);
  const due = store.save(pagePlan(`${a}/after`, { interval }), Date.parse(interval.anchor));
  scheduler.tick();
  assert.equal(visits.length, 1);
  await until('the module to be at its end', () => (globalThis as { end173?: () => void }).end173);
  const ended = Date.now();
  (globalThis as { end173?: () => void }).end173!();
  await until('the end of the run', () => store.history(tour)[0].status === 'succeeded');
  await until('the next visitor', () => { scheduler.tick(); return visits.length === 2; });
  assert.ok(visits[1].at - ended >= gapMs - 10, `the gap follows the module's stay: ${visits[1].at - ended} ms`);
  leave();
  await until('its record', () => store.history(due)[0].status === 'succeeded');
});

test('#173: a refusal rests the site for every schedule; the module hears of it, may go on elsewhere, and fails if it does not', async t => {
  const { a, b, asked } = await site(t);
  const { store, scheduler, run, write } = setup(t, { page: async url => ({ title: 'x', text: 'text', url }) });
  const refusal = (go: string) => `
    const told = [];
    const { id } = ${open(`${b}/start`)};
    for (const go of [${go}, () => ctx.runtime.navigateAction(id, 'url', '${a}/again')]) await go().catch(error => told.push([error.code, error.origin === '${a}', Date.parse(error.until) > Date.now() + 3500000]));
    await ctx.runtime.navigateAction(id, 'url', '${b}/elsewhere');
    return told;`;
  await write('copes', refusal(`() => ctx.runtime.navigateAction(id, 'url', '${a}/429')`));
  const copes = await run(modulePlan('copes'));
  assert.deepEqual([copes.status, copes.result], ['succeeded', [['SITE_PUSHBACK', true, true], ['SITE_PACED', true, true]]], copes.message);
  assert.deepEqual(asked.map(item => item.path), ['/start', '/429', '/elsewhere'], 'nothing is asked of a site after its refusal');

  const interval = { unit: 'hours' as const, every: 1, anchor: new Date(Math.floor(Date.now() / 60_000) * 60_000 - 3600_000).toISOString() };
  const other = store.save(pagePlan(`${a}/other`, { interval }), Date.parse(interval.anchor));
  scheduler.tick();
  assert.match(store.history(other)[0].message, /^skipped: site_cooldown\. http:\/\/127\.0\.0\.1:\d+ answered "HTTP 429"/);

  // A module that starts while the site rests is told before it asks; one that lets the error through has failed.
  await write('trusting', `await ${open(`${a}/quiet`)}; return [];`);
  asked.length = 0;
  const id = store.save(modulePlan('trusting', { interval }), Date.parse(interval.anchor));
  scheduler.tick();
  const record = await until('its record', () => { const [last] = store.history(id); return last.status !== 'running' && last; });
  assert.deepEqual([record.status, record.code, asked.length], ['failed', 'SITE_PACED', 0]);
  assert.match(record.message, /answered "HTTP 429"; visits resume after/);
  // By hand it may look how the site is now, as a page plan may.
  assert.equal((await run(modulePlan('trusting'))).status, 'succeeded');

  // The same through the page object, a batch, and a click that leads to a refusal. A 403 is about its type of page (#135).
  for (const [name, go] of [
    ['raw', `async () => { const page = await ctx.runtime.getPage(id); await page.goto('${a}/403'); }`],
    ['batch', `() => ctx.runtime.batch({ page: id, steps: [{ kind: 'navigate', url: '${a}/403' }] }).then(reply => ctx.runtime.read(id))`],
    ['read', `() => ctx.runtime.read(id, 1000, 'text', { url: '${a}/403' })`]]) {
    await write(name, refusal(go));
    const result = await run(modulePlan(name));
    assert.deepEqual(result.result, [['SITE_PUSHBACK', true, true]], `${name}: ${result.message}`);
  }
});

test('#173: a run over its time fails, and what is left of the module can do nothing more', async t => {
  const { a, asked } = await site(t);
  const { store, scheduler, write } = setup(t);
  await write('slow', `
    globalThis.late173 = undefined;
    await new Promise(done => ctx.signal.addEventListener('abort', done, { once: true }));
    try { await ctx.runtime.tabs('new', undefined, '${a}/late'); globalThis.late173 = 'opened'; } catch (error) { globalThis.late173 = error.code; }
    return [];`);
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => mock.timers.reset());
  const id = store.save(modulePlan('slow', { limitMinutes: 2 }), Date.now());
  scheduler.run(id);
  const turns = async () => { for (let i = 0; i < 50; i++) await new Promise(done => setImmediate(done)); };
  await turns();
  mock.timers.tick(119_000);
  await turns();
  assert.equal(store.history(id)[0].status, 'running');
  mock.timers.tick(1000);
  await turns();
  mock.timers.reset();
  const record = await until('its record', () => store.history(id)[0].status === 'failed' && store.history(id)[0]);
  assert.match(record.message, /still running after 2 minutes/);
  assert.equal(await until('the late call', () => (globalThis as { late173?: string }).late173), 'USER_ABORTED');
  assert.equal(asked.length, 0);
});

test('#333: a module that hands over what it has when its time box is over keeps it, and one that is stopped by hand too', async t => {
  const { scheduler, store, write } = setup(t);
  await write('patient', "await new Promise(done => ctx.signal.addEventListener('abort', done)); return { rows: [{ n: 1 }], summary: 'one so far' };");
  const id = store.save(modulePlan('patient'), Date.now()), ended = () => until('the run', () => { const [last] = store.history(id); return last.status !== 'running' && last; });
  scheduler.run(id, true, 200);
  const boxed = await ended();
  assert.deepEqual([boxed.status, boxed.rows, boxed.summary, boxed.more], ['succeeded', 1, 'one so far', true], boxed.message);
  scheduler.run(id, true, 60_000);
  await sleep(200);
  scheduler.stopRun(id);
  const stopped = await ended();
  assert.deepEqual([stopped.status, stopped.code, stopped.rows, stopped.message], ['interrupted', 'STOPPED', 1, 'Stopped by hand. one so far']);
});

test('#173: over HTTP a module plan is checked when it is saved and enabled, and belongs to those who may use every profile', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-173-http-'));
  const s = await accessServer({ access: 'token' });
  try {
    for (const id of ['good', 'unread']) {
      writeFileSync(join(dir, `${id}.mjs`), `export async function run() { return [{ id: '${id}' }]; }\n`);
      writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, version: '1.0.0', description: `About ${id}`, module: `./${id}.mjs` }));
    }
    s.config.ecosystem = { pluginsDir: dir, trustedModules: [] };
    const eco = new PluginRuntime(s.runtime, new ChallengeBroker(s.runtime, s.config, createLocalCapabilities(s.config)), breakerFor(s.audit));
    s.config.ecosystem.trustedModules = [(await eco.load('good')).module!.sha256];
    const token = s.master();
    const plan = (module: string, more = {}) => ({ ...base, enabled: false, name: module, module, ...more });

    const refused = await s.send('/api/schedules', { token, body: plan('unread') });
    assert.equal(refused.status, 403);
    assert.match(refused.text, /CODE_NOT_TRUSTED/);
    assert.match(refused.text, /trustedModules/);
    assert.equal((await s.send('/api/schedules', { token, body: plan('missing') })).status, 409);
    const both = await s.send('/api/schedules', { token, body: { ...plan('good'), url: 'https://a.test/' } });
    assert.deepEqual([both.status, both.body.error], [400, 'Invalid schedule field: module. A schedule names one thing: a url to read, a module to run, items to go back to, or a recipe.']);

    const { id } = (await s.send('/api/schedules', { token, body: plan('good') })).body;
    const listed = (await s.send('/api/schedules', { token })).body;
    const mine = (listed.modules as Array<{ id: string }>).filter(module => ['good', 'unread'].includes(module.id));
    assert.deepEqual(mine, [{ id: 'good', description: 'About good', trusted: true }, { id: 'unread', description: 'About unread', trusted: false }]);
    const started = await s.send(`/api/schedules/${id}/run`, { token, body: {} });
    assert.equal(started.status, 200, started.text);
    const record = await until('the run', async () => { const { runs } = (await s.send(`/api/schedules/${id}/runs`, { token })).body; return runs[0].status !== 'running' && runs[0]; });
    assert.deepEqual([record.status, record.result], ['succeeded', [{ id: 'good' }]]);
    assert.deepEqual((await s.send(`/api/schedules/${id}/runs/${record.run}`, { token })).body.result, [{ id: 'good' }]);

    // A token of one profile learns nothing of it; one that may act everywhere reads it but cannot decide what code runs.
    const issue = async (body: unknown) => (await s.send('/api/tokens', { token, body })).body.token as string;
    const narrow = await issue({ scopes: ['read', 'act'], profiles: ['work'] }), agent = await issue({ scopes: ['read', 'act'] });
    const seen = (await s.send('/api/schedules', { token: narrow })).body;
    assert.deepEqual([seen.items, seen.modules], [[], []]);
    for (const path of ['runs', `runs/${record.run}`]) {
      assert.equal((await s.send(`/api/schedules/${id}/${path}`, { token: narrow })).status, 403, path);
      assert.equal((await s.send(`/api/schedules/${id}/${path}`, { token: agent })).status, 200, path);
    }
    for (const who of [narrow, agent]) for (const [path, body] of [['', plan('good')], [`/${id}/run`, {}], [`/${id}/enabled`, { enabled: true }], [`/${id}/remove`, {}]] as const)
      assert.equal((await s.send(`/api/schedules${path}`, { token: who, body })).status, 403, path);

    // Trust taken back: the plan can be paused and removed, not switched on.
    s.config.ecosystem.trustedModules = [];
    assert.match((await s.send(`/api/schedules/${id}/enabled`, { token, body: { enabled: true } })).text, /CODE_NOT_TRUSTED/);
    assert.equal((await s.send(`/api/schedules/${id}/enabled`, { token, body: { enabled: false } })).status, 200);
    assert.equal((await s.send(`/api/schedules/${id}/remove`, { token, body: {} })).status, 200);
  } finally { await s.close(); removeDir(dir); }
});
