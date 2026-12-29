import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { answer, dueNow } from '../src/app/due.js';
import type { RunModule } from '../src/schedules/module.js';
import { planSchema, type Capture, type Plan, type Sample } from '../src/schedules/plan.js';
import { Scheduler } from '../src/schedules/scheduler.js';
import { NO_MODULES, scheduleService } from '../src/schedules/service.js';
import { ScheduleStore } from '../src/schedules/store.js';
import { removeDir } from './fixtures/removeDir.js';

// What a schedule meets in weeks of running: other processes, a computer that sleeps, a clock that is put right.

const HOUR = 3600_000, DAY = 24 * HOUR, START = Date.parse('2026-12-21T00:30:00.000Z');
const base = { enabled: true, time: '01:00', timezone: 'UTC', days: [1, 2, 3, 4, 5, 6, 7] };
const plan = (more: Partial<Plan> = {}) => planSchema.parse({ ...base, name: 'page', ...(more.module || more.items || more.recipe ? {} : { url: 'https://a.example/x' }), ...more });

function folder(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'wm-lifetime-'));
  t.after(() => removeDir(dir));
  return dir;
}

const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));
const sample: Sample = { title: 't', text: 'some text', url: 'https://a.example/x' };

function setup(t: TestContext, { capture = async () => sample, module }: { capture?: Capture; module?: RunModule } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-lifetime-')), clock = { now: START }, file = join(dir, 's.sqlite'), store = new ScheduleStore(file, () => 'exit');
  const scheduler = new Scheduler(store, capture, undefined, () => true, () => clock.now, 60_000, { gapMs: 0, jitter: 0 }, module);
  t.after(async () => { await scheduler.stop(); await removeDir(dir); });
  const idle = async () => { while (scheduler.running() || scheduler.folders.looking) await sleep(5); };
  /** Runs what is due at this time and waits for its record. */
  const at = async (time: number) => { clock.now = time; scheduler.tick(); await idle(); };
  return { file, store, scheduler, clock, at, idle, last: (id: string) => store.history(id, 1)[0], next: (id: string) => store.list().find(item => item.id === id)!.nextAt };
}

test('`waymark run` hears of every kind of schedule how long its run may take', t => {
  const dir = folder(t), config = join(dir, 'config.json'), before = process.env.WAYMARK_CONFIG;
  writeFileSync(config, JSON.stringify({ settingsFile: join(dir, 'settings.json'), browser: { userDataDir: join(dir, 'profile') }, audit: { directory: join(dir, 'audit') } }));
  process.env.WAYMARK_CONFIG = config;
  t.after(() => { if (before === undefined) delete process.env.WAYMARK_CONFIG; else process.env.WAYMARK_CONFIG = before; });
  mkdirSync(join(dir, 'tasks'));
  const store = new ScheduleStore(join(dir, 'tasks', `schedules-${answer('').instance}.sqlite`));
  store.save(plan(), START);
  store.save(plan({ name: 'module', module: 'job' }), START);
  store.save(plan({ name: 'list', items: [{ name: 'a', url: 'https://a.example/1' }, { name: 'b', url: 'https://a.example/2' }], visits: 2 }), START);
  store.save(plan({ name: 'recipe', limitMinutes: 300, recipe: { id: 'watch.prices', version: '1.0.0', inputs: {}, effects: 'read' } }), START);
  store.close();
  assert.deepEqual(['page', 'module', 'list', 'recipe'].map(name => answer(name, { due: true }, START).plan!.minutes), [3, 15, 8, 300]);
  // A list and a recipe have no address and no module to be named after; the runner takes their id.
  assert.deepEqual(['list', 'recipe'].map(name => { const { url, module, id } = answer(name, {}, START).plan!; return [url, module, typeof id]; }), Array(2).fill([undefined, undefined, 'string']));
});

test('a run that the computer slept through keeps what it read, and nobody says that it stopped', async t => {
  let read: () => void = () => undefined;
  const { store, scheduler, clock, last, idle } = setup(t, { capture: () => new Promise(resolve => { read = () => resolve(sample); }) });
  const id = store.save(plan(), START);
  clock.now = START + HOUR;
  scheduler.tick();
  assert.equal(last(id).status, 'running');
  // The lid was closed for two hours. The clock on the wall went on, the time limit of the run did not.
  clock.now += 2 * HOUR;
  scheduler.tick();
  assert.deepEqual([last(id).status, store.stateOf(id)], ['running', 'running']);
  // Nor does the check of a system timer end it, which comes at the same moment.
  assert.equal(dueNow(store, id, clock.now, true).code, 'NOT_DUE');
  assert.equal(last(id).status, 'running');
  read();
  await idle();
  assert.deepEqual([last(id).status, last(id).excerpt?.text, store.stateOf(id)], ['succeeded', 'some text', 'on'], last(id).message);
  assert.equal(store.history(id).length, 1);
});

test('a schedule that failed for days is tried at its next time when somebody saves it, or switches it off and on', async t => {
  let works = false;
  const { store, at, last } = setup(t, { capture: async () => { if (!works) throw new Error('the site is down'); return sample; } });
  const id = store.save(plan(), START), day = (n: number) => START + n * DAY + HOUR;
  const save = (more: Partial<Plan> = {}) => { const { revision } = store.list()[0]; store.save({ ...store.get(id), ...more }, day(4), id, revision); };
  for (let n = 0; n < 4; n++) await at(day(n));
  assert.deepEqual([last(id).status, last(id).code], ['skipped', 'FAILING'], 'the fourth day waits');
  save();
  await at(day(5));
  assert.equal(last(id).status, 'failed', 'saved as it was, it is tried again');
  await at(day(6));
  assert.equal(last(id).status, 'failed', 'and only what failed since then counts');
  await at(day(7));
  await at(day(8));
  assert.equal(last(id).code, 'FAILING');
  save({ enabled: false });
  save({ enabled: true });
  works = true;
  await at(day(9));
  assert.equal(last(id).status, 'succeeded');
});

test('a system timer that comes too late for a recipe that publishes starts no Waymark for it', t => {
  const { store } = setup(t), recipe = { id: 'shop.post', version: '1.0.0', inputs: {}, effects: 'publish', grant: { effect: 'publish', by: 'me', at: new Date(START).toISOString() } } as Plan['recipe'];
  const [post, read] = [plan({ name: 'post', recipe }), plan({ name: 'read', recipe: { ...recipe!, effects: 'read', grant: undefined } })].map(one => store.save(one, START));
  // It was asked at boot, forty minutes after one o'clock.
  const now = START + 70 * 60_000, { due, code, message } = dueNow(store, post, now);
  assert.deepEqual([due, code, message], [false, 'MISSED', 'Its time was more than 5 minutes ago, and what it does is not made up for.']);
  assert.deepEqual([store.history(post)[0].code, store.stateOf(post)], ['MISSED', 'on']);
  assert.equal(dueNow(store, read, now).due, true, 'a reading is made up for within six hours');
});

test('a job in a file leaves a paused schedule of its name as it was, and its own runs stay together', async t => {
  const { store, scheduler } = setup(t), profiles = () => [{ name: 'default' }, { name: 'work' }];
  const service = scheduleService(scheduler, { scripts: async () => ['list'], profiles, modules: { ...NO_MODULES, check: async () => undefined }, now: () => START });
  const planned = [plan({ name: 'watch', module: 'watch', enabled: false, time: '09:00', timezone: 'Asia/Shanghai', limitMinutes: 300, watch: tmpdir() }), plan({ name: 'lamp', enabled: false, interval: { unit: 'hours', every: 6, anchor: '2026-12-21T01:00:00.000Z' }, profile: 'work' })];
  const ids = planned.map(one => store.save(one, START));
  const jobs = [{ name: 'watch', module: 'watch' }, { name: 'lamp', url: 'https://a.example/x' }];
  const kept = [await service.once(jobs[0]), await service.once(jobs[1])].map(({ id }) => id);
  assert.deepEqual(ids.map(id => store.get(id)), planned);
  assert.deepEqual([(await service.once(jobs[0])).id, (await service.once({ ...jobs[1], script: 'list', limitMinutes: 5 })).id], kept, 'the file may say something else about the work');
  assert.equal(store.list().length, 4);
});
