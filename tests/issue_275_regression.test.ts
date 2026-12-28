import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createTranslator } from '../src/i18n.js';
import { advance, planSchema, type PagePlan, type Plan, type Sample } from '../src/schedules/plan.js';
import { runsTable, type RunReport } from '../src/schedules/export.js';
import { Scheduler } from '../src/schedules/scheduler.js';
import { ScheduleStore } from '../src/schedules/store.js';
import { removeDir } from './fixtures/removeDir.js';

// #275: days on which Waymark was off are not forgotten in silence, for a schedule by the calendar as for one with a fixed interval.

const DAILY = [1, 2, 3, 4, 5, 6, 7], at = (text: string) => Date.parse(text), iso = (ms: number | undefined) => ms === undefined ? undefined : new Date(ms).toISOString();
const page = (more: Partial<Plan> = {}) => planSchema.parse({ name: 'page', enabled: true, time: '08:00', timezone: 'Asia/Shanghai', days: DAILY, url: 'https://a.example/x', ...more }) as PagePlan;
const counted = (plan: Plan, due: string, now: string) => { const { latest, next, missed, from, to } = advance(plan, at(due), at(now)); return { latest: iso(latest), next: iso(next), missed, from: iso(from), to: iso(to) }; };

test('#275: the times between the one that was due and the last one are counted, and named', () => {
  // Off from Wednesday 07:50 to Thursday 09:30 in Shanghai.
  assert.deepEqual(counted(page(), '2027-03-10T08:00:00+08:00', '2027-03-11T09:30:00+08:00'), { latest: '2027-03-11T00:00:00.000Z', next: '2027-03-12T00:00:00.000Z', missed: 1, from: '2027-03-10T00:00:00.000Z', to: '2027-03-10T00:00:00.000Z' });
  assert.deepEqual(counted(page(), '2027-03-10T08:00:00+08:00', '2027-03-10T08:00:05+08:00'), { latest: '2027-03-10T00:00:00.000Z', next: '2027-03-11T00:00:00.000Z', missed: 0, from: undefined, to: undefined });
  // A week in which only working days count: Friday was due, now it is Wednesday.
  assert.deepEqual(counted(page({ days: [1, 2, 3, 4, 5] }), '2027-03-12T08:00:00+08:00', '2027-03-17T12:00:00+08:00'), { latest: '2027-03-17T00:00:00.000Z', next: '2027-03-18T00:00:00.000Z', missed: 3, from: '2027-03-12T00:00:00.000Z', to: '2027-03-16T00:00:00.000Z' });
});

test('#275: a change of the clocks neither makes a time up nor loses one', () => {
  const berlin = page({ timezone: 'Europe/Berlin', time: '02:30' });
  // On 28 March 2027 there is no 02:30; on 31 October it comes twice and counts once.
  assert.deepEqual(counted(berlin, '2027-03-27T02:30:00+01:00', '2027-03-29T09:00:00+02:00'), { latest: '2027-03-29T00:30:00.000Z', next: '2027-03-30T00:30:00.000Z', missed: 1, from: '2027-03-27T01:30:00.000Z', to: '2027-03-27T01:30:00.000Z' });
  assert.deepEqual(counted(berlin, '2027-10-30T02:30:00+02:00', '2027-11-01T09:00:00+01:00'), { latest: '2027-11-01T01:30:00.000Z', next: '2027-11-02T01:30:00.000Z', missed: 2, from: '2027-10-30T00:30:00.000Z', to: '2027-10-31T00:30:00.000Z' });
});

test('#275: years of days off are counted in no time', () => {
  const started = performance.now(), { missed } = advance(page({ timezone: 'America/New_York' }), at('2017-03-10T13:00:00Z'), at('2027-03-10T14:00:00Z'));
  assert.equal(missed, 3652);
  assert.ok(performance.now() - started < 3000, `${Math.round(performance.now() - started)} ms`);
});

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-275-')), clock = { now: at('2027-03-10T07:50:00+08:00') }, store = new ScheduleStore(join(dir, 's.sqlite'), () => 'exit');
  const scheduler = new Scheduler(store, async (): Promise<Sample> => ({ title: 't', text: 'some text', url: 'https://a.example/x' }), undefined, () => true, () => clock.now, 60_000, { gapMs: 0, jitter: 0 });
  t.after(async () => { await scheduler.stop(); removeDir(dir); });
  return { store, clock, look: async (time: string) => { clock.now = at(time); scheduler.tick(); while (scheduler.running()) await new Promise(done => setTimeout(done, 5)); } };
}

test('#275: the run that makes up for the last time says which ones were missed before it, and so does the record of one that came too late', async t => {
  const { store, clock, look } = setup(t);
  const morning = store.save(page(), clock.now), night = store.save(page({ name: 'night', time: '01:00', url: 'https://b.example/x' }), clock.now), hourly = store.save(page({ name: 'hourly', url: 'https://c.example/x', interval: { unit: 'hours', every: 12, anchor: '2027-03-10T00:00:00Z' } }), clock.now);
  await look('2027-03-13T09:30:00+08:00');
  const run = store.history(morning)[0] as RunReport & { dueAt: string };
  assert.deepEqual([run.status, run.dueAt, run.missed, run.missedFrom, run.missedTo], ['succeeded', '2027-03-13T00:00:00.000Z', 3, '2027-03-10T00:00:00.000Z', '2027-03-12T00:00:00.000Z']);
  // 8.5 hours late: this one was missed as well, and the record stands for the last of them.
  const late = store.history(night)[0] as RunReport & { dueAt: string };
  assert.deepEqual([late.status, late.code, late.dueAt, late.missed, late.missedFrom, late.missedTo], ['interrupted', 'MISSED', '2027-03-12T17:00:00.000Z', 3, '2027-03-10T17:00:00.000Z', '2027-03-12T17:00:00.000Z']);
  const fixed = store.history(hourly)[0];
  assert.deepEqual([fixed.missed, fixed.missedFrom, fixed.missedTo], [6, '2027-03-10T00:00:00.000Z', '2027-03-12T12:00:00.000Z']);
  await look('2027-03-14T08:00:05+08:00');
  assert.deepEqual([store.history(morning)[0].missed, store.history(morning)[0].missedFrom], [0, undefined], 'on time again');
  const { columns, rows } = runsTable(page(), store.history(morning), createTranslator('en').t);
  assert.equal(columns.find(({ key }) => key === 'missed')?.label, 'Missed before');
  assert.deepEqual(rows.map(row => row.missed), [undefined, 3], 'whoever reads the numbers in a table sees the gap');
});
