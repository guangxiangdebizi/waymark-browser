import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { existingRecipes } from '../src/ecosystem/recipes/service.js';
import type { RunModule } from '../src/schedules/module.js';
import { planSchema, type Plan } from '../src/schedules/plan.js';
import { ResultRetention, type Cleared } from '../src/schedules/retention.js';
import { Scheduler } from '../src/schedules/scheduler.js';
import { NO_MODULES, scheduleService } from '../src/schedules/service.js';
import { ScheduleStore } from '../src/schedules/store.js';
import { accessServer } from './fixtures/accessServer.js';
import { removeDir } from './fixtures/removeDir.js';

// Issue #220: the files of runs (large results, what modules wrote) went only with their schedule. The owner may say how
// long they stay; the record of a run always does, and so does the newest result of each schedule.

const DAY = 86_400_000, NOW = Date.parse('2026-12-25T08:00:00Z');
const plan = (name: string) => planSchema.parse({ enabled: true, time: '00:00', timezone: 'UTC', days: [1, 2, 3, 4, 5, 6, 7], name, module: name } satisfies Partial<Plan>);
const large = (n: number) => ({ summary: `run ${n}`, rows: Array.from({ length: 3000 }, (_, row) => ({ n, row, text: 'x'.repeat(100) })) });

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-220r-')), store = new ScheduleStore(join(dir, 'schedules-a.sqlite'));
  let now = NOW, work: (folder: () => string) => unknown = () => undefined;
  const module: RunModule = async (_plan, _visits, _signal, _deadline, folder) => ({ value: await work(folder), moduleHash: 'h' });
  const scheduler = new Scheduler(store, async () => { throw new Error('no page'); }, undefined, () => true, () => now, 60_000, { gapMs: 0, jitter: 0 }, module);
  t.after(async () => { await scheduler.stop(); removeDir(dir); });
  const service = scheduleService(scheduler, { scripts: async () => [], profiles: () => [], modules: { ...NO_MODULES, check: async () => undefined }, now: () => now });
  /** Runs the module `ago` days before now. */
  const run = async (id: string, ago: number, next: typeof work) => {
    now = NOW - ago * DAY;
    work = next;
    const started = scheduler.run(id)!;
    while (scheduler.running()) await new Promise(done => setTimeout(done, 5));
    now = NOW;
    return started;
  };
  const left = (id: string) => { try { return readdirSync(join(dir, 'schedules-a-files', id)).sort(); } catch { return []; } };
  return { store, scheduler, service, run, left, at: (moment: number) => { now = moment; } };
}

test('#220: files of old runs go after the days the owner set; their records stay and say so', async t => {
  const { store, service, run, left, scheduler, at } = setup(t), id = store.save(plan('daily'), NOW), said: Cleared[] = [];
  const runs: string[] = [];
  for (const [index, ago] of [100, 60, 40, 10, 1].entries()) runs.push(await run(id, ago, folder => { writeFileSync(join(folder(), 'report.txt'), `run ${index}`); return large(index); }));
  assert.equal(left(id).length, 5);
  let days = 0, now = NOW;
  const retention = new ResultRetention(store, () => days, () => now, cleared => said.push(cleared));
  await retention.look();
  assert.deepEqual([left(id).length, said.length], [5, 0], 'off by default: nothing goes');
  days = 30;
  await retention.look();
  assert.equal(left(id).length, 5, 'a number set by mistake can be taken back within a day');
  now += DAY;
  await retention.look();
  assert.deepEqual(left(id), [runs[3], runs[4]].sort());
  assert.deepEqual([said.length, said[0].runs, said[0].days], [1, 3, 30]);
  assert.ok(said[0].bytes > 3 * 300_000, `${said[0].bytes}`);

  const old = service.runOf(id, runs[0]);
  assert.deepEqual([old.status, old.summary, old.rows, old.resultMissing, old.cleared.days, old.files], ['succeeded', 'run 0', 3000, true, 30, undefined]);
  assert.ok(old.result.rows.length > 0 && old.result.rows.length < 3000, 'the beginning is still there');
  assert.throws(() => service.file(id, runs[0], 'report.txt'), /no such file/);
  assert.equal(service.runOf(id, runs[4]).result.rows.length, 3000);
  assert.equal(readFileSync(service.file(id, runs[4], 'report.txt'), 'utf8'), 'run 4');
  assert.equal(service.runs(id).runs.length, 5, 'no record is gone');
  const exported = JSON.parse(service.exported(id, 'json').file.bytes.toString('utf8'));
  assert.match(JSON.stringify(exported), /Runs whose result file was removed and only the beginning is left"?:?"?3/);
  // Once more: nothing is left to remove, and nobody hears of it again.
  now += DAY;
  await retention.look();
  assert.equal(said.length, 1);
  at(NOW);
  void scheduler;
});

test('#220: the newest result of a schedule stays however old it is, also when a later run failed or left only files', async t => {
  const { store, run, left, service } = setup(t), weekly = store.save(plan('weekly'), NOW), mixed = store.save(plan('mixed'), NOW), small = store.save(plan('small'), NOW);
  const only = await run(weekly, 300, () => large(1));
  const whole = await run(mixed, 200, () => large(1)), report = await run(mixed, 190, folder => { writeFileSync(join(folder(), 'a.txt'), 'a'); return { ok: 1 }; });
  const failed = await run(mixed, 180, folder => { writeFileSync(join(folder(), 'b.txt'), 'b'); throw new Error('half way'); });
  const later = await run(mixed, 170, () => ({ n: 1 }));
  await run(small, 160, () => ({ n: 1 }));
  assert.deepEqual(await store.clearFiles(NOW - DAY, 1, NOW), { runs: 0, bytes: 0 });
  assert.deepEqual(left(weekly), [only]);
  assert.deepEqual(left(mixed), [whole, report, failed].sort(), 'the last large result, the last files, and the last files of a run that succeeded');
  assert.equal(service.runOf(mixed, whole).result.rows.length, 3000);
  assert.equal(service.runOf(mixed, later).result.n, 1);
  // A newer one of each kind lets the old ones go.
  await run(mixed, 0, folder => { writeFileSync(join(folder(), 'c.txt'), 'c'); return large(2); });
  assert.equal((await store.clearFiles(NOW - DAY, 1, NOW)).runs, 3);
  assert.equal(left(mixed).length, 1);
});

test('#220: a run that is at work keeps what it has written so far', async t => {
  const { store, scheduler, left } = setup(t), id = store.save(plan('long'), NOW);
  store.claim(id, NOW - 90 * DAY, true, 1000 * DAY);
  const [{ run }] = store.history(id) as Array<{ run: string }>;
  writeFileSync(join(store.files.folder(id, run), 'half.txt'), 'x');
  assert.equal((await store.clearFiles(NOW - DAY, 1, NOW)).runs, 0);
  assert.deepEqual(left(id), [run]);
  void scheduler;
});

test('#220: the settings of schedules are read, saved, and refused with what is wrong', async t => {
  const s = await accessServer({ access: 'token' });
  t.after(() => s.close());
  const token = s.master(), get = async () => (await s.send('/api/settings', { token })).body;
  const before = await get();
  assert.deepEqual([before.schedules, before.defaults.schedules], [{ pagesAtOnce: 2, resultRetentionDays: 0, runDays: 0, finishedDays: 14, healthHistoryRuns: 500 }, { pagesAtOnce: 2, resultRetentionDays: 0, runDays: 0, finishedDays: 14, healthHistoryRuns: 500 }]);
  const saved = await s.send('/api/settings', { token, body: { schedules: { resultRetentionDays: 90 } } });
  assert.deepEqual([saved.status, saved.body.schedules], [200, { pagesAtOnce: 2, resultRetentionDays: 90, runDays: 0, finishedDays: 14, healthHistoryRuns: 500 }]);
  await s.send('/api/settings', { token, body: { schedules: { pagesAtOnce: 6 } } });
  for (const [wrong, says] of [[{ pagesAtOnce: 0 }, /pagesAtOnce is 0, and it must be a whole number from 1 up/], [{ resultRetentionDays: -1 }, /from 0 up/], [{ days: 3 }, /schedules\.days is no setting/], [5, /is no setting/]] as const) {
    const refused = await s.send('/api/settings', { token, body: { schedules: wrong, showWorking: false } });
    assert.equal(refused.status, 400);
    assert.match(refused.body.error, says);
  }
  assert.deepEqual([(await get()).schedules, (await get()).showWorking], [{ pagesAtOnce: 6, resultRetentionDays: 90, runDays: 0, finishedDays: 14, healthHistoryRuns: 500 }, before.showWorking]);
  assert.ok(existsSync(s.config.settingsFile));
  assert.deepEqual(JSON.parse(readFileSync(s.config.settingsFile, 'utf8')).schedules, { resultRetentionDays: 90, pagesAtOnce: 6 });
  // #330: strategies have places of their own. The scheduler asks for both numbers at every start.
  await s.send('/api/settings', { token, body: { collecting: { atOnce: 5 } } });
  const scheduler = existingRecipes(s.runtime)!['scheduler']!;
  assert.deepEqual([scheduler.pagesAtOnce(), scheduler.visitorsAtOnce()], [6, 5]);
});
