import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { nextSlot, planSchema, type Plan } from '../src/schedules/plan.js';
import { changes, compare, localAnalyst, measure } from '../src/schedules/analysis.js';
import { parseMetadata } from '../src/schedules/metadata.js';
import { Scheduler } from '../src/schedules/scheduler.js';
import { ScheduleStore } from '../src/schedules/store.js';

const plan: Plan = { enabled: true, name: 'Daily', time: '07:40', days: [1, 2, 3, 4, 5, 6, 7],
  timezone: 'Asia/Shanghai', url: 'https://example.org/a' };
const at = Date.parse('2026-12-16T23:40Z');
const sample = { text: 'Hello 1\nworld 2', title: 'Fixture', url: plan.url, metadata: { views: 20 } };
const database = () => join(mkdtempSync(join(tmpdir(), 'wm-clock-')), 'test.sqlite');

test('calendar ISO weekdays, DST gaps, repeated hour, fractional offsets', () => {
  const slot = (timezone: string, time: string, from: string) =>
    new Date(nextSlot({ ...plan, timezone, time }, Date.parse(from))).toISOString();
  assert.equal(slot('America/New_York', '02:30', '2026-03-08T00:00Z'), '2026-03-09T06:30:00.000Z');
  assert.equal(slot('America/New_York', '01:30', '2026-11-01T05:31Z'), '2026-11-02T06:30:00.000Z');
  assert.equal(slot('Asia/Kathmandu', '06:00', '2026-12-12T00:00Z'), '2026-12-12T00:15:00.000Z');
  assert.equal(nextSlot({ ...plan, days: [4] }, at - 1), at);
  assert.equal(nextSlot({ ...plan, days: [4] }, at), at + 7 * 86_400_000);
});

test('invalid schedules and nonlocal agent endpoints are rejected', () => {
  for (const patch of [{ time: '24:01' }, { timezone: 'X/Y' }, { days: [] }, { days: [2, 2] }, { url: 'file:///private' },
    { url: 'https://user@example.org/' }, { script: '../outside' }, { command: 'ignored' }]) {
    assert.equal(planSchema.safeParse({ ...plan, ...patch }).success, false);
  }
  for (const host of ['example.org', 'localhost', '127.0.0.1.example.org']) {
    assert.equal(localAnalyst({ WAYMARK_SCHEDULE_MODEL: 'm', WAYMARK_SCHEDULE_ENDPOINT: 'http://' + host + '/v1/chat/completions' }), undefined);
  }
});

test('two workers, duplicate tick, restart and expired leases cannot replay a consumed occurrence', () => {
  const file = database();
  const a = new ScheduleStore(file), b = new ScheduleStore(file);
  const id = a.save(plan, at - 1);
  assert.deepEqual(b.due(at), [id]);
  const claim = a.claim(id, at, false, 100)!;
  assert.equal(b.claim(id, at, false, 100), undefined);
  assert.throws(() => b.claim(id, at, true, 100), /running/);
  assert.throws(() => b.remove(id), /running/);
  a.close();
  b.due(at + 31_000);
  assert.equal(b.history(id)[0].status, 'interrupted');
  b.complete(id, claim.run, { status: 'succeeded', message: 'late' });
  assert.equal(b.history(id)[0].status, 'interrupted');
  assert.deepEqual(b.due(at + 60_000), []);
  b.close();
});

test('a failed visit write is handled even while the page is still being analyzed', { timeout: 5000 }, async t => {
  const store = new ScheduleStore(':memory:'), id = store.save({ ...plan, enabled: false, instruction: 'Summarize' }, at - 1);
  const warn = t.mock.method(console, 'warn', () => {});
  t.mock.method(store.visits, 'left', () => { throw new Error('visit write failed'); });
  const scheduler = new Scheduler(store, async () => sample, async () => { await wait(10); return 'Summary'; }, () => true, () => at);
  t.after(() => scheduler.stop());
  scheduler.run(id);
  while (scheduler.running()) await wait(5);
  assert.equal(store.history(id)[0].status, 'succeeded');
  assert.equal(scheduler.pacer.isBusy(store.placeOf(plan)), false);
  assert.deepEqual(warn.mock.calls.map(call => call.arguments[0]), ['Could not record schedule visit. Check schedule storage.']);
});

test('automatic tick, evidence retention and human-reviewed reference scoped to source', async () => {
  const file = database();
  const store = new ScheduleStore(file);
  let now = at;
  const refs: (string | undefined)[] = [];
  let observation = sample;
  const scheduler = new Scheduler(store, async () => observation, async (_, __, ___, ____, reference) => {
    refs.push(reference);
    return 'Test a shorter introduction';
  }, () => true, () => now);
  const id = store.save({ ...plan, instruction: 'Compare' }, at - 1);
  scheduler.start();
  scheduler.tick();
  await wait(5);
  const row = store.history(id)[0];
  assert.equal(row.status, 'succeeded');
  assert.equal(row.features.numbers, 2);
  // The beginning of the text is kept for the card (#211), and nothing of the page beside it.
  const { excerpt, ...rest } = row;
  assert.match(excerpt.text, /Hello/);
  assert.ok(!JSON.stringify(rest).includes('Hello'));
  assert.throws(() => store.review('wrong', row.run, 'adopt'));
  store.review(id, row.run, 'adopt');
  now += 86_400_000;
  scheduler.tick();
  await wait(5);
  assert.equal(store.history(id)[0].windows[0].samples, 1);
  assert.equal(store.history(id)[0].change.delta.views, 0);
  observation = { ...sample, url: 'https://example.org/another-video' };
  now += 100;
  scheduler.run(id);
  await wait(5);
  assert.equal(store.history(id)[0].change, undefined);
  assert.equal(refs[2], undefined);
  observation = sample;
  store.save({ ...store.get(id), url: 'https://example.org/b' }, now, id, store.list()[0].revision);
  scheduler.run(id);
  await wait(5);
  assert.deepEqual(refs, [undefined, 'Test a shorter introduction', undefined, undefined]);
  assert.equal(store.history(id)[0].windows[0].samples, 0);
  await scheduler.stop();
  const persisted = new ScheduleStore(file);
  assert.equal(persisted.history(id).length, 4);
  persisted.remove(id);
  assert.deepEqual(persisted.history(id), []);
  persisted.close();
});

test('pause, skip stale, coalesce sleep, time out and release a worker', async () => {
  const store = new ScheduleStore(':memory:');
  const id = store.save(plan, at - 1);
  let now = at + 7 * 3600_000;
  let paused = true;
  const scheduler = new Scheduler(store, () => new Promise(() => {}), undefined, () => !paused, () => now, 20);
  scheduler.tick();
  assert.equal(store.history(id).length, 0);
  paused = false;
  scheduler.tick();
  assert.match(store.history(id)[0].message, /skipped/);
  now = at + 3 * 86_400_000;
  scheduler.tick();
  await wait(40);
  assert.equal(store.history(id).length, 2);
  assert.equal(store.history(id)[0].status, 'failed');
  assert.match(store.history(id)[0].message, /deadline/);
  const revision = store.list()[0].revision;
  store.save({ ...plan, enabled: false }, now, id, revision);
  assert.throws(() => store.save({ ...plan, name: 'Stale edit' }, now, id, revision), /changed/);
  assert.equal(store.get(id).enabled, false);
  assert.equal(store.list()[0].nextAt, undefined);
  // The timed-out capture never settles: its worker slot is released after a cleanup grace bounded by the deadline.
  await wait(40);
  scheduler.run(id);
  await scheduler.stop();
});

test('analysis failure preserves metadata, not raw error or content', async () => {
  const store = new ScheduleStore(':memory:');
  const id = store.save({ ...plan, instruction: 'Summarize' }, at - 1);
  const scheduler = new Scheduler(store, async () => sample, async () => { throw new Error('private'); });
  scheduler.run(id);
  await wait(5);
  const [result] = store.history(id);
  assert.equal(result.status, 'failed');
  assert.equal(result.features.metadata.views, 20);
  assert.doesNotMatch(JSON.stringify(result), /private|Hello/);
  await scheduler.stop();
});

test('JSON-LD counts, missing denominators, corrections and ambiguous media', () => {
  const video = { '@type': 'VideoObject', interactionStatistic: [
    { interactionType: { '@type': 'WatchAction' }, userInteractionCount: '42' },
    { interactionType: 'LikeAction', userInteractionCount: 0 },
    { interactionType: 'ShareAction', userInteractionCount: -1 }
  ] };
  const metadata = parseMetadata(['bad', JSON.stringify({ '@graph': [video] })]);
  assert.deepEqual(metadata, { type: 'VideoObject', views: 42, likes: 0 });
  assert.deepEqual(parseMetadata([JSON.stringify([video, video])]), { ambiguous: true });
  const prior = [{ at: new Date(at - 8 * 86_400_000).toISOString(), features: measure({ ...sample, metadata }) }];
  assert.deepEqual(changes(at, measure(sample), prior)?.delta, { views: -22 });
  assert.deepEqual(compare(at, measure(sample), prior).map(w => w.samples), [0, 1, 1]);
});

test('a freed worker starts the next due schedule at once, and one schedule never runs twice', async () => {
  const store = new ScheduleStore(':memory:');
  // One site and one profile each: schedules that share either wait for each other (#134, #135).
  const ids = [1, 2, 3].map(n => store.save({ ...plan, name: 'Daily ' + n, url: `https://site-${n}.example/a`, profile: 'p' + n }, at - 1));
  const started: string[] = [];
  const release: Array<() => void> = [];
  const scheduler = new Scheduler(store, job => new Promise(resolve => {
    started.push(job.id);
    release.push(() => resolve(sample));
  }), undefined, () => true, () => at + 1000, 60_000);
  scheduler.tick();
  assert.equal(started.length, 2, 'two workers');
  assert.throws(() => scheduler.run(started[0]), /already running/);
  release.shift()!();
  await wait(20);
  assert.equal(started.length, 3, 'the third schedule started without waiting for the next poll');
  assert.deepEqual([...new Set(started)].sort(), [...ids].sort());
  for (const done of release) done();
  await scheduler.stop();
});
