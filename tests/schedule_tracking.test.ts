import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { measure } from '../src/schedules/analysis.js';
import { nextSlot, planSchema, type Plan } from '../src/schedules/plan.js';
import { Scheduler } from '../src/schedules/scheduler.js';
import { ScheduleStore, series } from '../src/schedules/store.js';
import { poolSchema, trackSchema } from '../src/schedules/tracking.js';

const anchor = '2026-03-08T05:00:00.000Z';
const start = Date.parse(anchor), H = 3600_000;
const plan: Plan = { name: 'Study', url: 'https://example.org/one', enabled: true, days: [1,2,3,4,5,6,7],
  time: '00:00', timezone: 'America/New_York', cohort: 'launch-week',
  interval: { unit: 'hours', every: 1, anchor } };
const rule = trackSchema.parse({ cohort: plan.cohort, metric: 'views', take: 1 });
const file = () => join(mkdtempSync(join(tmpdir(), 'wm-track-')), 'test.sqlite');

test('bulk preview never starts jobs, invalid groups roll back, repeating a registration cannot duplicate plans', () => {
  const db = new ScheduleStore(':memory:');
  const pool = poolSchema.parse({ ...rule, timezone: plan.timezone, interval: plan.interval,
    members: [1,2,3].map(n => ({ name: 'App ' + n, url: plan.url + n })) });
  assert.equal(db.registerPool(pool, start - 1, true).preview, true);
  assert.deepEqual(db.list(), []);
  assert.deepEqual(db.tracking.list(), []);
  assert.throws(() => db.registerPool({ ...pool, take: 3 }, start - 1, false), /more active/);
  assert.deepEqual(db.list(), []);
  assert.throws(() => db.registerPool({ ...pool, members: [...pool.members, pool.members[1]] }, start - 1, false), /Duplicate/);
  assert.equal(db.registerPool(pool, start - 1, false).track?.start, start);
  assert.throws(() => db.registerPool(pool, start - 1, false), /already exists/);
  assert.equal(db.list().length, 3);
  assert.equal(db.tracking.list().length, 1);
  db.close();
});

test('elapsed intervals keep the UTC phase across DST; only whole-minute anchors and positive units', () => {
  assert.equal(nextSlot(plan, start - 10 * H), start);
  assert.equal(nextSlot(plan, start), start + H);
  assert.equal(nextSlot({ ...plan, interval: { unit: 'days', every: 3, anchor } }, start + 20 * H), start + 72 * H);
  for (const patch of [{ every: 0 }, { every: 1.1 }, { every: 87_601 }, { every: 3651, unit: 'days' },
    { anchor: '2026-03-08T00:00:30Z' }, { anchor: '2026-03-08T00:00:00.0001Z' }, { unit: 'seconds' }]) {
    assert.ok(!planSchema.safeParse({ ...plan, interval: { ...plan.interval, ...patch } }).success);
  }
  assert.ok(planSchema.safeParse(plan).success);
});

test('sleep coalesces to the latest slot, manual runs never consume a slot, edits isolate feedback', () => {
  const db = new ScheduleStore(':memory:');
  const id = db.save(plan, start - 1);
  const now = start + 10 * H + 7;
  const manual = db.claim(id, now, true, 100)!;
  db.complete(id, manual.run, { status: 'succeeded', message: 'ok' }, now);
  assert.equal(db.list()[0].nextAt, anchor);
  const scheduled = db.claim(id, now + 1, false, 100)!;
  const last = db.history(id)[0];
  assert.equal(last.trigger, 'scheduled');
  assert.equal(last.dueAt, new Date(start + 10 * H).toISOString());
  assert.equal(last.missed, 10);
  assert.equal(db.list()[0].nextAt, new Date(start + 11 * H).toISOString());
  assert.notEqual(series(scheduled.job), series({ ...scheduled.job, cohort: 'other' }));
  db.close();
});

test('full 90-day hourly history does not stop at 1000', () => {
  const db = new ScheduleStore(':memory:');
  const id = db.save(plan, start - 1);
  const features = measure({ url: plan.url, title: '', text: 'A' });
  for (let i = 0; i < 2160; i++) {
    const at = start + i * H;
    const claim = db.claim(id, at, false, 100)!;
    db.complete(id, claim.run, { features, message: 'ok', status: 'succeeded' }, at);
  }
  const next = db.claim(id, start + 2160 * H, false, 100)!;
  assert.equal(db.prior(next, series(next.job)).length, 2160);
  db.close();
});

test('forward selection is frozen by cutoff, ignores manual data, reports a loss and survives restart', async () => {
  const path = file();
  const db = new ScheduleStore(path);
  const ids = [1, 2, 3].map(n => db.save({ ...plan, url: plan.url + n }, start - 1));
  const t = db.tracking.create(rule, start - 1);
  const data = [[100, 200, 300], [130, 205, 300], [131, 210, 309]];
  let now = start;
  const scheduler = new Scheduler(db, async job => ({
    title: 'fixture', url: job.url, text: 'example',
    metadata: { type: 'VideoObject', views: data[(now - start) / H][ids.indexOf(job.id)] }
  }), undefined, () => true, () => now);
  for (let i = 0; i < 3; i++) {
    now = start + i * H;
    for (const id of ids) {
      scheduler.run(id, false);
      await new Promise(r => setImmediate(r));
      scheduler.run(id, true);
      await new Promise(r => setImmediate(r));
    }
    if (i === 1) {
      const selected = db.tracking.result(t.id, 1, now + t.grace);
      assert.equal(selected.phase, 'selected');
      assert.equal(selected.picks?.rows[0].id, ids[0]);
      assert.equal(selected.picks?.rows[0].outcome, 'pending');
    }
  }
  await scheduler.stop();
  const replay = new ScheduleStore(path);
  const evaluated = replay.tracking.result(t.id, 1, now + t.grace);
  assert.equal(evaluated.phase, 'evaluated');
  assert.equal(evaluated.picks?.rows[0].perHour, 30);
  assert.equal(evaluated.picks?.medianPerHour, 1);
  assert.equal(evaluated.controls?.medianPerHour, 7);
  assert.equal(evaluated.medianGapPerHour, -6);
  assert.equal(replay.tracking.result(t.id, 2, now + t.grace).phase, 'selected');
  assert.equal(replay.tracking.result(t.id, 1, now - 1).picks?.rows[0].outcome, 'pending');
  replay.close();
});

test('exclude stale, duplicate, late and missing observations; do not refill missing controls', () => {
  const db = new ScheduleStore(':memory:');
  const ids = Array.from({ length: 7 }, (_, n) => db.save({ ...plan, url: plan.url + n }, start - 1));
  const track = db.tracking.create(rule, start - 1);
  for (let k = 0; k < 3; k++) {
    const at = start + H * k;
    for (const [i, id] of ids.entries()) {
      if (i === 1 && k === 2) continue;
      const c = db.claim(id, at, false, 100)!;
      const views = i === 3 ? undefined : 50 + k * (i === 2 ? -1 : i + 1);
      const features = measure({ title: '', text: 'fixture', url: c.job.url, metadata: { type: 'VideoObject', views } });
      db.complete(id, c.run, { features, objectKey: i === 6 ? '5' : String(i), observedAt: new Date(at).toISOString(),
        status: 'succeeded', message: 'ok' }, at + (i === 4 && k === 1 ? track.grace + 1 : 0));
    }
  }
  const r = db.tracking.result(track.id, 1, start + 3 * H);
  assert.equal(r.phase, 'incomplete');
  assert.equal(r.medianGapPerHour, null);
  assert.equal(r.controls?.measured, 1);
  assert.deepEqual(r.excluded?.map(v => v.reason).sort(), ['counter_reset','duplicate_final_url','missing_slot','unavailable']);
  db.close();
});

test('incompatible periods or sites and invalid metrics are refused', () => {
  const db = new ScheduleStore(':memory:');
  db.save(plan, start - 1);
  const id = db.save({ ...plan, url: 'https://other.example/' }, start - 1);
  assert.throws(() => db.tracking.create(rule, start - 1), /origin/);
  db.remove(id);
  db.save({ ...plan, interval: { unit: 'hours', every: 2, anchor } }, start - 1);
  assert.throws(() => db.tracking.create(rule, start - 1), /fixed/);
  assert.ok(!trackSchema.safeParse({ ...rule, metric: 'arbitrary' }).success);
  db.close();
});
