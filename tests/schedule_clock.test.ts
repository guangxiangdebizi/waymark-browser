import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os, { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { answer } from '../src/app/due.js';
import type { RunModule } from '../src/schedules/module.js';
import { nextSlot, planSchema, type Capture, type Plan } from '../src/schedules/plan.js';
import { ResultRetention } from '../src/schedules/retention.js';
import { Scheduler } from '../src/schedules/scheduler.js';
import { ScheduleStore } from '../src/schedules/store.js';
import { removeDir } from './fixtures/removeDir.js';

// A computer may start with a clock that is hours or years ahead and be put right a minute later: another system on it
// keeps the time in another way, or somebody had set it. What is written in that minute lies in the future afterwards.
const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR, YEAR = 365 * DAY, START = Date.parse('2026-12-21T00:30:00.000Z');
const plan = (more: Partial<Plan>) => planSchema.parse({ name: 'n', enabled: true, time: '01:00', timezone: 'UTC', days: [1, 2, 3, 4, 5, 6, 7], ...more });
const page = plan({ url: 'https://a.example/x' });
const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));

function folder(t: TestContext, stop: () => unknown = () => undefined) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-clock-'));
  t.after(async () => { await stop(); removeDir(dir); });
  return dir;
}
function setup(t: TestContext, module?: RunModule) {
  const capture: Capture = async job => ({ title: 't', text: 'some text', url: job.url }), clock = { now: START };
  let scheduler: Scheduler | undefined;
  const store = new ScheduleStore(join(folder(t, () => scheduler?.stop()), 's.sqlite'), () => 'exit');
  scheduler = new Scheduler(store, capture, undefined, () => true, () => clock.now, MINUTE, { gapMs: 10 * MINUTE, jitter: 0 }, module);
  t.mock.method(console, 'warn', () => undefined);
  const at = async (time: number) => { clock.now = time; scheduler!.tick(); while (scheduler!.running()) await sleep(5); };
  return {
    store, scheduler, clock, at, last: (id: string) => store.history(id, 1)[0], next: (id: string) => store.list().find(item => item.id === id)!.nextAt?.slice(0, 16),
    /** Waymark stays open from one minute to another. */
    open: async (from: number, to: number) => { for (let minute = from; minute <= to; minute++) await at(START + minute * MINUTE); }
  };
}

test('a clock that was a year ahead for a minute puts off no schedule and no site', async t => {
  const { store, at, open, last, next } = setup(t);
  const id = store.save(page, START), list = store.save(plan({ items: ['1', '2'].map(name => ({ name, url: `https://b.example/${name}` })), visits: 1 }), START);
  await at(START);
  await at(START + YEAR + 40 * MINUTE);
  assert.deepEqual([last(id).status, last(id).dueAt, last(list).status], ['succeeded', '2027-12-21T01:00:00.000Z', 'succeeded']);
  await at(START + MINUTE);
  assert.equal(next(id), '2027-12-22T01:00');
  await open(2, 13);
  assert.deepEqual([next(id), next(list)], ['2026-12-21T01:00', '2026-12-21T01:00'], 'once the clock is believed');
  await open(14, 32);
  for (const one of [id, list]) assert.deepEqual([last(one).status, last(one).dueAt, store.history(one).length], ['succeeded', '2026-12-21T01:00:00.000Z', 2], last(one).message);
  assert.deepEqual(store.history(id).map(run => run.at.slice(0, 4)), ['2026', '2027'], 'the run of that minute names the time it had, and is not the last one until next year');
  await at(START + DAY + 32 * MINUTE);
  assert.equal(last(list).result.rows[0].item, '1', 'and the page of the list that was seen in it has its turn again');
});

test('a site that refused in that minute rests for as long as after any other refusal', t => {
  const { store } = setup(t), place = store.placeOf(page as never), rest = (now: number) => (store.visits.restOf(place, now)?.until ?? now) - now;
  store.visits.refused(place, { reason: 'HTTP 429', profile: 'default' }, START + YEAR);
  const usual = rest(START + YEAR);
  assert.ok(usual > 0 && rest(START) > YEAR);
  store.bringBack(START);
  assert.equal(rest(START), usual);
});

test('a slot that was used while the clock was ahead is not given out again, and one that was only passed is', async t => {
  for (const [ahead, first, then] of [[5, 'succeeded', '2026-12-22T01:00'], [8, 'interrupted', '2026-12-21T01:00']] as const) {
    const { store, at, open, last, next } = setup(t), id = store.save(page, START);
    await at(START);
    await at(START + ahead * HOUR);
    assert.deepEqual([last(id).status, last(id).dueAt, next(id)], [first, '2026-12-21T01:00:00.000Z', '2026-12-22T01:00']);
    await open(1, 13);
    assert.equal(next(id), then, `${ahead} hours ahead`);
  }
});

test('a module that said when there will be something new is not asked before', async t => {
  const { store, open, next } = setup(t, async () => ({ value: { rows: [], next: new Date(START + 5 * DAY).toISOString() }, moduleHash: 'h' })), id = store.save(plan({ module: 'job', time: '00:35' }), START);
  await open(0, 30);
  assert.equal(next(id), '2026-12-26T00:35');
});

test('nor does a schedule that only a system timer looks at stay away until next year', t => {
  const dir = folder(t), config = join(dir, 'config.json'), before = process.env.WAYMARK_CONFIG, { uptime } = os;
  writeFileSync(config, JSON.stringify({ settingsFile: join(dir, 'settings.json'), browser: { userDataDir: join(dir, 'profile') }, audit: { directory: join(dir, 'audit') } }));
  process.env.WAYMARK_CONFIG = config;
  t.after(() => { os.uptime = uptime; syncBuiltinESMExports(); if (before === undefined) delete process.env.WAYMARK_CONFIG; else process.env.WAYMARK_CONFIG = before; });
  mkdirSync(join(dir, 'tasks'));
  // The clock is not believed when it says a time before this program was put here, so this is told with the time that it is.
  const now = Date.now(), old = Date.parse('2020-01-01T00:00:00.000Z'), store = new ScheduleStore(join(dir, 'tasks', `schedules-${answer('').instance}.sqlite`));
  store.save({ ...page, name: 'job' }, now + YEAR);
  store.close();
  const next = (seconds: number, at = now) => { os.uptime = () => seconds; syncBuiltinESMExports(); return Date.parse(answer('job', { due: true }, at).next!); };
  assert.ok(next(60) > now + YEAR, 'a minute after the computer has started its clock may still be wrong');
  assert.ok(next(3600, old) > now + YEAR, 'a clock that stood still while the battery was empty is wrong for certain');
  assert.equal(next(3600), nextSlot(page, now));
});

test('a clock that is ahead for a while takes no result away for its age', async t => {
  const { store, scheduler, at, clock } = setup(t, async () => ({ value: { rows: Array.from({ length: 3000 }, (_, n) => ({ n, text: 'x'.repeat(100) })) }, moduleHash: 'h' }));
  const id = store.save(plan({ module: 'job' }), START);
  for (const day of [0, 1, 2]) await at(START + day * DAY + HOUR);
  const original = new Set(store.history(id).map(run => run.run));
  assert.equal(original.size, 3);
  const retention = new ResultRetention(store, () => 30, () => clock.now);
  scheduler.retention = retention;
  const look = t.mock.method(retention, 'look');
  t.mock.timers.enable({ apis: ['setInterval'] });
  const realTime = clock.now;
  clock.now += YEAR;
  scheduler.start();
  assert.equal(look.mock.callCount(), 0);
  clock.now = realTime;
  for (let minute = 0; minute <= 11; minute++) {
    t.mock.timers.tick(MINUTE);
    clock.now += MINUTE;
  }
  assert.ok(look.mock.callCount() > 0);
  const kept = new Set(store.history(id).filter(run => !run.cleared).map(run => run.run));
  for (const run of original) assert.ok(kept.has(run));
});

test('one schedule whose next time cannot be told keeps none of the others from theirs', async t => {
  const { store, open, last, next } = setup(t), odd = store.save(plan({ url: 'https://b.example/x', time: '23:00' }), START), id = store.save(page, START);
  // Saved by a program that knows a time zone which this one does not.
  (store as unknown as { db: DatabaseSync }).db.prepare("UPDATE plans SET definition=json_set(definition,'$.timezone','America/Atlantis') WHERE id=?").run(odd);
  await open(0, 32);
  assert.deepEqual([last(id)?.status, next(odd)], ['succeeded', '2026-12-21T23:00']);
});

test('a clock that lost its battery takes nothing back', async t => {
  const { store, scheduler, at, last, next } = setup(t), id = store.save(page, START);
  scheduler.believable = now => now >= START;
  await at(START + HOUR);
  const before = store.exportRuns(id).runs;
  for (let minute = 0; minute <= 13; minute++) await at(START - 6 * YEAR + minute * MINUTE);
  assert.deepEqual([next(id), last(id).dueAt, store.exportRuns(id).runs], ['2026-12-22T01:00', '2026-12-21T01:00:00.000Z', before]);
  assert.equal(store.lastSuccess(id), START + HOUR);
});

test('what runs once is on again if a clock that was ahead had called it missed, and a time that was used stays used', async t => {
  const { store, at, open, last, next } = setup(t);
  const once = store.save(plan({ url: 'https://a.example/x', once: '2026-12-21T01:30:00.000Z' }), START), used = store.save(plan({ url: 'https://b.example/x', once: '2026-12-21T01:00:00.000Z' }), START), over = store.save(plan({ url: 'https://c.example/x', once: '2026-12-21T00:40:00.000Z' }), START);
  await at(START);
  // Forty minutes ahead, and then a year.
  await at(START + 40 * MINUTE);
  assert.deepEqual([last(used).status, last(over).status], ['succeeded', 'succeeded']);
  await at(START + YEAR);
  assert.deepEqual([last(once).code, store.get(once).enabled], ['MISSED', false]);
  await open(1, 12);
  assert.deepEqual([store.get(once).enabled, next(once)], [true, '2026-12-21T01:30']);
  assert.deepEqual([store.get(used).enabled, store.get(over).enabled], [false, false]);
  await open(13, 65);
  assert.deepEqual([last(once).status, last(once).dueAt, store.get(once).enabled], ['succeeded', '2026-12-21T01:30:00.000Z', false]);
  assert.deepEqual([store.history(used).length, store.history(over).length], [1, 1]);
});

test('what comes after another schedule waits for the end of a rest, and not for a year that the clock was ahead', async t => {
  const { store, at, open, last, next } = setup(t), first = store.save(page, START), id = store.save(plan({ name: 'after', url: 'https://b.example/x', after: { schedule: first, on: 'success' } }), START);
  await at(START);
  store.visits.refused(store.placeOf(store.get(id) as never), { reason: 'HTTP 429', profile: 'default' }, START + YEAR);
  await at(START + YEAR + 31 * MINUTE);
  await at(START + YEAR + 32 * MINUTE);
  assert.deepEqual([last(first).status, next(id)?.slice(0, 4)], ['succeeded', '2027'], 'it is put off until the site has rested');
  await open(1, 14);
  const { nextAt } = store.list().find(item => item.id === id)!, wait = Date.parse(nextAt!) - START;
  assert.ok(wait > 0 && wait < 4 * HOUR, `${nextAt}`);
  assert.equal(store.history(id).length, 0);
  await at(START + wait + MINUTE);
  await at(START + wait + 11 * MINUTE);
  assert.deepEqual([last(id).status, last(id).startedBy.by], ['succeeded', 'after']);
});
