import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { dueNow } from '../src/app/due.js';
import { Chain } from '../src/schedules/chain.js';
import { ScheduleRefused } from '../src/schedules/plan.js';
import type { RunTrigger } from '../src/schedules/trigger.js';
import { DAY, HOUR, MINUTE, plan, scheduleLab } from './fixtures/scheduleLab.js';

// A schedule that comes after another one (`after`): when it is due, what it is told, and what it survives.
const START = Date.parse('2026-12-28T00:30:00Z'), ONE = Date.parse('2026-12-28T01:00:00Z');
const module = (name: string, more: object = {}) => plan({ name, module: name, ...more });

test('pending events survive 0.41 without becoming clock runs that lack their inputs (#419)', t => {
  const lab = scheduleLab(t, START), { store } = lab;
  const first = store.save(module('first'), START);
  const after = store.save(module('next', { after: { schedule: first, on: 'success' } }), START);
  const inbox = store.save(module('files', { arrives: { folder: lab.dir, pattern: '*.csv' } }), START);
  const { run } = store.claim(first, START, true, MINUTE)!;
  store.complete(first, run, { status: 'succeeded', message: 'ready' }, START + 1);
  store.arrived({ id: inbox, ...store.get(inbox) }, [['prices.csv', 9, START]], START + 2);
  store.skip(inbox, START + 2, { code: 'OFFLINE', retryAfterMs: 1000, message: 'Wait for a connection' });
  const legacy = new DatabaseSync(join(lab.dir, 'schedules.sqlite'), { readOnly: true });
  try {
    // The query in 0.41 ScheduleStore.queue, with only ids selected.
    assert.deepEqual(legacy.prepare('SELECT id FROM plans WHERE active IS NULL AND due<=? ORDER BY due,rowid').all(START + MINUTE), []);
  } finally { legacy.close(); }
  lab.restart();
  assert.deepEqual(lab.store.due(START + 3), [after]);
  assert.deepEqual(lab.store.due(START + MINUTE), [after, inbox]);
  assert.equal(lab.store.claim(after, START + MINUTE, false, MINUTE)?.cause?.follows?.run, run);
  assert.deepEqual(lab.store.claim(inbox, START + MINUTE, false, MINUTE)?.cause?.arrived, [join(lab.dir, 'prices.csv')]);
  assert.deepEqual(lab.store.due(START + MINUTE), []);
});

test('an existing event deadline moves to the payload once, leaving clock deadlines alone', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec("CREATE TABLE plans (id TEXT PRIMARY KEY, due INTEGER); CREATE TABLE causes (plan TEXT PRIMARY KEY, cause TEXT NOT NULL);" +
      "INSERT INTO plans VALUES ('inbox',123),('clock',456); INSERT INTO causes VALUES ('inbox','{}')");
    new Chain(db); new Chain(db);
    assert.equal(db.prepare("SELECT due FROM causes WHERE plan='inbox'").get()?.due, 123);
    assert.equal(db.prepare("SELECT due FROM plans WHERE id='inbox'").get()?.due, null);
    assert.equal(db.prepare("SELECT due FROM plans WHERE id='clock'").get()?.due, 456);
  } finally { db.close(); }
});

test('it runs when the other one has ended, however that was started, and only if it went well unless it says otherwise', async t => {
  let broken = false;
  const seen: Array<[string, RunTrigger]> = [];
  const note = (trigger: RunTrigger, { name }: { name: string }) => { seen.push([name, trigger]); return { summary: `${name} did it` }; };
  const lab = scheduleLab(t, START, { first: () => { if (broken) throw new Error('nothing there'); return { summary: '2 prices', rows: [{ link: 'https://a.example/1' }, { link: 'https://a.example/2' }] }; }, good: note, always: note }), { store } = lab;
  const first = store.save(module('first'), START), good = store.save(module('good', { after: { schedule: first, on: 'success' } }), START), always = store.save(module('always', { after: { schedule: first, on: 'end' } }), START);
  assert.deepEqual([(await lab.item(good)).nextAt, (await lab.item(good)).follows, (await lab.item(good)).said], [undefined, { schedule: first, name: 'first', state: 'on' }, 'after "first" succeeds']);
  assert.deepEqual((await lab.item(first)).followedBy, [{ id: always, name: 'always' }, { id: good, name: 'good' }]);
  await lab.at(ONE);
  assert.deepEqual(seen.map(([name]) => name).sort(), ['always', 'good'], 'both of them, each once');
  const run = lab.last(first), { before } = seen[0][1];
  assert.deepEqual(before, { schedule: first, name: 'first', run: run.run, status: 'succeeded', message: '2 prices', startedAt: run.at, endedAt: run.recordedAt, summary: '2 prices', rows: [{ link: 'https://a.example/1' }, { link: 'https://a.example/2' }], result: { summary: '2 prices' }, files: [] });
  const record = lab.last(good);
  assert.deepEqual([record.trigger, record.startedBy, record.follows], ['scheduled', { by: 'after', schedule: first, run: run.run, name: 'first' }, { schedule: first, run: run.run, name: 'first' }]);
  assert.deepEqual([store.history(good).length, store.due(ONE + HOUR)], [1, []]);
  // It fails: that is an end, and no success.
  broken = true;
  await lab.at(ONE + DAY);
  assert.deepEqual([store.history(good).length, store.history(always).length], [1, 2]);
  const told = seen.at(-1)![1].before!;
  assert.deepEqual([told.status, told.message, told.summary, told.rows], ['failed', 'nothing there', 'nothing there', []]);
  // By hand, and while it is paused, it ends as well.
  broken = false;
  await lab.service.enable(first, false);
  assert.equal((await lab.item(good)).follows!.state, 'off');
  lab.scheduler.run(first);
  await lab.idle();
  assert.deepEqual([store.history(good).length, store.history(always).length], [2, 3]);
});

test('what was due when Waymark ended runs when it begins again, also when the other one was cut off in the middle', async t => {
  const seen: string[] = [], lab = scheduleLab(t, START, { first: () => undefined, next: ({ before }, { name }) => { seen.push(`${name} after ${before!.status}`); } });
  const first = lab.store.save(module('first'), START);
  for (const name of ['a', 'b']) lab.store.save(plan({ name, module: 'next', after: { schedule: first, on: 'end' } }), START);
  const good = lab.store.save(plan({ name: 'good', module: 'next', after: { schedule: first, on: 'success' } }), START);
  // The end is written, and with it what comes after. Then the process is gone.
  const { run } = lab.store.claim(first, ONE, false, MINUTE)!;
  lab.store.complete(first, run, { status: 'succeeded', message: 'done' }, ONE + MINUTE);
  lab.clock.now = ONE + 9 * HOUR;
  lab.restart();
  assert.equal(lab.store.due(lab.clock.now).length, 3, 'also nine hours later: it waits for no time');
  await lab.at(lab.clock.now);
  assert.deepEqual(seen.sort(), ['a after succeeded', 'b after succeeded', 'good after succeeded']);
  // This time the process goes while the first one is at work.
  assert.ok(lab.store.claim(first, ONE + DAY, false, MINUTE));
  lab.clock.now = ONE + DAY + HOUR;
  lab.restart();
  await lab.at(lab.clock.now);
  assert.deepEqual(seen.slice(3).sort(), ['a after interrupted', 'b after interrupted']);
  assert.equal(lab.store.history(good).length, 1);
  // And while the one after it is at work: nobody starts that again.
  lab.store.complete(first, lab.store.claim(first, lab.clock.now, true, MINUTE)!.run, { status: 'succeeded', message: 'done' }, lab.clock.now);
  assert.ok(lab.store.claim(good, lab.clock.now, false, MINUTE));
  lab.restart();
  assert.deepEqual([lab.last(good).code, lab.store.due(lab.clock.now).includes(good)], ['DIED', false]);
});

test('several ends while it is at work or has to wait are one run, with the last of them', async t => {
  const seen: string[] = [];
  let release: Array<() => void> = [], n = 0;
  const lab = scheduleLab(t, START, { first: () => ({ summary: `end ${++n}` }), slow: ({ before }) => new Promise<void>(done => { seen.push(before!.summary); release.push(done); }) }), { store, scheduler } = lab;
  const first = store.save(module('first'), START), slow = store.save(module('slow', { after: { schedule: first, on: 'success' } }), START);
  const end = async () => { scheduler.run(first); for (let i = 0; i < 200 && lab.last(first).status === 'running'; i++) await new Promise(done => setTimeout(done, 2)); await new Promise(done => setTimeout(done, 10)); };
  await end(); await end(); await end();
  assert.deepEqual(seen, ['end 1']);
  release.shift()!();
  for (let i = 0; i < 200 && seen.length < 2; i++) await new Promise(done => setTimeout(done, 5));
  assert.deepEqual(seen, ['end 1', 'end 3']);
  release.shift()!();
  await lab.idle();
  assert.equal(store.history(slow).length, 2);
});

test('nothing runs after itself, however long the way round, also after later changes and through the trash', async t => {
  const { store, service, clock } = scheduleLab(t, START), save = (name: string, schedule?: string) => store.save(plan({ name, ...(schedule ? { after: { schedule, on: 'end' } } : {}) }), START);
  const change = (id: string, schedule: string) => { const { revision } = store.list().find(item => item.id === id)!; return store.save({ ...store.get(id), after: { schedule, on: 'success' } }, clock.now, id, revision); };
  const a = save('A'), b = save('B', a), c = save('C', b), d = save('D', c), other = save('E');
  assert.throws(() => change(a, a), /"A" cannot run after itself/);
  assert.throws(() => change(a, d), (error: ScheduleRefused) => error.code === 'CIRCLE' && error.message === '"A" would set itself off: "A" runs after "D", "D" runs after "C", "C" runs after "B", "B" runs after "A".');
  assert.equal(store.get(a).after, undefined, 'nothing of it was kept');
  change(a, other);
  assert.throws(() => change(other, d), /"E" would set itself off/);
  // Thrown away, a link of the chain can come back.
  service.remove(c);
  assert.equal(store.list().find(({ id }) => id === d)!.follows!.state, 'trashed');
  assert.throws(() => change(other, d), /would set itself off/);
  assert.throws(() => save('F', c), /"C" is in the trash, so nothing runs after it/);
  assert.throws(() => save('F', '3f2b1c9e-0000-4000-8000-000000000001'), /There is no schedule 3f2b1c9e/);
  service.restore(c);
  // One whose predecessor is gone can still be renamed and turned off, and is not turned on.
  service.remove(a); service.purge(a);
  const { revision, follows } = store.list().find(({ id }) => id === b)!;
  assert.deepEqual(follows, { schedule: a, state: 'gone' });
  store.save({ ...store.get(b), name: 'B2' }, START, b, revision);
  await service.enable(b, false);
  await assert.rejects(service.enable(b, true), /There is no schedule/);
});

test('paused, or in the trash, it does not run; what ended meanwhile is not made up for', async t => {
  const lab = scheduleLab(t, START, { first: () => undefined, next: () => undefined }), { store, service } = lab;
  const first = store.save(module('first'), START), next = store.save(module('next', { after: { schedule: first, on: 'end' } }), START);
  await service.enable(next, false);
  await lab.at(ONE);
  await service.enable(next, true);
  await lab.at(ONE + MINUTE);
  assert.equal(store.history(next).length, 0);
  service.remove(next);
  await lab.at(ONE + DAY);
  service.restore(next);
  await lab.at(ONE + DAY + MINUTE);
  assert.equal(store.history(next).length, 0);
  await lab.at(ONE + 2 * DAY);
  assert.equal(store.history(next).length, 1);
  // Due, and changed before it ran: it still follows the same schedule, so it runs.
  store.complete(first, store.claim(first, ONE + 3 * DAY, false, MINUTE)!.run, { status: 'succeeded', message: 'done' }, ONE + 3 * DAY);
  store.save({ ...store.get(next), name: 'renamed' }, ONE + 3 * DAY, next, store.list().find(({ id }) => id === next)!.revision);
  assert.ok(store.due(ONE + 3 * DAY).includes(next));
  store.save({ ...store.get(next), after: undefined, time: '05:00' }, ONE + 3 * DAY, next, store.list().find(({ id }) => id === next)!.revision);
  assert.ok(!store.due(ONE + 3 * DAY).includes(next));
});

test('it waits for a site that rests, and for longer after each failure, and forgets nothing meanwhile', async t => {
  let broken = false;
  const lab = scheduleLab(t, START, { first: () => ({ summary: 'the first' }), next: () => { if (broken) throw new Error('broken'); return []; } }), { store, scheduler, clock } = lab;
  const first = store.save(module('first', { enabled: false }), START), page = store.save(plan({ name: 'page', after: { schedule: first, on: 'end' } }), START), next = store.save(module('next', { after: { schedule: first, on: 'end' } }), START);
  store.visits.refused(store.placeOf(plan() as never), { reason: 'HTTP 429', profile: 'default' }, START);
  const go = async () => { scheduler.run(first); await lab.idle(); await lab.at(clock.now); };
  await go();
  const { nextAt } = await lab.item(page);
  assert.ok(Date.parse(nextAt!) > START, `${nextAt}`);
  assert.equal(store.history(page).length, 0);
  await lab.at(Date.parse(nextAt!) + 1);
  assert.deepEqual([lab.last(page).status, lab.last(page).follows.run], ['succeeded', lab.last(first).run]);
  broken = true;
  for (let i = 0; i < 3; i++) await go();
  assert.equal(store.history(next).filter(run => run.status === 'failed').length, 3);
  await go();
  const wait = Date.parse((await lab.item(next)).nextAt!) - clock.now;
  assert.ok(wait > HOUR && wait <= 2 * HOUR, `${wait / MINUTE} minutes`);
  // By hand it starts at once, and what waited is done with that.
  broken = false;
  scheduler.run(next);
  await lab.idle();
  assert.deepEqual([lab.last(next).status, lab.last(next).trigger, lab.last(next).follows.run, (await lab.item(next)).nextAt], ['succeeded', 'manual', lab.last(first).run, undefined]);
});

test('by hand it gets the last run of the other one that counts; where there is none it gets nothing', async t => {
  let broken = false, told: RunTrigger | undefined;
  const lab = scheduleLab(t, START, { first: () => { if (broken) throw new Error('no'); return { summary: 'good one' }; }, next: trigger => { told = trigger; } }), { store, scheduler } = lab;
  const first = store.save(module('first'), START), next = store.save(module('next', { enabled: false, after: { schedule: first, on: 'success' } }), START);
  scheduler.run(next);
  await lab.idle();
  assert.deepEqual([told, lab.last(next).follows], [{}, undefined]);
  await lab.at(ONE);
  broken = true;
  await lab.at(ONE + DAY);
  scheduler.run(next);
  await lab.idle();
  assert.equal(told!.before!.summary, 'good one');
});

test('large results and files of the other one are handed on whole, and a run that is gone for good is said to be', async t => {
  let told: RunTrigger | undefined;
  const many = Array.from({ length: 20_000 }, (_, i) => ({ link: `https://a.example/${i}`, text: 'x'.repeat(40) }));
  const lab = scheduleLab(t, START, {
    first: (_trigger, { folder }) => { const file = join(folder(), 'list.csv'); mkdirSync(folder(), { recursive: true }); writeFileSync(file, 'a,b'); return { rows: many, blocks: [{ type: 'file', path: file }] }; },
    next: trigger => { told = trigger; }
  }), { store } = lab;
  const first = store.save(module('first'), START), next = store.save(module('next', { after: { schedule: first, on: 'success' } }), START);
  await lab.at(ONE);
  assert.ok(lab.last(first).resultBytes > 1e6);
  assert.deepEqual([told!.before!.rows.length, told!.before!.files.map(file => readFileSync(file, 'utf8'))], [20_000, ['a,b']]);
  // It ends, and is deleted before the next one runs.
  store.complete(first, store.claim(first, ONE + DAY, false, MINUTE)!.run, { status: 'succeeded', message: 'done' }, ONE + DAY);
  store.remove(first);
  await lab.at(ONE + DAY);
  assert.equal(store.history(next).length, 2);
  assert.deepEqual([told!.before!.name, told!.before!.message, told!.before!.rows], ['first', 'The record of this run has been removed.', []]);
});

test('a recipe that publishes comes after another schedule at once or not at all', async t => {
  const lab = scheduleLab(t, START), { store } = lab;
  const first = store.save(module('first'), START), post = store.save(plan({ name: 'post', url: undefined, recipe: { id: 'x.post', version: '1.0.0', inputs: {}, effects: 'publish' }, after: { schedule: first, on: 'success' } }), START);
  const { run } = store.claim(first, ONE, false, MINUTE)!;
  store.complete(first, run, { status: 'succeeded', message: 'done' }, ONE);
  assert.equal(store.claim(post, ONE + 6 * MINUTE, false, MINUTE), undefined);
  assert.deepEqual([lab.last(post).code, lab.last(post).startedBy.by, store.due(ONE + DAY).includes(post)], ['MISSED', 'after', false]);
});

test('the runner of the operating system hears what it waits for', async t => {
  const lab = scheduleLab(t, START, { first: () => undefined }), { store } = lab;
  const first = store.save(module('first'), START), next = store.save(module('next', { after: { schedule: first, on: 'success' } }), START);
  assert.deepEqual(dueNow(store, next, ONE), { due: false, code: 'NOT_DUE', message: 'It runs after "first", which has not ended since.', next: undefined });
  store.complete(first, store.claim(first, ONE, false, MINUTE)!.run, { status: 'succeeded', message: 'done' }, ONE);
  assert.deepEqual(dueNow(store, next, ONE + 9 * HOUR), { due: true });
});
