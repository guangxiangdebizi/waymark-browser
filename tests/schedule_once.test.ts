import assert from 'node:assert/strict';
import test from 'node:test';
import { dueNow } from '../src/app/due.js';
import { FinishedSchedules } from '../src/schedules/finished.js';

import { DAY, HOUR, MINUTE, plan, scheduleLab } from './fixtures/scheduleLab.js';

const START = Date.parse('2026-12-28T00:30:00Z'), ONCE = '2026-12-28T02:00:00.000Z', TIME = Date.parse(ONCE);

test('a schedule with one time runs then, once, and is off afterwards, whatever came of the run', async t => {
  let broken = false;
  const lab = scheduleLab(t, START, {}, async () => { if (broken) throw new Error('no page'); return { title: 't', text: 'text', url: 'https://a.example/x' }; }), { store } = lab;
  const id = store.save(plan({ once: ONCE }), START), other = store.save(plan({ name: 'fails', once: '2026-12-28T03:00:00.000Z' }), START);
  assert.equal(store.list().find(item => item.id === id)!.nextAt, ONCE);
  await lab.at(TIME - 1);
  assert.equal(lab.last(id), undefined);
  // Somebody tries it out before. That is not its time.
  lab.scheduler.run(id);
  await lab.idle();
  assert.deepEqual([lab.last(id).trigger, store.get(id).enabled, store.list().find(item => item.id === id)!.nextAt], ['manual', true, ONCE]);
  await lab.at(TIME);
  assert.deepEqual([lab.last(id).status, lab.last(id).trigger, lab.last(id).dueAt, lab.last(id).startedBy], ['succeeded', 'scheduled', ONCE, { by: 'clock' }]);
  assert.deepEqual([store.get(id).enabled, store.get(id).once, (await lab.item(id)).nextAt], [false, ONCE, undefined]);
  broken = true;
  await lab.at(TIME + HOUR);
  assert.deepEqual([lab.last(other).status, store.get(other).enabled], ['failed', false]);
  await lab.at(TIME + 30 * DAY);
  assert.deepEqual([store.history(id).length, store.history(other).length], [2, 1]);
  // By hand it runs whenever somebody wants, and that turns nothing on.
  broken = false;
  lab.scheduler.run(id);
  await lab.idle();
  assert.deepEqual([lab.last(id).status, store.get(id).enabled], ['succeeded', false]);
});

test('its time passed while Waymark was closed: made up for within six hours, and said and turned off after that', async t => {
  const lab = scheduleLab(t, START), { store } = lab;
  const soon = store.save(plan({ name: 'soon', once: ONCE }), START), late = store.save(plan({ name: 'late', once: '2026-12-28T01:00:00.000Z' }), START);
  await lab.at(TIME + 5 * HOUR + 30 * MINUTE);
  assert.deepEqual([lab.last(soon).status, lab.last(soon).startedBy.by, store.get(soon).enabled], ['succeeded', 'catch-up', false]);
  assert.deepEqual([lab.last(late).status, lab.last(late).code, store.get(late).enabled], ['interrupted', 'MISSED', false]);
  assert.match(lab.last(late).message, /Missed window.*It runs once, so it is off now/);
});

test('Waymark ends in the middle of the run: the run is said to be broken off, and the time is not used again', async t => {
  const lab = scheduleLab(t, START, {}, () => new Promise(() => undefined)), id = lab.store.save(plan({ once: ONCE }), START);
  lab.clock.now = TIME;
  assert.ok(lab.store.claim(id, TIME, false, 60_000));
  lab.restart();
  assert.deepEqual([lab.last(id).status, lab.last(id).code, lab.store.get(id).enabled, lab.store.due(TIME + HOUR)], ['interrupted', 'DIED', false, []]);
});

test('a site that rests does not use up the only time: the run waits for the end of the rest, and no longer than six hours', async t => {
  const lab = scheduleLab(t, START), { store } = lab, id = store.save(plan({ once: ONCE }), START);
  store.visits.refused(store.placeOf(plan() as never), { reason: 'HTTP 429', profile: 'default' }, TIME - 10 * MINUTE);
  await lab.at(TIME);
  const { nextAt } = await lab.item(id), rest = Date.parse(nextAt!) - TIME;
  assert.ok(rest > 0 && rest <= 6 * HOUR, `${nextAt}`);
  assert.equal(lab.last(id), undefined, 'nothing has happened yet');
  assert.equal(store.get(id).enabled, true);
  await lab.at(Date.parse(nextAt!) + 1);
  assert.deepEqual([lab.last(id).status, lab.last(id).dueAt, store.get(id).enabled], ['succeeded', ONCE, false]);
  // One that would have to wait for longer is left out, says why, and is off.
  const far = store.save(plan({ name: 'far', url: 'https://b.example/y', once: '2026-12-28T06:00:00.000Z' }), lab.clock.now), place = store.placeOf(plan({ url: 'https://b.example/y' }) as never);
  store.visits.refused(place, { reason: 'HTTP 429', profile: 'default', retryAfterMs: 9 * HOUR }, Date.parse('2026-12-28T05:00:00Z'));
  await lab.at(Date.parse('2026-12-28T06:00:00Z'));
  assert.deepEqual([lab.last(far).status, lab.last(far).code, store.get(far).enabled, (await lab.item(far)).nextAt], ['skipped', 'SITE_PACED', false, undefined]);
});

test('a time that is over is refused, turned on or given anew, and a schedule comes back from the trash turned off', async t => {
  const lab = scheduleLab(t, START), { store, service } = lab;
  assert.throws(() => store.save(plan({ once: '2026-12-28T00:30:00.000Z' }), START), /2026-12-28T00:30:00.000Z is over/);
  assert.equal(store.list().length, 0, 'and nothing is left of it');
  const id = store.save(plan({ once: ONCE }), START), thrown = store.save(plan({ name: 'thrown', once: ONCE }), START), kept = store.save(plan({ name: 'kept', once: ONCE }), START);
  service.remove(thrown);
  service.remove(kept);
  service.restore(kept);
  assert.deepEqual([(await lab.item(kept)).enabled, (await lab.item(kept)).nextAt], [true, ONCE], 'before its time it comes back as it was');
  await lab.at(TIME);
  await assert.rejects(service.enable(id, true), /is over/);
  service.restore(thrown);
  assert.deepEqual([store.get(thrown).enabled, (await lab.item(thrown)).nextAt], [false, undefined]);
  // With a later time it is a schedule again.
  const { revision, ...old } = { ...store.get(id), revision: store.list().find(item => item.id === id)!.revision };
  store.save({ ...old, enabled: true, once: '2026-12-29T02:00:00.000Z' }, lab.clock.now, id, revision);
  assert.equal((await lab.item(id)).nextAt, '2026-12-29T02:00:00.000Z');
});

test('the runner of the operating system hears that it is not time, that it is, and that all is done', async t => {
  const lab = scheduleLab(t, START), id = lab.store.save(plan({ once: ONCE }), START);
  assert.deepEqual(dueNow(lab.store, id, START), { due: false, code: 'NOT_DUE', message: 'It is not its time.', next: ONCE });
  assert.deepEqual(dueNow(lab.store, id, TIME + MINUTE), { due: true });
  assert.equal(dueNow(lab.store, id, TIME + 7 * HOUR).code, 'MISSED');
  assert.equal(lab.store.get(id).enabled, false);
  assert.deepEqual(dueNow(lab.store, id, TIME + 8 * HOUR), { due: false, code: 'DONE', message: 'Its work is done for good.' });
});

test('schedules that ran once leave the list some days later, and the trash gives them back', async t => {
  const lab = scheduleLab(t, START), { store, clock } = lab, said: string[] = [];
  let days = 14;
  const finished = new FinishedSchedules(store, () => days, () => clock.now, (job, after) => said.push(`${job.name} ${after}`));
  const names = () => store.list().map(({ name }) => name).sort();
  store.save(plan({ name: 'daily' }), START);
  const once = store.save(plan({ name: 'once', once: ONCE }), START);
  store.save(plan({ name: 'off before', enabled: false, once: ONCE }), START);
  store.save(plan({ name: 'to come', enabled: false, once: '2027-03-01T02:00:00.000Z' }), START);
  await lab.at(TIME);
  const at = (time: number) => { clock.now = time; finished.look(); return names(); };
  assert.deepEqual(at(TIME + 14 * DAY - 1), ['daily', 'off before', 'once', 'to come']);
  // It looks once a day.
  assert.deepEqual(at(TIME + 14 * DAY + HOUR), ['daily', 'off before', 'once', 'to come']);
  assert.deepEqual(at(TIME + 15 * DAY), ['daily', 'to come']);
  assert.deepEqual(said.sort(), ['off before 14', 'once 14']);
  // Somebody wants it again: the days begin anew.
  store.restore(once, clock.now);
  assert.deepEqual([at(TIME + 28 * DAY), store.history(once).length], [['daily', 'once', 'to come'], 1]);
  assert.deepEqual(at(TIME + 30 * DAY), ['daily', 'to come']);
  // Another number holds from a day later on; none keeps all.
  store.restore(once, clock.now);
  days = 1;
  assert.deepEqual(at(TIME + 32 * DAY - 1), ['daily', 'once', 'to come']);
  days = 0;
  assert.deepEqual(at(TIME + 300 * DAY), ['daily', 'once', 'to come'], 'the times of a schedule that is off do not matter here');
  days = 1;
  assert.deepEqual(at(TIME + 301 * DAY), ['daily', 'once', 'to come']);
  assert.deepEqual(at(TIME + 302 * DAY), ['daily']);
});
