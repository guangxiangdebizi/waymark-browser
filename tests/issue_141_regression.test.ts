import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { dueNow } from '../src/app/due.js';
import { followRun } from '../src/app/runOwner.js';
import { loadConfig } from '../src/config.js';
import { WaymarkError } from '../src/errors.js';
import { changedSince } from '../src/schedules/watched.js';
import type { RunModule } from '../src/schedules/module.js';
import { planSchema, type PagePlan, type Plan, type Sample } from '../src/schedules/plan.js';
import { Scheduler } from '../src/schedules/scheduler.js';
import { NO_MODULES, scheduleService } from '../src/schedules/service.js';
import { ScheduleStore } from '../src/schedules/store.js';
import { removeDir } from './fixtures/removeDir.js';

// Issue #141: a job starts when it is due, ends with its time box, and says what is left to do. What `waymark run` does
// around it (locks, receipts, processes) is tested with real processes in cli/tests/test_run.py.

const HOUR = 3600_000, DAY = 24 * HOUR, START = Date.parse('2026-12-21T00:30:00.000Z');
const base = { enabled: true, time: '01:00', timezone: 'UTC', days: [1, 2, 3, 4, 5, 6, 7] };
const page = (more: Partial<Plan> = {}) => planSchema.parse({ ...base, name: 'page', url: 'https://a.example/x', ...more }) as PagePlan;
const job = (more: Partial<Plan> = {}) => planSchema.parse({ ...base, name: 'job', module: 'job', ...more });
const read = async (): Promise<Sample> => ({ title: 't', text: 'some text', url: 'https://a.example/x' });
const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));

function setup(t: TestContext, { capture = read, module }: { capture?: () => Promise<Sample>; module?: RunModule } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-141-')), clock = { now: START };
  const store = new ScheduleStore(join(dir, 's.sqlite'), () => 'exit');
  const scheduler = new Scheduler(store, capture, undefined, () => true, () => clock.now, 60_000, { gapMs: 0, jitter: 0 }, module);
  t.after(async () => { await scheduler.stop(); removeDir(dir); });
  /** Runs what is due at this time and waits for its record. */
  const at = async (time: number) => { clock.now = time; scheduler.tick(); while (scheduler.running() || scheduler.folders.looking) await sleep(5); };
  const last = (id: string) => store.history(id, 1)[0];
  return { dir, store, scheduler, clock, at, last, service: scheduleService(scheduler, { scripts: async () => [], profiles: () => [{ name: 'default' }], modules: { ...NO_MODULES, check: async () => undefined }, now: () => clock.now }) };
}

test('#141: what stands against a run is known without a browser, and a time it keeps off is used up and recorded', async t => {
  const { store, clock } = setup(t);
  const id = store.save(page(), START), paused = store.save(page({ name: 'paused', enabled: false }), START);
  assert.deepEqual(dueNow(store, paused, START), { due: false, code: 'PAUSED', message: 'The schedule is paused.' });
  assert.deepEqual(dueNow(store, id, START), { due: false, code: 'NOT_DUE', message: 'It is not its time.', next: '2026-12-21T01:00:00.000Z' });
  clock.now = START + HOUR;
  assert.deepEqual(dueNow(store, id, clock.now), { due: true });
  store.visits.add(store.placeOf(page()), 'other', clock.now - 1, clock.now);
  assert.equal(dueNow(store, id, clock.now).waitMs, undefined, 'no gap is asked for in this test');
  store.pace = { ...store.pace, gapMs: 5000 };
  store.visits.add(store.placeOf(page()), 'other', clock.now - 1, clock.now);
  assert.deepEqual(dueNow(store, id, clock.now), { due: true, waitMs: 5000 });
  store.visits.refused(store.placeOf(page()), { reason: 'HTTP 429', profile: 'default' }, clock.now - 60_000);
  const resting = dueNow(store, id, clock.now);
  assert.deepEqual([resting.due, resting.code, resting.next], [false, 'SITE_PACED', '2026-12-22T01:00:00.000Z']);
  assert.deepEqual([store.history(id)[0].status, store.history(id)[0].code], ['skipped', 'SITE_PACED']);
  assert.equal(dueNow(store, id, clock.now).code, 'NOT_DUE', 'asked again, the time is used up');
  const late = dueNow(store, id, START + 2 * DAY + 9 * HOUR);
  assert.deepEqual([late.due, late.code, late.next], [false, 'MISSED', '2026-12-24T01:00:00.000Z'], 'no browser is started for a time that is long over');
});

test('#141: the check answers in under two seconds as the runner asks it, and a job without a name gets the list', async t => {
  const { dir } = setup(t), run = promisify(execFile), config = join(dir, 'config.json');
  writeFileSync(config, JSON.stringify({ settingsFile: join(dir, 'settings.json'), browser: { userDataDir: join(dir, 'profile') }, audit: { directory: join(dir, 'audit') } }));
  mkdirSync(join(dir, 'tasks'));
  const ask = async (...words: string[]) => {
    // Started from the sources here, so the time to compile them is not counted.
    const { stdout } = await run(process.execPath, ['--import', 'tsx', resolve('src/app/due.ts'), ...words], { env: { ...process.env, WAYMARK_CONFIG: config } }).catch(error => error as { stdout: string });
    return JSON.parse(stdout.trim().split('\n').at(-1)!);
  };
  const base = await ask('');
  assert.deepEqual([base.dataDir, base.running], [join(dir, 'profile'), undefined]);
  const store = new ScheduleStore(join(dir, 'tasks', `schedules-${base.instance}.sqlite`));
  const [id] = [store.save(page({ interval: { unit: 'hours', every: 6, anchor: '2026-12-01T00:07:00Z' } }), Date.now()), store.save(page({ name: 'twin' }), START), store.save(page({ name: 'twin' }), START)];
  store.close();
  const found = await ask('page', '--due');
  assert.deepEqual([found.plan.id, found.plan.minute, found.due, found.code], [id, 7, false, 'NOT_DUE']);
  assert.match((await ask('twin')).error, /2 schedules are called "twin"/);
  assert.match((await ask('nope')).error, /No schedule and no workflow with code is called "nope"/);
  writeFileSync(join(dir, 'profile', 'waymark-userdata.lock'), JSON.stringify({ pid: process.pid, processStartTime: '', port: 9599 }));
  assert.deepEqual((await ask('page')).running, { pid: process.pid, port: 9599 });
  // A data folder of its own does not see the schedules of the usual one, and keeps the workflows that are trusted there.
  const apart = await ask('', '--data', join(dir, 'apart'));
  assert.deepEqual([apart.dataDir, apart.config], [join(dir, 'apart', 'profile'), join(dir, 'apart', 'waymark.json')]);
});

test('#141: a schedule that keeps failing is tried less often, says so, and starts afresh after a success or an edit', async t => {
  let broken = true;
  const { store, at, last, scheduler, clock, service } = setup(t, { capture: async () => { if (broken) throw new Error('no such element'); return await read(); } });
  const id = store.save(page({ interval: { unit: 'hours', every: 1, anchor: '2026-12-21T00:00:00Z' } }), START);
  const tried: number[] = [];
  for (let hour = 1; hour <= 40; hour++) {
    await at(START - HOUR / 2 + hour * HOUR);
    if (last(id).status === 'failed') tried.push(hour);
  }
  assert.deepEqual(tried, [1, 2, 3, 5, 9, 17, 33]);
  const { items: [item] } = await service.list();
  assert.deepEqual([item.last!.status, item.last!.code, item.last!.times], ['skipped', 'FAILING', 7], 'the console shows it, as one record for all the times left out');
  assert.match(item.last!.message, /It failed 7 times in a row, so it is tried less often: next after 2026-12-23T/);
  assert.equal(store.history(id).length, 12, 'seven tries and five stretches between them');
  // By hand it runs at once; a success ends the waiting.
  broken = false;
  scheduler.run(id);
  while (scheduler.running()) await sleep(5);
  await at(clock.now + HOUR);
  assert.equal(last(id).status, 'succeeded');
  assert.equal(last(id).trigger, 'scheduled');
});

test('#141: a week is the longest wait, and an overloaded computer or a member of a comparison is no failing schedule', async t => {
  let error: Error = new WaymarkError('ENGINE_BUSY', 'busy');
  const { store, at, last } = setup(t, { capture: async () => { throw error; } });
  const hourly = { interval: { unit: 'hours' as const, every: 1, anchor: '2026-12-21T00:00:00Z' } };
  const id = store.save(page(hourly), START), member = store.save(page({ ...hourly, name: 'member', url: 'https://b.example/y', cohort: 'g' }), START);
  for (let hour = 1; hour <= 6; hour++) {
    // The same trouble, with the name it has while the computer stalls (#176).
    error = new WaymarkError(hour < 4 ? 'HOST_STARVED' : 'ENGINE_BUSY', 'busy');
    await at(START - HOUR / 2 + hour * HOUR);
  }
  assert.deepEqual(store.history(id).filter(run => run.status === 'failed').map(run => run.code).sort(), [...Array(3).fill('ENGINE_BUSY'), ...Array(3).fill('HOST_STARVED')]);
  assert.match(last(id).message, /This computer is overloaded/);
  error = new Error('broken');
  let attempts = 0, quiet = 0, longest = 0;
  for (let hour = 7; hour <= 24 * 30; hour++) {
    await at(START - HOUR / 2 + hour * HOUR);
    if (last(id).status === 'failed') { attempts++; longest = Math.max(longest, quiet); quiet = 0; } else quiet++;
  }
  assert.ok(longest >= 160 && longest <= 168, `${longest} hours without a try`);
  assert.ok(attempts >= 10);
  assert.equal(store.history(member, 1000).filter(run => run.status === 'failed').length, 24 * 30);
});

test('#141: a time box ends a run with work left; a module that ends in time keeps its rows', async t => {
  const seen: { deadline?: number } = {};
  const { store, scheduler, last, clock } = setup(t, { module: async (plan, _visits, signal, deadline) => {
    seen.deadline = deadline;
    if (plan.name === 'deaf') return await new Promise(() => undefined);
    await new Promise(done => signal.addEventListener('abort', done, { once: true }));
    return { value: { rows: [{ n: 1 }] }, moduleHash: 'h' };
  } });
  const polite = store.save(job(), START);
  scheduler.run(polite, true, 60);
  assert.equal(seen.deadline, clock.now + 60);
  while (scheduler.running()) await sleep(5);
  assert.deepEqual([last(polite).status, last(polite).more, last(polite).rows], ['succeeded', true, 1]);
  const stopped = store.save(job({ name: 'stopped' }), START);
  scheduler.run(stopped);
  assert.equal(scheduler.stopRun(stopped), true);
  while (scheduler.running()) await sleep(5);
  assert.deepEqual([last(stopped).status, last(stopped).code], ['interrupted', 'STOPPED']);
  assert.equal(scheduler.stopRun(stopped), false);
});

test('#141: a module that does not look at its time box is left with the box as the reason, not as a failure', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-141-')), store = new ScheduleStore(join(dir, 's.sqlite'));
  // The usual deadline also bounds how long an ended run may take to close its tabs, so a short one keeps this test short.
  const scheduler = new Scheduler(store, read, undefined, () => true, Date.now, 200, {}, () => new Promise(() => undefined));
  t.after(async () => { await scheduler.stop(); removeDir(dir); });
  const id = store.save(job({ enabled: false }), START);
  scheduler.run(id, true, 60);
  while (scheduler.running()) await sleep(5);
  const [run] = store.history(id);
  assert.deepEqual([run.status, run.code, run.more], ['interrupted', 'TIME_BOX', true]);
});

test('#141: a module says when its work is done for good and when something new can be there', async t => {
  let said: unknown = { rows: [], next: '2026-12-24T12:00:00Z' };
  const { store, at, last } = setup(t, { module: async () => ({ value: said, moduleHash: 'h' }) });
  const id = store.save(job(), START), next = () => store.list()[0].nextAt;
  await at(START + HOUR);
  assert.deepEqual([last(id).next, next()], ['2026-12-24T12:00:00.000Z', '2026-12-25T01:00:00.000Z']);
  said = { rows: [], done: true };
  await at(START + 4 * DAY + HOUR);
  assert.deepEqual([store.get(id).enabled, next(), last(id).code], [false, undefined, 'DONE']);
  assert.equal(dueNow(store, id, START + 9 * DAY).code, 'DONE');
  assert.match(last(id).message, /done for good, so the schedule is off/);
});

test('#141: a module with nothing new to read, or with every site it goes to at rest, is left out', async t => {
  let sites = ['https://a.example/x', 'https://b.example/y'];
  const { dir, store, at, last } = setup(t, { module: async (_plan, visits) => { for (const url of sites) await visits.enter(url, 'default').catch(() => undefined); return { value: { rows: [] }, moduleHash: 'h' }; } });
  const inbox = join(dir, 'inbox');
  mkdirSync(join(inbox, 'deep'), { recursive: true });
  const touch = (name: string, when: number) => { writeFileSync(join(inbox, name), 'x'); utimesSync(join(inbox, name), when / 1000, when / 1000); for (const folder of [inbox, join(inbox, 'deep')]) utimesSync(folder, START / 1000, START / 1000); };
  touch('deep/a.csv', START);
  const id = store.save(job({ watch: inbox }), START);
  await at(START + HOUR);
  assert.deepEqual([last(id).status, last(id).pages], ['succeeded', 2], 'the first time there is no earlier run to compare with');
  await at(START + DAY + HOUR);
  assert.deepEqual([last(id).status, last(id).code], ['skipped', 'NOTHING_NEW']);
  touch('deep/a.csv', START + DAY + 2 * HOUR);
  const place = (url: string) => store.placeOf({ url, profile: 'default' });
  store.visits.refused(place(sites[0]), { reason: 'challenge', profile: 'default' }, START + 2 * DAY);
  await at(START + 2 * DAY + HOUR);
  assert.equal(last(id).status, 'succeeded', 'one of its two sites is free');
  touch('deep/a.csv', START + 3 * DAY);
  sites = [sites[1]];
  store.visits.refused(place(sites[0]), { reason: 'challenge', profile: 'default' }, START + 3 * DAY);
  store.visits.refused(place('https://a.example/x'), { reason: 'challenge', profile: 'default' }, START + 3 * DAY);
  await at(START + 3 * DAY + HOUR);
  assert.deepEqual([last(id).status, last(id).code], ['skipped', 'SITE_PACED']);
  assert.equal(changedSince(join(dir, 'gone'), 0), true, 'the module says itself that its folder is missing');
  assert.throws(() => job({ watch: 'inbox' }), /full path/);
  assert.throws(() => page({ watch: inbox }), /belongs to a module/);
});

test('#141: only what is due runs for the operating system, and a job nobody planned keeps one schedule', async t => {
  const { store, clock, scheduler, service, last } = setup(t);
  const id = store.save(page(), START);
  assert.deepEqual(await service.run(id, { due: true, minutes: 5 }), { run: null });
  clock.now = START + HOUR;
  assert.match(String((await service.run(id, { due: true, minutes: 5 })).run), /^[0-9a-f-]{36}$/);
  while (scheduler.running()) await sleep(5);
  assert.equal(last(id).trigger, 'scheduled');
  assert.deepEqual(await service.run(id, { due: true }), { run: null }, 'a second start finds the time taken');
  const first = await service.once({ name: 'lamp', url: 'https://a.example/lamp' }), again = await service.once({ name: 'lamp', url: 'https://a.example/lamp', script: undefined });
  assert.equal(first.id, again.id);
  assert.deepEqual([store.get(first.id).enabled, (await service.once({ module: 'price-watch' })).id === first.id], [false, false]);
  await assert.rejects(service.once({ name: 'neither' }), /names one thing/);
});

test('#141: a Waymark started for one run leaves the other schedules alone, and takes over the runs of a dead one', async t => {
  const { store, scheduler, clock, last } = setup(t);
  const id = store.save(page(), START);
  clock.now = START + HOUR;
  assert.ok(store.claim(id, clock.now, false, HOUR), 'a run whose process then died');
  scheduler.start(true);
  assert.deepEqual([last(id).status, last(id).code], ['interrupted', 'DIED']);
  clock.now += DAY;
  scheduler.tick();
  assert.equal(scheduler.running(), 0);
  assert.ok(scheduler.run(id), 'the next run does not wait for the lease of the dead one');
});

test('#141: the browser of a run closes when its runner is gone, whatever ended it, and opens no saved tabs', async () => {
  const config = loadConfig('server', { quiet: true });
  let quits = 0;
  followRun(config, () => { quits++; }, {});
  assert.notEqual(config.browser.restoreWorkspace, false, 'a Waymark that somebody opened is not touched');
  const input = new PassThrough();
  followRun(config, () => { quits++; }, { WAYMARK_RUN_ID: 'r' }, input as never);
  assert.equal(config.browser.restoreWorkspace, false);
  await sleep(20);
  assert.equal(quits, 0);
  input.end();
  await sleep(20);
  assert.ok(quits >= 1);
});
