import assert from 'node:assert/strict';
import test from 'node:test';
import { createTranslator } from '../src/i18n.js';
import { runsTable, type RunReport } from '../src/schedules/export.js';
import { DAY, plan, scheduleLab } from './fixtures/scheduleLab.js';

const start = Date.UTC(2026, 0, 1);

test('disabling comparison changes advice immediately, not results, failures or paused state', async t => {
  const { store, service, clock } = scheduleLab(t, start);
  const id = store.save(plan({ module: 'prices' }), start);
  const state = async () => (await service.list()).items.find(row => row.id === id)?.health?.state;
  const add = (rows: number, failed = false) => {
    clock.now += DAY;
    const claim = store.claim(id, clock.now, true, 1000)!;
    store.complete(id, claim.run, { status: failed ? 'failed' : 'succeeded', rows, message: 'test' }, clock.now);
  };
  for (let i = 0; i < 12; i++) add(200);
  add(20); add(20);
  assert.equal(await state(), 'thin');
  store.healthHistoryRuns = () => 4;
  assert.equal(await state(), 'new');
  store.healthHistoryRuns = () => 0;
  assert.equal(await state(), undefined);
  assert.equal(store.history(id).length, 14);
  assert.equal(store.epochs(id).size, 14);
  store.healthHistoryRuns = () => 500;
  assert.equal(await state(), 'thin');
  store.healthHistoryRuns = () => 0;
  add(0, true);
  assert.equal(await state(), 'failing');
  await service.enable(id, false);
  assert.equal(await state(), 'paused');
});

test('tidying requires a known last edit and no recent runs; restore starts a new quiet period', async t => {
  const { store, service, clock, restart } = scheduleLab(t, start);
  const paused = store.save(plan({ enabled: false }), start);
  const visited = store.save(plan({ enabled: false }), start);
  const claim = store.claim(visited, start + 20 * DAY, true, 1000)!;
  store.complete(visited, claim.run, { status: 'succeeded', message: 'done' }, start + 20 * DAY);
  clock.now += 30 * DAY;
  assert.deepEqual((await service.tidy()).items, [{ id: paused, reason: 'paused' }]);
  assert.equal(store.stateOf(paused), 'off');
  service.remove(paused);
  service.restore(paused);
  assert.deepEqual((await service.tidy()).items, []);
  restart();
});

test('a chain dependency, a different time or profile, and a running job are not redundant plans', async t => {
  const { store, service } = scheduleLab(t, start);
  const first = store.save(plan(), start);
  const twin = store.save(plan({ name: 'copy' }), start);
  const dependency = store.save(plan({ name: 'predecessor' }), start);
  store.save(plan({ name: 'next', after: { schedule: dependency, on: 'success' } }), start);
  store.save(plan({ name: 'other time', time: '22:00' }), start);
  store.save(plan({ name: 'other account', profile: 'other' }), start);
  const running = store.save(plan({ name: 'running' }), start);
  store.claim(running, start, true, 1000);
  assert.deepEqual((await service.tidy()).items, [{ id: twin, reason: 'duplicate', twin: first }]);
  assert.deepEqual((await service.list()).items.find(row => row.id === twin)?.tidy, { id: twin, reason: 'duplicate', twin: first });
});

test('the epoch in one exported record is its number in the history, and a user column remains theirs', t => {
  const { store } = scheduleLab(t, start);
  const job = plan({ module: 'prices' }), id = store.save(job, start);
  const saved = ['old', 'new'].map((sha256, i) => {
    const at = start + i * DAY, claim = store.claim(id, at, true, 1000)!;
    store.complete(id, claim.run, { status: 'succeeded', message: 'ok', rows: 1, result: [{ 'waymark.epoch': 8 }], context: { module: { id: 'prices', sha256 } } }, at);
    return claim.run;
  });
  const epochs = store.epochs(id);
  assert.deepEqual(saved.map(run => epochs.get(run)), [1, 2]);
  const table = runsTable(job, [store.runOf(id, saved[1]) as unknown as RunReport], createTranslator('en').t, { single: true, epochs });
  assert.deepEqual(table.rows, [{ 'waymark.epoch': 8, '_waymark.epoch': 2, '_waymark.module': { id: 'prices', sha256: 'new' } }]);
});
