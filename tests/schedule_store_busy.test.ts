import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { Worker } from 'node:worker_threads';
import { attachDowntime } from '../src/http/downtimeApi.js';
import type { RunModule } from '../src/schedules/module.js';
import type { Analyze } from '../src/schedules/analysis.js';
import { planSchema, type Capture, type Sample } from '../src/schedules/plan.js';
import { Scheduler } from '../src/schedules/scheduler.js';
import { ScheduleStore } from '../src/schedules/store.js';
import { removeDir } from './fixtures/removeDir.js';

// The file of the schedules is shared with `waymark run`, and it lies on a drive that stalls, that a backup holds, that is
// full. A statement then fails after a quarter of a second. What comes of a schedule must not depend on that moment.
const HOUR = 3_600_000, START = Date.parse('2026-12-21T00:30:00.000Z');
const base = { name: 'n', enabled: true, time: '00:00', timezone: 'UTC', days: [1, 2, 3, 4, 5, 6, 7], interval: { unit: 'hours', every: 1, anchor: '2026-12-21T00:00:00.000Z' } };
const plan = planSchema.parse({ ...base, url: 'https://a.example/x' });
const sample: Sample = { title: 't', text: 'some text', url: 'https://a.example/x' };
const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));
const until = async (holds: () => boolean, what: string) => { for (const end = Date.now() + 15_000; !holds(); await sleep(20)) assert.ok(Date.now() < end, what); };

function setup(t: TestContext, capture: Capture = async () => sample, module?: RunModule, { analyze, timeout = 60_000 }: { analyze?: Analyze; timeout?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-busy-')), file = join(dir, 's.sqlite');
  t.mock.method(console, 'warn', () => undefined);
  const store = new ScheduleStore(file, () => 'exit'), clock = { now: START }, other = new DatabaseSync(file);
  const scheduler = new Scheduler(store, capture, analyze, () => true, () => clock.now, timeout, { gapMs: 0, jitter: 0 }, module);
  t.after(async () => { other.close(); await scheduler.stop(); await removeDir(dir); });
  return { file, store, scheduler, clock, other, last: (id: string) => store.history(id, 1)[0] };
}

test('a Waymark that starts while its store is busy takes over the runs of the one before a little later', async t => {
  const { store, scheduler, clock, other, last } = setup(t), id = store.save(plan, START);
  // The Waymark before this one was killed in the middle of a run.
  clock.now = START + HOUR;
  store.claim(id, clock.now, false, 60_000);
  other.exec('BEGIN IMMEDIATE');
  const report = attachDowntime({ get: () => undefined } as never, { config: { browser: { userDataDir: '.' } } as never, runtime: { audit: { record: () => undefined } } as never, hooks: {}, store,
    presence: { begin: () => ({ cause: 'died', from: '', to: '', minutes: 90 }), end: () => undefined } as never }).begin(clock.now + 2 * HOUR);
  assert.equal(report?.cause, 'died');
  t.mock.timers.enable({ apis: ['setInterval'] });
  scheduler.start();
  assert.equal(last(id).status, 'running');
  other.exec('COMMIT');
  clock.now += 15_000;
  t.mock.timers.tick(15_000);
  assert.deepEqual([last(id).status, last(id).code, store.stateOf(id)], ['interrupted', 'DIED', 'on']);
  clock.now += HOUR;
  t.mock.timers.tick(15_000);
  await until(() => last(id).status === 'succeeded', 'the next time comes as ever');
});

test('the store is opened while somebody else writes to it for a while', async t => {
  const { file, store } = setup(t);
  store.save(plan, START);
  // In a thread, because whoever opens the file waits for it.
  const other = new Worker(`const { DatabaseSync } = require('node:sqlite'), { workerData, parentPort } = require('node:worker_threads'), db = new DatabaseSync(workerData);
    db.exec('BEGIN EXCLUSIVE'); parentPort.postMessage('has it'); setTimeout(() => { db.exec('COMMIT'); db.close(); }, 1200);`, { eval: true, workerData: file });
  await new Promise(done => other.once('message', done));
  const again = new ScheduleStore(file);
  assert.equal(again.list().length, 1);
  again.close();
  await new Promise(done => other.once('exit', done));
});

test('what a run has read is kept although the store is busy when it ends', async t => {
  const busy = () => { other.exec('BEGIN IMMEDIATE'); setTimeout(() => other.exec('COMMIT'), 1000); };
  const { store, scheduler, clock, other, last } = setup(t, async () => { busy(); return sample; }, async () => { busy(); return { value: { rows: [{ a: 1 }] }, moduleHash: 'h' }; });
  const ids = [plan, planSchema.parse({ ...base, module: 'job' }), planSchema.parse({ ...base, items: ['1', '2'].map(name => ({ name, url: `https://a.example/${name}` })), visits: 1 })].map(one => store.save(one, START));
  clock.now = START + 60_000;
  for (const id of ids) {
    scheduler.run(id);
    await until(() => last(id).status !== 'running', 'a run ends when the store is free again');
    assert.equal(last(id).status, 'succeeded', last(id).message);
  }
  assert.equal(last(ids[0]).excerpt?.text, 'some text');
  assert.deepEqual([last(ids[1]).rows, last(ids[2]).result.rows[0].outcome], [1, 'content']);
});

test('what a run has read waits for room on a disk that is full', async t => {
  const { store, scheduler, clock, last } = setup(t, undefined, async () => ({ value: { rows: Array.from({ length: 400 }, (_, n) => ({ n, text: 'x'.repeat(100) })) }, moduleHash: 'h' }));
  const id = store.save(planSchema.parse({ ...base, module: 'job' }), START), { db } = store as unknown as { db: DatabaseSync };
  const pages = Number(db.prepare('PRAGMA page_count').get()!.page_count);
  clock.now = START + HOUR;
  db.exec(`PRAGMA max_page_count=${pages}`);
  scheduler.run(id);
  await sleep(700);
  assert.equal(last(id).status, 'running');
  db.exec('PRAGMA max_page_count=100000');
  await until(() => last(id).status !== 'running', 'a run ends when there is room again');
  assert.deepEqual([last(id).status, last(id).rows], ['succeeded', 400], last(id).message);
});

test('the time of a run does not go on while it waits for the store', async t => {
  let silent = false;
  const { store, scheduler, clock, other, last } = setup(t, async () => { other.exec('BEGIN IMMEDIATE'); setTimeout(() => other.exec('COMMIT'), 1500); return sample; }, undefined,
    { timeout: 700, analyze: () => silent ? new Promise(() => undefined) : Promise.resolve('It says some text.') });
  const ids = [plan, planSchema.parse({ ...plan, instruction: 'What does it say?' })].map(one => store.save(one, START));
  clock.now = START + 60_000;
  for (const id of ids) {
    scheduler.run(id);
    await until(() => !scheduler.running(), 'the run is over');
    assert.deepEqual([last(id).status, last(id).excerpt?.text], ['succeeded', 'some text'], last(id).message);
  }
  assert.equal(last(ids[1]).analysis, 'It says some text.');
  silent = true;
  scheduler.run(ids[1]);
  await until(() => !scheduler.running(), 'a model that does not answer has only what is left of the time');
  assert.match(last(ids[1]).message, /deadline exceeded/);
});

test('a stop by hand ends a run although the store is busy, and a run that was asked for is not forgotten', async t => {
  const { store, scheduler, clock, other, last } = setup(t, (_job, signal) => new Promise((_, reject) => { signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true }); }));
  const id = store.save(plan, START);
  clock.now = START + 60_000;
  other.exec('BEGIN IMMEDIATE');
  scheduler.ask(id);
  assert.deepEqual([scheduler.running(), scheduler.isAsked(id)], [0, true]);
  other.exec('COMMIT');
  scheduler.tick();
  assert.equal(scheduler.running(), 1);
  other.exec('BEGIN IMMEDIATE');
  assert.equal(scheduler.stopRun(id), true);
  other.exec('COMMIT');
  await until(() => !scheduler.running(), 'the run is over');
  assert.deepEqual([last(id).status, last(id).message], ['interrupted', 'Stopped by hand.']);
});
