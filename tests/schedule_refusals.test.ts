import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { answer } from '../src/app/due.js';
import { exitsOf } from '../src/browser/network/exits.js';
import type { CadencePlan } from '../src/core/readTypes.js';
import type { WaymarkError } from '../src/errors.js';
import type { RunModule } from '../src/schedules/module.js';
import type { Pace } from '../src/schedules/pace.js';
import { SitePacer } from '../src/schedules/pacing.js';
import { planSchema, SitePushback, type Plan } from '../src/schedules/plan.js';
import { Scheduler } from '../src/schedules/scheduler.js';
import { ScheduleStore } from '../src/schedules/store.js';
import { RunVisits } from '../src/schedules/visits.js';
import { VisitWatcher } from '../src/schedules/watch.js';
import { accessServer } from './fixtures/accessServer.js';
import { removeDir } from './fixtures/removeDir.js';

// Issue #330: the visitors of the strategies have no sign-ins and are turned away often. What they met keeps visitors
// away from a site, and no account behind the same exit.

const SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const START = Date.parse('2026-12-20T00:00:00.000Z');
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
const daily = { enabled: true, time: '09:00', timezone: 'UTC', days: [1, 2, 3, 4, 5, 6, 7] };
const planOf = (more: Partial<Plan>) => planSchema.parse({ ...daily, name: 'a plan', ...more });

const plan: CadencePlan = { profile: 'me', phase: 'dwell', dwellMs: 1000, nextDelayMs: 30_000, effectivePagesPerHour: 120, speedFactor: 1, pagesRead: 1 };

/** Everybody leaves through one exit; who is called `collect-…` keeps no sign-ins. */
function open(file = ':memory:', pace: Partial<Pace> = {}) {
  const store = new ScheduleStore(file, () => 'exit');
  store.visits.isGuest = profile => profile.startsWith('collect-');
  store.pace = { ...store.pace, random: () => 0.5, ...pace };
  const at = (site: string, profile: string, page = 'item') => store.placeOf({ url: `https://${site}.example/${page}/1`, profile });
  const turnedAway = (site: string, profile: string, now: number, reason = 'challenge') => store.visits.refused(at(site, profile), { reason, profile }, now);
  /** For how many hours the site is left alone by this profile. */
  const rest = (site: string, profile: string, now: number) => { const held = store.visits.restOf(at(site, profile), now); return held && (held.until - now) / HOUR; };
  return { store, visits: store.visits, at, turnedAway, rest };
}

test('#330 a strategy that meets a captcha every day takes no run from an account behind the same exit', async () => {
  const clock = { now: START }, { store } = open();
  const strategy: RunModule = async (_job, visits) => {
    await visits.enter('https://site.example/hot', 'collect-1');
    return visits.refused('https://site.example/hot', 'collect-1', 'challenge');
  };
  const scheduler = new Scheduler(store, async job => ({ title: 't', text: 'text', url: job.url }), undefined, () => true, () => clock.now, HOUR, {}, strategy, { settleMs: 0, freeMb: async () => 8000 });
  const visitors = store.save(planOf({ module: 'hot-list' }), START), account = store.save(planOf({ url: 'https://site.example/home', time: '09:05', profile: 'me' }), START);
  for (let day = 0; day < 9; day++) for (const minute of [0, 1, 5, 6, 7]) {
    clock.now = START + day * DAY + 9 * HOUR + minute * MINUTE;
    scheduler.tick();
    while (scheduler.running()) await new Promise(done => setTimeout(done, 1));
  }
  assert.deepEqual(store.history(account).map(({ status, code }) => code ?? status), Array(9).fill('succeeded'));
  const seen = store.history(visitors).map(({ code }) => code);
  assert.equal(seen.length, 9);
  assert.ok(seen.includes('SITE_PACED') && seen.includes('SITE_PUSHBACK'), 'the visitors keep away for longer and longer');
  await scheduler.stop();
});

test('#330 what an account met keeps everybody away, what a visitor met only visitors', () => {
  const { store, visits, turnedAway, rest } = open();
  turnedAway('one', 'collect-1', START);
  assert.deepEqual([rest('one', 'collect-1', START), rest('one', 'collect-2', START), rest('one', 'me', START)], [3, 3, undefined]);
  assert.deepEqual([visits.state(store.placeOf({ url: 'https://one.example/item/1', profile: 'me' }), START).resting, visits.state(store.placeOf({ url: 'https://one.example/item/1', profile: 'collect-1' }), START).resting.length], [[], 2], 'the list of what rests says the same');
  turnedAway('two', 'me', START);
  assert.deepEqual([rest('two', 'collect-1', START), rest('two', 'me', START), rest('two', 'other', START)], [3, 3, 3]);
  // Whoever does not say who comes is held to everything, as before.
  assert.ok(visits.restOf(visits.place('https://one.example/item/1', 'exit'), START));
  store.close();
});

test('#330 one type of page after the other: a visitor is kept from the whole site, an account from what it met itself', () => {
  const { store, turnedAway, rest, visits, at } = open();
  turnedAway('one', 'collect-1', START, 'HTTP 403');
  assert.equal(turnedAway('one', 'me', START + MINUTE, 'login_wall').whole, false, 'the 403 of a visitor is no second refusal for the account');
  assert.equal(visits.restOf(at('one', 'me', 'search'), START + MINUTE), undefined);
  turnedAway('three', 'collect-1', START, 'HTTP 403');
  assert.equal(visits.refused(at('three', 'collect-1', 'search'), { reason: 'HTTP 403', profile: 'collect-1' }, START + MINUTE).whole, true);
  assert.equal(rest('three', 'me', START + MINUTE), undefined);
  store.close();
});

test('#330 a rest grows with the refusals of its own kind, and who is let in ends only that', () => {
  const { store, visits, at, turnedAway, rest } = open();
  for (const day of [0, 1, 2]) turnedAway('one', 'collect-1', START + day * DAY);
  const now = START + 2 * DAY;
  assert.equal(rest('one', 'collect-1', now), 12);
  turnedAway('one', 'me', now);
  assert.deepEqual([rest('one', 'me', now), rest('one', 'collect-1', now)], [3, 12], 'the first refusal of an account is its first');
  // Somebody solves the captcha of the account. That says nothing about visitors.
  visits.accepted(at('one', 'me'), 'me', now + MINUTE);
  assert.deepEqual([rest('one', 'me', now), rest('one', 'collect-1', now)], [undefined, 12]);
  turnedAway('two', 'me', now); turnedAway('two', 'collect-1', now);
  visits.accepted(at('two', 'collect-1'), 'collect-1', now + MINUTE);
  assert.deepEqual([rest('two', 'me', now), rest('two', 'collect-1', now)], [3, 3], 'what the account met still holds for both');
  store.close();
});

test('#330 two sites that turn visitors away slow visitors down, not accounts; every visit counts for both', () => {
  const { store, visits, at, turnedAway } = open(undefined, { gapMs: MINUTE, jitter: 0 });
  turnedAway('one', 'collect-1', START); turnedAway('two', 'collect-2', START + MINUTE);
  const now = START + 2 * MINUTE, limit = (profile: string) => visits.state(at('free', profile), now).visits.hourLimit;
  assert.deepEqual([limit('me'), limit('collect-1')], [120, 78]);
  visits.add(at('free', 'collect-1'), 'collect-1', now, now, 200);
  const gap = (profile: string) => visits.turn(at('free', profile), now).at - now;
  assert.deepEqual([gap('me'), Math.round(gap('collect-1') / SECOND)], [MINUTE, 92], 'the same visit: a visitor waits as much longer as it is slower');
  assert.equal(visits.gapOf(at('free', 'me'), now), now + MINUTE);
  visits.add(at('free', 'me'), 'me', now + 5 * MINUTE, now + 5 * MINUTE, 200);
  for (const profile of ['me', 'collect-1']) assert.equal(visits.state(at('free', profile), now + 6 * MINUTE).visits.hour, 2);
  // An account that is turned away as well: now it is slower too, by its own.
  turnedAway('three', 'me', now); turnedAway('four', 'me', now);
  assert.deepEqual([limit('me'), limit('collect-1') < 78], [78, true]);
  store.close();
});

test('#330 refusals of 0.38 are kept: those of a visitor by its name, those of nobody known for everybody', t => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-330-')), file = join(dir, 's.sqlite');
  t.after(() => removeDir(dir));
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE refusals (site TEXT NOT NULL, exit TEXT NOT NULL, type TEXT NOT NULL, until INTEGER NOT NULL, asked INTEGER NOT NULL, step INTEGER NOT NULL, at INTEGER NOT NULL, reason TEXT NOT NULL, profile TEXT NOT NULL, PRIMARY KEY(site,exit,type))');
  for (const [site, profile] of [['one', 'collect-1'], ['two', ''], ['three', 'me']]) db.prepare("INSERT INTO refusals VALUES(?,'exit','*',?,0,1,?,'challenge',?)").run(`${site}.example`, START + HOUR, START, profile);
  db.close();
  const { store, visits, at, turnedAway, rest } = open(file);
  assert.deepEqual(['one', 'two', 'three'].map(site => [rest(site, 'me', START), rest(site, 'collect-1', START)]), [[undefined, 1], [1, 1], [1, 1]]);
  // The next refusal of a visitor goes on from the old one.
  turnedAway('one', 'collect-2', START + 2 * HOUR);
  assert.equal(rest('one', 'collect-1', START + 2 * HOUR), 12);
  visits.accepted(at('three', 'collect-1'), 'collect-1', START + MINUTE);
  assert.equal(rest('three', 'me', START + MINUTE)! > 0, true);
  store.close();
  const count = new DatabaseSync(file);
  assert.equal(Number(count.prepare('SELECT count(*) AS n FROM refusals').get()!.n), 3, 'an upgrade that finds fewer rows than before is taken back');
  count.close();
});

test('#330 within one run: an account goes on where its visitors were turned away, visitors not where the account was', async () => {
  const { store, visits: ledger } = open(), pacer = new SitePacer(ledger);
  const runOf = (manual: boolean) => new RunVisits({
    pacer, ledger, now: () => START, signal: new AbortController().signal, manual, placeOf: (url, profile) => store.placeOf({ url, profile }),
    pause: (place, refusal) => ledger.refused(place, refusal, START)
  });
  for (const manual of [true, false]) {
    const site = manual ? 'one' : 'two', url = `https://${site}.example/item/1`, run = runOf(manual);
    await run.enter(url, 'collect-1');
    assert.throws(() => run.refused(url, 'collect-1', 'challenge'), SitePushback);
    await assert.rejects(run.enter(url, 'collect-2'), /site_cooldown/);
    await run.enter(url, 'me');
    assert.deepEqual(run.places().map(({ account }) => account ?? false), [false, true], 'two ways to the site: one rests, the other is open');
    assert.throws(() => run.refused(url, 'me', 'challenge'), SitePushback);
    await assert.rejects(run.enter(url, 'me'), /site_cooldown/);
    await run.leave();
    const other = `https://${site}-too.example/item/1`, next = runOf(manual);
    await next.enter(other, 'me');
    assert.throws(() => next.refused(other, 'me', 'login_wall'), SitePushback);
    await assert.rejects(next.enter(other, 'collect-1'), /site_cooldown/);
    await next.leave();
  }
  store.close();
});

test('#330 agents: the captcha of a visitor holds up no page of an account', () => {
  const { store } = open(), watch = new VisitWatcher(store, new SitePacer(store.visits), 'refuse', () => START), url = 'https://one.example/item/1';
  const refused = (profile: string) => { try { watch.allow(profile, url, 'exit'); return false; } catch (error) { return (error as WaymarkError).code === 'SITE_PACED'; } };
  for (const meet of [
    () => watch.found('collect-1', url, 'exit', 'challenge'),
    () => watch.visited({ profile: 'collect-1', url, exit: 'exit', at: START, ended: START, httpStatus: 429 })
  ]) {
    meet();
    assert.deepEqual([refused('me'), refused('collect-2')], [false, true]);
    assert.deepEqual([watch.paced('me', url, 'exit', plan).resting, typeof watch.paced('collect-2', url, 'exit', plan).resting], [undefined, 'string']);
    store.visits.accepted(store.placeOf({ url, profile: 'collect-1' }), 'collect-1', START);
  }
  watch.found('me', url, 'exit', 'challenge');
  assert.deepEqual([refused('me'), refused('collect-2')], [true, true]);
  store.close();
});

test('#330 the server and the check before a run know which profiles keep no sign-ins', async t => {
  const s = await accessServer({ access: 'token' });
  try {
    s.config.profiles = { ...s.config.profiles, 'collect-1': { cookies: { anonymous: true } } };
    const url = 'https://one.example/item/1', exit = exitsOf(s.config)!.keyOf('work', url);
    const watch = s.runtime.egressHealth.visits!;
    watch.found('collect-1', url, exit, 'challenge');
    assert.deepEqual([watch.paced('work', url, exit, plan).resting, watch.paced('collect-1', url, exit, plan).resting], [undefined, 'one.example: challenge']);
    assert.deepEqual((await s.send('/api/pacing?sites=one.example&profile=work', { token: s.master() })).body.sites[0].resting, []);
  } finally { await s.close(); }

  const dir = mkdtempSync(join(tmpdir(), 'wm-330-')), config = join(dir, 'config.json'), before = process.env.WAYMARK_CONFIG;
  t.after(() => { if (before === undefined) delete process.env.WAYMARK_CONFIG; else process.env.WAYMARK_CONFIG = before; removeDir(dir); });
  writeFileSync(config, JSON.stringify({ settingsFile: join(dir, 'settings.json'), browser: { userDataDir: join(dir, 'profile') }, audit: { directory: join(dir, 'audit') }, proxy: { default: 'direct' }, profiles: { shop: {}, 'collect-1': { cookies: { anonymous: true } } } }));
  process.env.WAYMARK_CONFIG = config;
  mkdirSync(join(dir, 'tasks'));
  const store = new ScheduleStore(join(dir, 'tasks', `schedules-${answer('').instance}.sqlite`), () => 'direct'), now = START + 9 * HOUR;
  const id = store.save(planOf({ url: 'https://one.example/item/1', profile: 'shop' }), START), visitor = store.save(planOf({ url: 'https://one.example/item/2', profile: 'collect-1' }), START);
  store.visits.refused(store.placeOf({ url: 'https://one.example/item/1', profile: 'collect-1' }), { reason: 'challenge', profile: 'collect-1' }, now);
  store.close();
  assert.deepEqual([answer(id, { due: true }, now).due, answer(visitor, { due: true }, now).code], [true, 'SITE_PACED']);
});
