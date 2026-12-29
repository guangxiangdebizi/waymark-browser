import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os, { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import express from 'express';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createCapabilities } from '../src/capabilities/local.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../src/config.js';
import { BUILTIN_RECIPES } from '../src/core/plaza/builtinPacks.js';
import { parseManifest } from '../src/core/plaza/manifest.js';
import { RecipeJournal } from '../src/ecosystem/recipes/journal.js';
import { RecipeRunner } from '../src/ecosystem/recipes/runner.js';
import { WaymarkError } from '../src/errors.js';
import { attachSchedules } from '../src/http/schedules.js';
import { PageFailed, thrownFailure } from '../src/schedules/failure.js';
import type { RunModule } from '../src/schedules/module.js';
import { planSchema, type Capture, type Sample } from '../src/schedules/plan.js';
import { RecipeFailure } from '../src/schedules/recipePlans.js';
import { Scheduler } from '../src/schedules/scheduler.js';
import { ScheduleStore } from '../src/schedules/store.js';
import { removeDir } from './fixtures/removeDir.js';

// A computer without a network says nothing about a schedule, and right after it woke up it will have one in a moment.
const HOUR = 3_600_000, DAY = 24 * HOUR, START = Date.parse('2026-12-21T00:30:00.000Z');
const base = { name: 'n', enabled: true, time: '01:00', timezone: 'UTC', days: [1, 2, 3, 4, 5, 6, 7] };
const page = planSchema.parse({ ...base, url: 'https://a.example/x' }), module = planSchema.parse({ ...base, module: 'job' });
const sample: Sample = { title: 't', text: 'some text', url: 'https://a.example/x' };
const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));
/** What the browser says of a navigation on a computer that is not connected, and behind a proxy, which cannot know. */
const gone = () => new WaymarkError('NAVIGATION_FAILED', 'net::ERR_INTERNET_DISCONNECTED', { layer: 'connect', netError: 'ERR_INTERNET_DISCONNECTED' });
const PROXY = { layer: 'proxy', netError: 'ERR_PROXY_CONNECTION_FAILED' };

function setup(t: TestContext, { capture = async () => sample, run }: { capture?: Capture; run?: RunModule }) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-offline-')), clock = { now: START }, store = new ScheduleStore(join(dir, 's.sqlite'), () => 'exit');
  const scheduler = new Scheduler(store, capture, undefined, () => true, () => clock.now, 60_000, { gapMs: 0, jitter: 0 }, run);
  t.after(async () => { await scheduler.stop(); removeDir(dir); });
  const at = async (time: number) => { clock.now = time; scheduler.tick(); while (scheduler.running()) await sleep(5); };
  return { dir, store, scheduler, at, last: (id: string) => store.history(id, 1)[0] };
}
function adapters(t: TestContext) {
  const { networkInterfaces } = os, set = (...addresses: string[]) => {
    os.networkInterfaces = () => ({ lo: [{ address: '127.0.0.1', internal: true }], eth0: addresses.map(address => ({ address, internal: false })) }) as never;
    syncBuiltinESMExports();
  };
  t.after(() => { os.networkInterfaces = networkInterfaces; syncBuiltinESMExports(); });
  return set;
}

test('a time that was slept through waits until the network is back, but not for ever', async t => {
  let online = true;
  const { store, scheduler, at, last } = setup(t, { capture: async () => { if (!online) throw new PageFailed('OFFLINE', 'ERR_INTERNET_DISCONNECTED'); return sample; } });
  scheduler.settled = () => online;
  const id = store.save(page, START);
  await at(START + 60_000);
  online = false;
  const awake = START + 3 * HOUR;
  await at(awake);
  assert.equal(store.history(id).length, 0, 'its time was at one, and the lid was opened at half past three');
  await assert.rejects(scheduler.runDue(id), /Try again/);
  await at(awake + 15_000);
  online = true;
  await at(awake + 18_000);
  assert.deepEqual([last(id).status, last(id).startedBy.by, last(id).dueAt], ['succeeded', 'catch-up', '2026-12-21T01:00:00.000Z']);
  // Not every page needs a network, so in the end it is tried.
  online = false;
  for (const seconds of [0, 45, 89]) await at(awake + DAY + seconds * 1000);
  assert.equal(store.history(id).length, 1);
  await at(awake + DAY + 90_000);
  assert.deepEqual([last(id).status, last(id).code], ['failed', 'OFFLINE']);
});

test('a Waymark that a system timer started for one run waits less', async t => {
  const { store, scheduler, at, last } = setup(t, {}), id = store.save(page, START);
  scheduler.settled = () => false;
  scheduler.start(true);
  await at(START + HOUR);
  await assert.rejects(scheduler.runDue(id), /Try again/);
  await at(START + HOUR + 30_000);
  assert.ok(await scheduler.runDue(id));
  while (scheduler.running()) await sleep(5);
  assert.equal(last(id).status, 'succeeded');
});

test('Waymark asks its browser and the adapters whether the computer is back', async t => {
  const set = adapters(t), root = mkdtempSync(join(tmpdir(), 'wm-offline-')), config = loadConfig('server', { quiet: true });
  Object.assign(config, { settingsFile: join(root, 'settings.json'), audit: { directory: join(root, 'audit') }, taskDirectory: join(root, 'tasks'), browser: { ...config.browser, userDataDir: join(root, 'profile') } });
  mkdirSync(config.taskDirectory!);
  const capabilities = await createCapabilities(config), runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities);
  const scheduler = attachSchedules(express(), config, runtime, {} as never, new ChallengeBroker(runtime, config, capabilities)) as Scheduler;
  t.after(async () => { await scheduler.stop(); await runtime.close(); removeDir(root); });
  set('192.168.1.5');
  assert.equal(scheduler.settled(), true);
  set('169.254.10.20');
  assert.equal(scheduler.settled(), false);
  set('192.168.1.5');
  runtime.onSystemSuspend('test');
  assert.equal(scheduler.settled(), false, 'the browser refuses every call until it has resumed');
});

test('days without a network slow down no schedule: a module', async t => {
  const { store, at, last } = setup(t, { run: async () => { throw gone(); } }), id = store.save(module, START);
  for (let day = 0; day < 5; day++) {
    await at(START + day * DAY + HOUR);
    assert.deepEqual([last(id).status, last(id).code, last(id).netError], ['failed', 'OFFLINE', 'ERR_INTERNET_DISCONNECTED'], `day ${day + 1}: ${last(id).message}`);
  }
});

test('nor a recipe, a strategy, or a page behind a proxy', async t => {
  const set = adapters(t), { dir } = setup(t, {}), site = 'https://shop.example';
  const tab = { url: async () => `${site}/`, navigate: async () => { throw gone(); }, screenshot: async () => undefined };
  const report = { summary: '', blocks: [], hits: [], counts: { asked: 1, read: 0, rows: 0 } };
  const runner = new RecipeRunner(new RecipeJournal(join(dir, 'runs')), { hold: () => () => undefined, open: async () => tab as never }, () => undefined, undefined, async () => report);
  const start = (manifest: ReturnType<typeof parseManifest>, inputs: object) => runner.run({ manifest, hash: 'h', inputs: inputs as never, profile: 'default', trigger: 'schedule', by: 'test', schedule: 's' });
  const recipe = parseManifest({ kind: 'automation', id: 'test.read', version: '1.0.0', description: 'Reads.', automation: { format: 'recipe', effects: 'read', recipe: { origins: [site], inputs: { type: 'object', properties: {} },
    phases: [{ name: 'read', effect: 'read', budgetMs: 5000, steps: [{ kind: 'navigate', url: `${site}/` }] }] } } }, 'test');
  const strategy = BUILTIN_RECIPES.find(({ id }) => id === 'watch.prices')!, asked = { links: `${site}/a` };
  set('192.168.1.5');
  assert.equal((await start(strategy, asked)).error?.reason, 'NOTHING_READ');
  assert.equal(thrownFailure(new WaymarkError('NAVIGATION_FAILED', 'x', PROXY))?.code, 'PROXY_FAILED');
  assert.equal(thrownFailure(new WaymarkError('EGRESS_DEGRADED', 'x', PROXY)), undefined, 'an exit at rest says so in its own words');
  // An address that the computer has given itself leads nowhere.
  set('169.254.10.20', 'fe80::1');
  for (const [manifest, inputs] of [[recipe, {}], [strategy, asked]] as const) assert.equal((await start(manifest, inputs)).error?.reason, 'OFFLINE', manifest.id);
  for (const code of ['NAVIGATION_FAILED', 'EGRESS_DEGRADED'] as const) assert.equal(thrownFailure(new WaymarkError(code, 'x', PROXY))?.code, 'OFFLINE');
  // A system that does not tell which adapters there are must not take the place of what failed.
  os.networkInterfaces = () => { throw new Error('uv_interface_addresses returned Unknown system error 13'); };
  syncBuiltinESMExports();
  assert.equal((await start(strategy, asked)).error?.reason, 'NOTHING_READ');
  assert.equal(thrownFailure(new WaymarkError('NAVIGATION_FAILED', 'x', PROXY))?.code, 'PROXY_FAILED');
});

test('nor runs that meet a browser that is waking up, or the same work under way', async t => {
  let code = 'BROWSER_RESUMING';
  const { store, at, last } = setup(t, { run: async () => { throw code === 'RUN_ACTIVE' ? new RecipeFailure('This work is running already', code, 'r') : new WaymarkError('BROWSER_RESUMING', 'Waymark is suspended'); } }), id = store.save(module, START);
  for (let day = 0; day < 8; day++) {
    if (day === 4) code = 'RUN_ACTIVE';
    await at(START + day * DAY + HOUR);
    assert.deepEqual([last(id).status, last(id).code], ['failed', code], `day ${day + 1}`);
  }
});
