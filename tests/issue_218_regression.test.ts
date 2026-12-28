import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { loadConfig } from '../src/config.js';
import { followModulesAtOnce, modulesAtOnceOf } from '../src/core/modulesAtOnce.js';
import { failingOf } from '../src/schedules/due.js';
import type { RunModule } from '../src/schedules/module.js';
import { SPARE_MB, type ModuleRules } from '../src/schedules/moduleLane.js';
import { SitePacer } from '../src/schedules/pacing.js';
import { planSchema, type ModuleJob, type Plan, type Sample } from '../src/schedules/plan.js';
import { Scheduler } from '../src/schedules/scheduler.js';
import { NO_MODULES, scheduleService } from '../src/schedules/service.js';
import { ScheduleStore } from '../src/schedules/store.js';
import { RunVisits } from '../src/schedules/visits.js';
import { accessServer } from './fixtures/accessServer.js';
import { removeDir } from './fixtures/removeDir.js';

// Issue #218: workflow modules run beside each other. What used to be forbidden because of it is found out instead.

const base = { enabled: true, time: '00:00', timezone: 'UTC', days: [1, 2, 3, 4, 5, 6, 7] };
const jobPlan = (module: string, more: Partial<Plan> = {}) => planSchema.parse({ ...base, name: module, module, ...more });
const pagePlan = (url: string, more: Partial<Plan> = {}) => planSchema.parse({ ...base, name: url, url, ...more });
const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));
async function until<T>(what: string, check: () => T | undefined | false, ms = 5000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(5)) { const value = check(); if (value) return value; }
  throw new Error(`timed out waiting for ${what}`);
}
const A = 'https://a.example/x', B = 'https://b.example/x', C = 'https://c.example/x';

type Work = (visits: RunVisits, signal: AbortSignal) => Promise<unknown>;
function setup(t: TestContext, { modules = {}, gapMs = 0, capture }: { modules?: Partial<ModuleRules>; gapMs?: number; capture?: (url: string, signal: AbortSignal) => Promise<Sample> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-218-')), store = new ScheduleStore(join(dir, 's.sqlite'), () => 'exit');
  const works = new Map<string, Work>(), events: string[] = [];
  const module: RunModule = async (plan: ModuleJob, visits, signal) => {
    events.push(`+${plan.name}`);
    try { return { value: await works.get(plan.module)!(visits, signal), moduleHash: 'h' }; } finally { events.push(`-${plan.name}`); }
  };
  const read = (plan: { url: string }, signal: AbortSignal) => capture ? capture(plan.url, signal) : Promise.resolve({ title: 't', text: 'text', url: plan.url });
  const scheduler = new Scheduler(store, read, undefined, () => true, Date.now, 60_000, { gapMs, jitter: 0 }, module, { settleMs: 0, freeMb: async () => 8000, ...modules });
  t.after(async () => { await scheduler.stop(); removeDir(dir); });
  /** A plan whose time has come. */
  const due = (plan: Plan) => {
    const anchor = Math.floor(Date.now() / 60_000) * 60_000 - 3600_000;
    return store.save({ ...plan, interval: { unit: 'hours', every: 1, anchor: new Date(anchor).toISOString() } }, anchor);
  };
  const last = (id: string) => store.history(id, 1)[0];
  const ended = (id: string) => until(`the end of ${store.get(id).name}`, () => last(id) && last(id).status !== 'running' && last(id));
  const place = (url: string) => store.placeOf({ url });
  return { dir, store, scheduler, works, events, due, last, ended, place };
}
/** A module that stays until it is let go. */
const staying = () => { let go!: () => void; const gone = new Promise<void>(done => { go = done; }); return { work: async () => { await gone; return []; }, go }; };

test('#218: modules that are due together overlap, page plans run beside them, and a module never overlaps itself', async t => {
  let leave!: () => void;
  const { scheduler, works, events, due, last, ended, store } = setup(t, { capture: url => new Promise(done => { leave = () => done({ title: 't', text: 'text', url }); }) });
  const [one, two] = [staying(), staying()];
  works.set('one', one.work); works.set('two', two.work);
  const ids = [due(jobPlan('one')), due(jobPlan('two')), due(jobPlan('one', { name: 'one again' })), due(pagePlan(A))];
  scheduler.tick();
  await until('both modules', () => events.includes('+one') && events.includes('+two'));
  await until('the page', () => leave);
  assert.deepEqual(ids.map(id => last(id)?.status), ['running', 'running', undefined, 'running'], 'the same module waits, everything else runs');
  assert.deepEqual(scheduler.waiting.get(ids[2]), { code: 'SAME_MODULE', schedule: 'one' });
  assert.throws(() => scheduler.run(ids[2]), /Workflow module "one" is already running, for the schedule "one"\. .* Try again when it has finished\./);
  leave();
  one.go();
  assert.equal((await ended(ids[0])).status, 'succeeded');
  assert.equal((await ended(ids[2])).status, 'succeeded', 'it follows as soon as the other has ended');
  assert.ok(events.indexOf('+one again') > events.indexOf('-one'));
  assert.equal(scheduler.waiting.size, 0);
  assert.equal(last(ids[1]).status, 'running');
  two.go();
  await ended(ids[1]);
  assert.equal(store.history(ids[2]).length, 1);
});

test('two watched folders do not keep scanning each other while the module lane is full', async t => {
  const { dir, store, scheduler, works, due, ended } = setup(t, { modules: { atOnce: () => 1 } });
  const busy = staying(), scans: Array<(changed: boolean) => void> = [];
  works.set('busy', busy.work);
  due(jobPlan('busy'));
  const ids = ['one', 'two'].map(name => {
    works.set(name, async () => []);
    const id = due(jobPlan(name, { watch: join(dir, name) })), start = Date.now() - 1000;
    const prior = store.claim(id, start, true, 60_000)!;
    store.complete(id, prior.run, { status: 'succeeded', message: 'previous run' }, start);
    return id;
  });
  scheduler.folders.look = () => new Promise(resolve => scans.push(resolve));
  try {
    scheduler.tick();
    scheduler.tick();
    assert.equal(scans.length, 2);
    for (const finish of scans) finish(true);
    await Promise.resolve();
    assert.deepEqual(ids.map(id => scheduler.waiting.get(id)?.code), ['MODULES_FULL', 'MODULES_FULL']);
    assert.equal(scans.length, 2, 'each completed check leaves the other folder alone');
  } finally { busy.go(); }
  await until('both watched modules to start', () => ids.every(id => store.history(id).length === 2));
  for (const id of ids) assert.equal((await ended(id)).status, 'succeeded');
  assert.equal(scans.length, 2, 'the freed worker can use the checks already made');
});

test('#218: three run at once by default; another number holds from the next start on and ends nothing', async t => {
  for (const [set, expected] of [[undefined, 3], [1, 1], [2, 2], [5, 5]] as const) await t.test(`set to ${set}`, async t => {
    let atOnce = set;
    const { scheduler, works, events, due, last, ended } = setup(t, { modules: set === undefined ? {} : { atOnce: () => atOnce! } });
    const names = ['a', 'b', 'c', 'd', 'e', 'f'], stay = names.map(name => { const one = staying(); works.set(name, one.work); return one; });
    const ids = names.map(name => due(jobPlan(name)));
    scheduler.tick();
    await until('the first', () => events.length === expected);
    await sleep(40);
    assert.equal(events.length, expected);
    assert.deepEqual(scheduler.waiting.get(ids.at(-1)!), { code: 'MODULES_FULL', limit: expected });
    assert.throws(() => scheduler.run(ids.at(-1)!), new RegExp(`${expected} workflow modules? (is|are) running \\(a.*ecosystem\\.modulesAtOnce is ${expected}\\. Try again`));
    if (set === 5) {
      atOnce = 1;
      scheduler.tick();
      stay[0].go();
      await ended(ids[0]);
      await sleep(40);
      assert.deepEqual([events.filter(event => event.startsWith('+')).length, last(ids[1]).status, last(ids[5])?.status], [5, 'running', undefined], 'lowered: those in progress go on, no new one starts');
    } else if (set === 1) {
      atOnce = 6;
      scheduler.tick();
      await until('all of them', () => events.length === 6);
    }
    stay.forEach(one => one.go());
  });
});

test('#218: sites taken in opposite order: one of the runs gives way, the other ends, and nothing stays held', async t => {
  for (const sites of [[A, B], [A, B, C]]) await t.test(`a circle of ${sites.length}`, async t => {
    const { scheduler, works, store, ended, place, last } = setup(t);
    let on = 0;
    const ids = sites.map((site, index) => {
      works.set(`m${index}`, async visits => {
        await visits.enter(site, `p${index}`);
        on++;
        await until('everybody on a site', () => on >= sites.length);
        await visits.enter(sites[(index + 1) % sites.length], `p${index}`);
        return { rows: [{ index }] };
      });
      return store.save(jobPlan(`m${index}`), Date.now());
    });
    ids.forEach(id => scheduler.run(id));
    const records = await Promise.all(ids.map(ended));
    const beaten = records.filter(({ code }) => code === 'SITE_DEADLOCK');
    assert.deepEqual([beaten.length, records.filter(({ status }) => status === 'succeeded').length], [1, sites.length - 1], JSON.stringify(records));
    assert.match(beaten[0].message, /^site_deadlock\. "m\d" is on [abc]\.example until it ends/);
    assert.equal(beaten[0].places.length, 2, 'the site it wanted is one it goes to, so next time it waits before it starts');
    await until('the end of all', () => !scheduler.running());
    for (const site of sites) assert.equal(scheduler.pacer.isBusy(place(site)), false, site);
    // It says nothing about the schedule, so it is not tried less often for it.
    const id = ids[records.indexOf(beaten[0])];
    assert.equal(last(id).code, 'SITE_DEADLOCK');
    for (let i = 0; i < 4; i++) { const claim = store.claim(id, Date.now() + i, true, 1000)!; store.complete(id, claim.run, { status: 'failed', message: 'x', code: 'SITE_DEADLOCK' }); }
    assert.equal(failingOf(store, { ...store.get(id), id }), undefined);
  });
});

test('#218: a module may catch the deadlock and go on elsewhere', async t => {
  const { scheduler, works, store, ended } = setup(t);
  let on = 0;
  const go = (first: string, second: string) => async (visits: RunVisits) => {
    await visits.enter(first, first);
    on++;
    await until('both', () => on === 2);
    const said = await visits.enter(second, first).then(() => 'there', error => `${error.code} ${error.origin}`);
    await visits.enter(C, first);
    return [said];
  };
  works.set('one', go(A, B)); works.set('two', go(B, A));
  const ids = ['one', 'two'].map(name => store.save(jobPlan(name), Date.now()));
  ids.forEach(id => scheduler.run(id));
  const records = await Promise.all(ids.map(ended));
  assert.deepEqual(records.map(({ status }) => status), ['succeeded', 'succeeded']);
  const said = records.map(({ result }) => result[0]).sort();
  assert.match(said[0], /^SITE_DEADLOCK https:\/\/[ab]\.example$/);
  assert.equal(said[1], 'there');
});

test('#218: who waits for a site gets it in the order of arrival, with the gap between visits', async t => {
  const { scheduler, works, due, ended } = setup(t, { gapMs: 120, modules: { atOnce: () => 5 } });
  const got: Array<{ name: string; at: number; left: number }> = [];
  const ids = ['w1', 'w2', 'w3', 'w4'].map((name, index) => {
    works.set(name, async visits => {
      await sleep(index * 15);
      await visits.enter(A, name);
      const entry = { name, at: Date.now(), left: 0 };
      got.push(entry);
      await sleep(30);
      entry.left = Date.now();
      return [];
    });
    return due(jobPlan(name));
  });
  // By the clock: somebody who starts a run by hand comes without the gap.
  ids.forEach(id => scheduler.run(id, false));
  await Promise.all(ids.map(ended));
  assert.deepEqual(got.map(({ name }) => name), ['w1', 'w2', 'w3', 'w4']);
  for (const [index, { at }] of got.entries()) if (index) assert.ok(at - got[index - 1].left >= 115, `${got[index].name} came ${at - got[index - 1].left} ms after ${got[index - 1].name} was done`);
});

test('a failed visit write releases the site and profile and hands the site to the next visitor', async t => {
  const { store, place } = setup(t), pacer = new SitePacer(store.visits), site = place(A);
  const error = new Error('visit write failed'), signal = new AbortController().signal;
  t.mock.method(store.visits, 'left', () => { throw error; });
  const leave = pacer.enter(site, Date.now(), 'p'), waiting = pacer.take(site, Date.now, signal, {}, false);
  assert.throws(() => leave(Date.now()), error);
  assert.equal(pacer.isOpen('p'), false);
  const next = await waiting;
  leave(Date.now()); // a late second release cannot disturb the new holder
  assert.equal(pacer.isBusy(site), true);
  assert.throws(() => next(Date.now()), error);
  assert.equal(pacer.isBusy(site), false);
});

test('a run still leaves its other sites when the first visit write fails', async t => {
  const { store, place } = setup(t), pacer = new SitePacer(store.visits), left: string[] = [];
  const visits = new RunVisits({ pacer, ledger: store.visits, signal: new AbortController().signal, now: Date.now,
    manual: true, placeOf: place, pause: () => assert.fail() });
  for (const url of [A, B]) await visits.enter(url, 'p');
  t.mock.method(store.visits, 'left', (site: ReturnType<typeof place>) => {
    left.push(site.site);
    if (left.length === 1) throw new Error('visit write failed');
  });
  await assert.rejects(visits.leave(), /visit write failed/);
  assert.deepEqual(left, [place(A).site, place(B).site]);
  for (const url of [A, B]) assert.equal(pacer.isBusy(place(url)), false);
});

test('#218: a profile is had for one call to the browser, and is part of a circle only when that call waits for a site', async t => {
  const { store } = setup(t), pacer = new SitePacer(store.visits), place = (url: string) => store.placeOf({ url }), signal = new AbortController().signal, now = Date.now;
  const one = { name: 'one' }, two = { name: 'two' };
  // Run one is on A; in a second branch it has a page open in P and is not waiting there. Run two waits for P, run one for B.
  const leaveB = await pacer.take(place(B), now, signal, two, false);
  await pacer.take(place(A), now, signal, one, false);
  let endCall!: () => void;
  const call = pacer.alone('p', signal, () => new Promise<void>(done => { endCall = done; }), one);
  const order: string[] = [];
  const second = pacer.alone('p', signal, async () => { order.push('two in p'); }, two);
  const third = pacer.alone('p', signal, async () => { order.push('one in p'); }, one);
  const wantsB = pacer.take(place(B), now, signal, one, false);
  await sleep(10);
  assert.equal(pacer.isOpen('p'), true);
  endCall();
  await Promise.all([call, second, third]);
  assert.deepEqual(order, ['two in p', 'one in p'], 'one at a time, in the order of arrival');
  leaveB();
  (await wantsB)();
  assert.equal(pacer.isOpen('p'), false);

  // The same with a call that itself waits: now one of them can never end.
  const stay = await pacer.take(place(B), now, signal, two, false);
  const inside = pacer.alone('p', signal, () => pacer.take(place(B), now, signal, one, false), one);
  await sleep(10);
  await assert.rejects(pacer.alone('p', signal, async () => undefined, two), /"one" has a page open in profile p and cannot go on before this run ends/);
  stay();
  (await inside)();
  pacer.forget(one);
  for (const url of [A, B]) assert.equal(pacer.isBusy(place(url)), false);
});

test('#218: stopping one run, or Waymark, while others wait leaves no site and no profile held', async t => {
  const { scheduler, works, store, ended, place } = setup(t), waiting: string[] = [];
  works.set('holder', async (visits, signal) => { await visits.enter(A, 'p'); await visits.alone('p', () => new Promise(() => {})).catch(() => undefined); return signal.aborted; });
  for (const name of ['next', 'after']) works.set(name, async visits => { await visits.enter(B + name, name); waiting.push(name); await visits.enter(A, 'q'); return []; });
  const [holder, next, after] = ['holder', 'next', 'after'].map(name => store.save(jobPlan(name), Date.now()));
  scheduler.run(holder);
  await until('the holder', () => scheduler.pacer.isBusy(place(A)));
  scheduler.run(next);
  await until('the first to wait', () => waiting.length === 1);
  await sleep(10);
  assert.equal(scheduler.stopRun(next), true);
  assert.equal((await ended(next)).code, 'STOPPED');
  await until('its other site', () => !scheduler.pacer.isBusy(place(B)));
  assert.equal(scheduler.pacer.isBusy(place(A)), true, 'the holder is still there');
  scheduler.run(after);
  await until('the second to wait', () => waiting.length === 2);
  const { pacer } = scheduler, places = [A, B].map(place);
  // The call of the holder never comes back; what it had is given back all the same.
  const stopped = scheduler.stop();
  await stopped;
  assert.deepEqual([...places.map(item => pacer.isBusy(item)), pacer.isOpen('p'), pacer.isOpen('q')], [false, false, false, false]);
});

test('#218: a due module waits while another is on a site it goes to, and while memory is short; alone it starts', async t => {
  let freeMb = SPARE_MB - 1, asked = 0;
  const { scheduler, works, store, due, last, ended, events } = setup(t, { modules: { freeMb: async () => { asked++; return freeMb; } } });
  const first = staying();
  works.set('first', async visits => { await visits.enter(A, 'p'); return await first.work(); });
  works.set('other', async () => []);
  works.set('same site', async visits => { await visits.enter(A, 'q'); return []; });
  const one = due(jobPlan('first')), other = due(jobPlan('other')), third = store.save(jobPlan('same site'), Date.now());
  scheduler.run(third);
  await ended(third);
  store.save({ ...store.get(third), interval: { unit: 'hours', every: 1, anchor: new Date(Math.floor(Date.now() / 60_000) * 60_000 - 3600_000).toISOString() } }, Date.now() - 3600_000, third, store.list().find(({ id }) => id === third)!.revision);
  scheduler.tick();
  await until('the first', () => events.includes('+first') && scheduler.pacer.isBusy(store.placeOf({ url: A })));
  await until('the measured memory', () => scheduler.waiting.get(other)?.code === 'LOW_MEMORY');
  assert.deepEqual(scheduler.waiting.get(other), { code: 'LOW_MEMORY', freeMb: SPARE_MB - 1 });
  scheduler.tick();
  assert.deepEqual(scheduler.waiting.get(third), { code: 'SITE_IN_USE', site: 'a.example' });
  assert.equal(last(other), undefined);
  assert.ok(asked >= 1);
  first.go();
  assert.equal((await ended(other)).status, 'succeeded', 'alone it needs no spare memory');
  freeMb = 8000;
  await ended(third);
  assert.equal((await ended(one)).status, 'succeeded');
});

test('#218: beside another module at most one starts at a time, so that what it needs shows before the next', async t => {
  const { scheduler, works, events, due } = setup(t, { modules: { settleMs: 80 } }), stay = ['a', 'b', 'c'].map(name => { const one = staying(); works.set(name, one.work); return one; });
  ['a', 'b', 'c'].forEach(name => due(jobPlan(name)));
  const began = Date.now(), at: number[] = [];
  scheduler.start();
  for (let n = 1; n <= 3; n++) { await until(`module ${n}`, () => events.length >= n); at.push(Date.now() - began); }
  assert.ok(at[1] - at[0] >= 60 && at[2] - at[1] >= 60, `started at ${at.join(', ')} ms`);
  stay.forEach(one => one.go());
});

test('#220: a module runs as long as its plan says, beyond 120 minutes and beyond the longest timer', async t => {
  const { scheduler, works, store, ended } = setup(t);
  works.set('long', async (_visits, signal) => { await sleep(30); return [signal.aborted]; });
  for (const limitMinutes of [121, 100_000, Number.MAX_SAFE_INTEGER]) {
    const id = store.save(jobPlan('long', { limitMinutes }), Date.now());
    scheduler.run(id);
    const record = await ended(id);
    assert.deepEqual([record.status, record.result], ['succeeded', [false]], `${limitMinutes}: ${record.message}`);
    await until('its end', () => !scheduler.running());
  }
  assert.equal(planSchema.safeParse({ ...base, name: 'x', module: 'x', limitMinutes: 0 }).success, false);
  const service = scheduleService(scheduler, { scripts: async () => [], profiles: () => [], modules: { ...NO_MODULES, check: async () => undefined }, now: Date.now });
  const id = store.save(jobPlan('long'), Date.now());
  assert.ok((await service.run(id, { minutes: 5000 })).run);
  await ended(id);
});

test('#218: the number is a setting: read from the file, changed in the console, and refused with a reason when it cannot be', async t => {
  const s = await accessServer({ access: 'token' }), warned = t.mock.method(console, 'warn', () => undefined);
  t.after(() => s.close());
  const file = s.config.settingsFile, saved = () => JSON.parse(readFileSync(file, 'utf8'));
  const token = s.master(), get = async () => (await s.send('/api/settings', { token })).body.modulesAtOnce;
  assert.equal(await get(), 3);
  const answered = await s.send('/api/settings', { token, body: { modulesAtOnce: 5 } });
  assert.deepEqual([answered.status, answered.body.modulesAtOnce, saved().ecosystem.modulesAtOnce], [200, 5, 5]);
  for (const wrong of [0, -1, 1.5, '4', null]) {
    const refused = await s.send('/api/settings', { token, body: { modulesAtOnce: wrong, showWorking: false } });
    assert.deepEqual([refused.status, refused.body.error], [400, `ecosystem.modulesAtOnce is ${JSON.stringify(wrong)}, and it must be a whole number from 1 up.`]);
  }
  assert.notEqual(s.config.taskSettings.showWorking, false, 'nothing of a refused request is applied');
  // Another setting leaves it as it is.
  assert.equal((await s.send('/api/settings', { token, body: { theme: 'dark' } })).status, 200);
  assert.deepEqual([saved().ecosystem.modulesAtOnce, await get()], [5, 5]);

  // Written into the file while Waymark runs.
  const atOnce = followModulesAtOnce(s.config), write = (value: unknown) => writeFileSync(file, JSON.stringify({ ...saved(), ecosystem: { modulesAtOnce: value } }, null, typeof value === 'number' ? value : 1));
  assert.equal(atOnce(), 5);
  write(7);
  assert.equal(atOnce(), 7);
  write('many');
  assert.equal(atOnce(), 7);
  assert.match(String(warned.mock.calls.at(-1)?.arguments[0]), /ecosystem\.modulesAtOnce is "many", and it must be a whole number from 1 up\. 7 stays in force\./);
});

test('#218: a number in the settings file holds at the start; one that cannot be is named there and leaves the default', t => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-218-config-')), before = process.env.WAYMARK_CONFIG, settings = join(dir, 'settings.json');
  t.after(() => { if (before === undefined) delete process.env.WAYMARK_CONFIG; else process.env.WAYMARK_CONFIG = before; removeDir(dir); });
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ settingsFile: settings }));
  process.env.WAYMARK_CONFIG = join(dir, 'config.json');
  for (const [value, expected, named] of [[1, 1, false], [12, 12, false], [0, 3, true], [-2, 3, true], ['three', 3, true]] as const) {
    writeFileSync(settings, JSON.stringify({ ecosystem: { modulesAtOnce: value } }));
    const config = loadConfig('server', { quiet: true }), said = config.configProvenance?.problems?.map(({ message }) => message) ?? [];
    assert.equal(modulesAtOnceOf(config), expected, String(value));
    assert.equal(said.some(message => /ecosystem\.modulesAtOnce is .* whole number from 1 up\. 3 applies\./.test(message)), named, said.join('\n'));
  }
});
