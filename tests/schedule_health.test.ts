import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createTranslator } from '../src/i18n.js';
import type { RunContext } from '../src/schedules/context.js';
import { healthOf, type RunFacts } from '../src/schedules/health.js';
import { HealthBook } from '../src/schedules/healthBook.js';
import { planSchema, type Plan } from '../src/schedules/plan.js';
import { keepResult } from '../src/schedules/results.js';
import { Scheduler } from '../src/schedules/scheduler.js';
import { NO_MODULES, scheduleService } from '../src/schedules/service.js';
import { ScheduleStore } from '../src/schedules/store.js';
import { clockIn, farOff, modifiedZ } from '../src/schedules/usual.js';

// How a schedule is doing, by its own history. A false alarm is worse than a late one, so both are measured here, on
// made histories of which it is known how healthy they are.

const DAY = 86_400_000, HOUR = 3_600_000, START = Date.UTC(2026, 0, 1, 8);
const EVERY_DAY = [1, 2, 3, 4, 5, 6, 7];
const plan = (more: Partial<Plan> = {}): Plan => planSchema.parse({ name: 'Prices', enabled: true, time: '08:00', timezone: 'UTC', days: EVERY_DAY, module: 'shops', ...more });
const reader = (locale: string) => { const { t } = createTranslator(locale); return { t, locale, zone: 'UTC' }; };
const NOW = START + 400 * DAY;

/** Runs of 1, 2, 3 … days, each with so many rows. */
const daily = (rows: number[], more: (n: number) => Partial<RunFacts> = () => ({}), gap = DAY): RunFacts[] => rows.map((count, n) => ({ at: new Date(START + n * gap).toISOString(), status: 'succeeded', rows: count, durationMs: 30_000, ...more(n) }));
const many = (n: number, rows: number) => Array.from({ length: n }, () => rows);
const told = (runs: RunFacts[], of = plan(), now = NOW) => { const { state, since, whatChanged } = healthOf(of, runs, now, reader('en')); return [state, since?.slice(5, 10), ...(whatChanged ? [whatChanged] : [])]; };

// ------------------------------------------------------------------------------------------------ made histories
/** The same numbers at every run of this test. */
function chance(seed: number) {
  const next = () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  const normal = () => Math.sqrt(-2 * Math.log(1 - next())) * Math.cos(2 * Math.PI * next());
  const poisson = (mean: number) => { if (mean > 60) return Math.max(0, Math.round(mean + Math.sqrt(mean) * normal())); const end = Math.exp(-mean); let n = 0; for (let p = next(); p > end; p *= next()) n++; return n; };
  const between = (a: number, b: number) => a + (b - a) * next();
  return { next, normal, poisson, between, /** As many small ones as large ones. */ about: (a: number, b: number) => Math.exp(between(Math.log(a), Math.log(b))) };
}
type Chance = ReturnType<typeof chance>;
/** A healthy series: how much its run of this day brings. `share`: of what there is, when something is broken. */
type Series = (n: number, share: number) => number;
const HEALTHY: Record<string, (chance: Chance) => Series> = {
  'counts of chance': c => { const mean = c.about(2, 300); return (_n, share) => c.poisson(mean * share); },
  'always about the same': c => { const usual = Math.round(c.about(5, 1000)); return (_n, share) => Math.round(usual * share) - (c.next() < 0.05 ? Math.floor(c.next() * usual * 0.05) : 0); },
  growing: c => { const mean = c.about(5, 200), by = c.between(1.005, 1.05); return (n, share) => c.poisson(mean * by ** n * share); },
  shrinking: c => { const mean = c.about(30, 500), by = c.between(0.98, 0.998); return (n, share) => c.poisson(mean * by ** n * share); },
  'quiet weekends': c => { const mean = c.about(20, 300), weekend = c.between(0, 0.4); return (n, share) => c.poisson(mean * share * ([0, 6].includes(new Date(START + n * DAY).getUTCDay()) ? weekend : 1)); },
  'often nothing': c => { const mean = c.about(5, 200), nothing = c.between(0.05, 0.6); return (_n, share) => c.next() < nothing ? 0 : c.poisson(mean * share); }
};

for (const seed of [20_261_229, 0x215d84f3, 0x467e2971]) test(`1,200 simulated healthy histories and a drop to a tenth (seed ${seed})`, t => {
  const job = plan(), words = reader('en');
  const EACH = 200, all = { histories: 0, looks: 0, wrong: 0, ever: 0 }, share = (part: number, of: number) => Math.round(1000 * part / of) / 10;
  for (const [kind, make] of Object.entries(HEALTHY)) {
    const c = chance(seed), found = [0, 0, 0, 0, 0, 0, 0];
    let looks = 0, wrong = 0, ever = 0;
    for (let i = 0; i < EACH; i++) {
      const series = make(c), length = Math.round(c.between(6, 90)), bare = () => ({ durationMs: undefined }), runs = daily(Array.from({ length }, (_, n) => series(n, 1)), bare);
      const thin = (rows: RunFacts[]) => healthOf(job, rows, NOW, words).state === 'thin';
      // Somebody looks after every run, for as long as the schedule exists.
      const alarms = runs.filter((_, n) => n >= 5 && thin(runs.slice(0, n + 1))).length;
      looks += length - 5; wrong += alarms; ever += Number(alarms > 0);
      const broken = daily([...runs.map(({ rows }) => rows!), ...Array.from({ length: found.length }, (_, n) => series(length + n, 0.1))], bare);
      found.forEach((_, n) => { found[n] += Number(thin(broken.slice(0, length + n + 1))); });
    }
    t.diagnostic(`${kind}: false at ${share(wrong, looks)} % of the looks, ever in ${share(ever, EACH)} % of the histories; a drop to a tenth is found after 1, 2, 3, 5 and 7 runs in ${[0, 1, 2, 4, 6].map(n => share(found[n], EACH)).join(', ')} %`);
    assert.ok(wrong / looks < 0.005, `${kind}: ${share(wrong, looks)} % of the looks`);
    // A series that is often empty for days looks like a broken one for a while.
    assert.ok(ever / EACH < (kind === 'often nothing' ? 0.08 : 0.025), `${kind}: ${share(ever, EACH)} % of the histories`);
    assert.ok(found[6] / EACH > (kind === 'often nothing' ? 0.35 : 0.75), `${kind}: ${share(found[6], EACH)} % found after a week`);
    all.histories += EACH; all.looks += looks; all.wrong += wrong; all.ever += ever;
  }
  t.diagnostic(`together: ${all.histories} histories, ${all.wrong} false of ${all.looks} looks, ever in ${all.ever} histories (${share(all.ever, all.histories)} %)`);
  assert.ok(all.histories >= 1000 && all.ever / all.histories < 0.01);
});

test('something new that comes by chance is not missed too early', { timeout: 120_000 }, t => {
  const job = plan(), words = reader('en');
  const c = chance(7), EACH = 250;
  let ever = 0, late = 0;
  for (let i = 0; i < EACH; i++) {
    // Something new on so many of the days, now more often and now less; then nothing any more.
    const often = c.between(0.2, 1), news = Array.from({ length: 150 }, () => c.next() < often), runs = daily(many(150, 10), n => ({ fresh: news[n] }));
    if (runs.some((_, n) => n % 9 === 8 && healthOf(job, runs.slice(0, n + 1), NOW, words).state === 'stale')) ever++;
    const over = daily(many(150 + 90, 10), n => ({ fresh: n < 150 && news[n] }));
    if (healthOf(job, over, NOW, words).state !== 'stale') late++;
  }
  t.diagnostic(`"nothing new" said wrongly in ${ever / EACH * 100} % of ${EACH} histories; after 90 days without anything it is not yet said in ${late / EACH * 100} %`);
  assert.ok(ever / EACH < 0.02 && late / EACH < 0.02);
});

// ------------------------------------------------------------------------------------------------ one by one
test('the modified z-score is that of Iglewicz and Hoaglin', () => {
  // Median 5, median deviation 1.
  assert.equal(modifiedZ(9, [3, 4, 5, 6, 7]), 0.6745 * 4);
  assert.equal(modifiedZ(5, [5, 5, 5]), 0);
  assert.equal(modifiedZ(4, [5, 5, 5]), -Infinity);
});

test('a fixed-size catalogue losing nine tenths is visible immediately, not a quiet or unobserved day', () => {
  for (const length of [7, 12, 28, 45]) for (const rows of [100, 180, 1000]) {
    const base = many(length, rows);
    assert.equal(told(daily([...base, rows / 10]))[0], 'thin');
    assert.equal(told(daily([...base, rows / 10, rows / 10]))[0], 'thin');
    assert.equal(told(daily([...base, rows / 10], n => ({ context: { inputs: n < length ? 'old' : 'new' } })))[0], 'new');
  }
  assert.notEqual(told(daily([...many(6, 100), 10]))[0], 'thin', 'first unseen weekday');
  assert.notEqual(told(daily([...many(14, 2), 0]))[0], 'thin', 'near-zero counts can vanish by chance');
  assert.notEqual(told(daily([0, ...many(14, 100), 0]))[0], 'thin', 'an intermittent series is not fixed');
  const early = daily([...many(14, 180), 18]);
  early.at(-1)!.at = new Date(START + 13 * DAY + 1000).toISOString();
  assert.notEqual(told(early)[0], 'thin', 'too soon after another run');
});

test('one row less in a series that never moves is no outlier, and half of it for two days is', () => {
  assert.deepEqual(told(daily([...many(12, 100), 99, 98])), ['steady', '01-01']);
  assert.equal(told(daily([...many(12, 100), 60, 60, 60, 60]))[0], 'steady');
  assert.equal(told(daily([...many(12, 100), 40]))[0], 'steady', 'the first time it waits for another run');
  assert.deepEqual(told(daily([...many(12, 100), 40, 41])), ['thin', '01-13']);
  // The longer it was never so, the less it waits.
  assert.deepEqual(told(daily([...many(60, 100), 3])), ['thin', '03-02']);
});

test('a quiet weekend is held against the weekends before it, and a first one says nothing', () => {
  // The first of January 2026 is a Thursday.
  const week = (n: number) => [0, 6].includes(new Date(START + n * DAY).getUTCDay()) ? 4 : 100, rows = Array.from({ length: 40 }, (_, n) => week(n));
  for (let n = 1; n <= rows.length; n++) assert.notEqual(told(daily(rows.slice(0, n)))[0], 'thin', `after ${n} days`);
  // A working day as quiet as a weekend is not usual.
  const broken = [...rows]; broken[39] = 5; broken[38] = 4;
  assert.equal(new Date(START + 39 * DAY).getUTCDay(), 1);
  assert.equal(told(daily([...rows.slice(0, 39), 5, 4, 6]))[0], 'thin');
});

test('nights without anything do not hide a day without anything, and a run right after another one says nothing', () => {
  const at = (n: number) => (n % 24 < 7 ? 1 : 60), clock = clockIn('UTC'), hourly = (rows: number[]) => rows.map((amount, n) => ({ at: START - 8 * HOUR + n * HOUR, amount }));
  const usual = Array.from({ length: 24 * 15 }, (_, n) => at(n));
  assert.equal(farOff(hourly(usual), true, clock), undefined);
  const { runs, amount } = farOff(hourly([...usual, ...many(24, 1)]), true, clock)!;
  assert.deepEqual([runs, amount], [17, 1], 'the hours of the day count, those of the night do not');
  // Pressed three times within ten minutes: nothing new can be there yet.
  const pressed = [1, 2, 3].map(n => ({ at: new Date(START + 29 * DAY + n * 200_000).toISOString(), status: 'succeeded', rows: 0 }));
  assert.equal(healthOf(plan(), [...daily(many(30, 50)), ...pressed], NOW).state, 'steady');
});

test('a drop that comes with a change of the method names the change', () => {
  const by = (version: string, exit = 'US'): RunContext => ({ waymark: '0.42.0', browser: 'chrome 159.0', recipe: { id: 'watch.prices', version, hash: version }, inputs: 'a', exit });
  const runs = (rows: number[], context: (n: number) => RunContext) => daily(rows, n => ({ context: context(n) }));
  assert.deepEqual(told(runs([...many(9, 200), 3, 4, 3], n => by(n < 9 ? '1.2.0' : '1.3.0'))), ['thin', '01-10', 'automation 1.2.0 to 1.3.0']);
  assert.deepEqual(told(runs([...many(9, 200), 3, 4, 3], n => by('1.2.0', n < 9 ? 'US' : 'DE'))), ['thin', '01-10', 'exit United States to Germany']);
  // Nothing of the method moved, so it was the site, or the browser, which is named too.
  assert.deepEqual(told(runs([...many(9, 200), 3, 4, 3], n => ({ ...by('1.2.0'), browser: n < 9 ? 'chrome 159.0' : 'chrome 160.0' }))), ['thin', '01-10', 'browser chrome 159.0 to chrome 160.0']);
  assert.deepEqual(told(runs([...many(9, 200), 3, 4, 3], () => by('1.2.0'))), ['thin', '01-10']);
  // An update that leaves the numbers as they were is no news.
  assert.deepEqual(told(runs([...many(9, 200), 199, 201], n => by(n < 9 ? '1.2.0' : '1.3.0'))), ['steady', '01-01']);
  // Another list is another question: few rows are no fault of it, and it begins anew.
  const other = (n: number) => ({ ...by('1.2.0'), inputs: n < 9 ? 'a' : 'b' });
  const asked = healthOf(plan(), runs([...many(9, 200), 3, 4, 3], other), NOW);
  assert.deepEqual([asked.state, asked.since?.slice(5, 10), asked.evidence.runs, asked.evidence.epoch, asked.why], ['new', '01-10', 3, 2, 'What it does was changed on Jan 10, 2026; too few runs since then to say.']);
  assert.equal(told(runs([...many(9, 200), ...many(6, 4)], other))[0], 'steady');
  // Within one part of the history the earlier parts have nothing to say: 60 are usual since the update, and 40 are no drop.
  assert.equal(told(runs([...many(9, 200), ...many(16, 60), 40, 40, 40], n => by(n < 9 ? '1.2.0' : '1.3.0')))[0], 'steady');
});

test('a level that lasts becomes the usual one', () => {
  const after = (days: number) => told(daily([...many(20, 200), ...many(days, 20)]))[0];
  assert.deepEqual([after(3), after(14), after(16)], ['thin', 'thin', 'steady']);
});

test('one failure of its own is enough, and what passes by itself is not', () => {
  const good = daily(many(8, 50)), ended = (...ends: Array<Partial<RunFacts>>): RunFacts[] => [...good, ...ends.map((end, n): RunFacts => ({ at: new Date(START + (8 + n) * DAY).toISOString(), status: 'failed', ...end }))];
  const wall = { code: 'SITE_PUSHBACK', message: 'Schedule stopped: login_wall. Other schedules for https://shop.example rest until 2026-01-09T10:31:45.811Z.' };
  const one = healthOf(plan(), ended(wall), NOW, reader('en'));
  assert.deepEqual([one.state, one.why, one.evidence.times, one.evidence.lastGood?.slice(5, 10)],
    ['failing', 'Failed on Jan 9, 2026: The site asked for a sign-in, so nothing was read. Other schedules for shop.example wait until Jan 9, 10:31 as well.', 1, '01-08']);
  assert.equal(healthOf(plan(), ended(wall, wall), START + 9.5 * DAY, reader('zh-CN')).why, '1月9日 08:00 起连续 2 次没有做成：网站要求先登录，所以没有读到。去 shop.example 的其他任务也等到 1月9日 10:31 以后。');
  const asleep = { status: 'interrupted', code: 'MISSED', message: 'Missed window (>6h); skipped.' }, offline = { code: 'OFFLINE' };
  assert.equal(told(ended(asleep, offline))[0], 'steady');
  assert.equal(told(ended(asleep, offline, asleep))[0], 'failing', 'it has not passed');
  assert.equal(told(ended({ status: 'interrupted', code: 'STOPPED', message: 'Stopped by hand.' }))[0], 'steady');
  assert.equal(told(ended({ ...wall, status: 'skipped' }))[0], 'steady');
  // The reason is that of the failure of its own, whatever came after it.
  assert.match(healthOf(plan(), ended(wall, asleep), NOW, reader('en')).why, /asked for a sign-in/);
  // Never a success: there is nothing that could have changed.
  const never = healthOf(plan(), ended({ code: 'HTTP_502' }, { code: 'HTTP_502' }).slice(8), NOW, reader('en'));
  assert.deepEqual([never.state, never.why, never.changed], ['failing', 'It has never worked (2 tries since Jan 9, 2026): The site answered 502: something is wrong on its side.', undefined]);
  const edited = ended({ code: 'NOTHING_READ', context: { recipe: { id: 'a', version: '1.0.1', hash: 'y' } } }).map((run, n) => n < 8 ? { ...run, context: { recipe: { id: 'a', version: '1.0.0', hash: 'x' } } } : run);
  assert.deepEqual(told(edited), ['failing', '01-09', 'automation 1.0.0 to 1.0.1']);
});

test('slow, stale, new, finished and paused', () => {
  const took = (ms: number[]) => daily(many(ms.length, 50), n => ({ durationMs: ms[n] }));
  assert.deepEqual(told(took([...many(12, 30_000), 95_000, 88_000])), ['slow', '01-13']);
  assert.equal(told(took([...many(12, 1_500), 8_900, 9_100]))[0], 'steady', 'seconds are nothing to anybody');
  const news = (days: number, last: number) => daily(many(days, 10), n => ({ fresh: n <= last && n % 2 === 0 }));
  assert.deepEqual(told(news(30, 20)), ['stale', '01-21']);
  assert.equal(told(news(28, 20))[0], 'steady');
  assert.equal(healthOf(plan(), news(30, 20), NOW, reader('en')).why, 'It runs as usual, but nothing new has come since Jan 21, 2026; before, that never took longer than 2 days.');
  assert.deepEqual(told([]), ['new', undefined]);
  assert.deepEqual(told(daily(many(4, 10))), ['new', '01-01']);
  const off = plan({ enabled: false }), done = daily(many(3, 10), n => n === 2 ? { done: true, code: 'DONE' } : {});
  assert.deepEqual([told(done, off)[0], told(daily(many(9, 10)), off)[0], told([], off)[0]], ['finished', 'paused', 'paused']);
  const once = { ...off, once: '2026-01-01T08:00:00Z' };
  assert.deepEqual([told(daily([10]), once)[0], told(daily([0], () => ({ status: 'failed', message: 'x' })), once)[0]], ['finished', 'failing']);
});

test('pages of a round and the text of a page are amounts too, and a record of before says what it can', () => {
  const page = { ...plan(), module: undefined, url: 'https://example.com/' } as Plan;
  const read = (characters: number[]) => daily(characters, n => ({ rows: undefined, characters: characters[n], version: n < 9 ? '0.41.0' : '0.42.0' }));
  const wall = healthOf(page, read([...many(9, 5200), 310, 305, 300]), NOW, reader('en'));
  assert.deepEqual([wall.state, wall.evidence.unit, wall.why, wall.whatChanged], ['thin', 'characters', 'Far less since Jan 10, 2026: about 310 characters, usually about 5,200 characters.', 'Waymark 0.41.0 to 0.42.0']);
  const items = { ...plan(), module: undefined, items: [{ name: 'a', url: 'https://a.example/' }, { name: 'b', url: 'https://b.example/' }], visits: 2 } as Plan;
  assert.equal(healthOf(items, daily(many(12, 0), n => ({ pages: n < 9 ? 40 : 2 })), NOW).state, 'thin');
  // A module that returned nothing where it used to return rows.
  assert.equal(healthOf(plan(), daily(many(12, 80), n => n < 9 ? {} : { rows: undefined }), NOW).state, 'thin');
});

test('the same history gives the same answer, in whatever order it comes and whenever somebody asks', () => {
  const runs = daily([...many(20, 200), 3, 4]), shuffled = [...runs].reverse(), before = JSON.stringify(runs);
  const [a, b, c] = [healthOf(plan(), runs, NOW), healthOf(plan(), shuffled, NOW), healthOf(plan(), runs, NOW + 40 * DAY)];
  assert.deepEqual(a, b);
  assert.deepEqual(a, c);
  assert.equal(JSON.stringify(runs), before);
});

test('the history of a schedule is read once, until it runs again or is changed', async () => {
  let reads = 0;
  const clock = { now: NOW }, book = new HealthBook(() => { reads++; return daily(many(9, 10)); }, () => clock.now), english = reader('en');
  const listed = (more: object = {}) => [{ ...plan(), id: 'a', revision: '1', last: { at: '2026-01-09T08:00:00.000Z', status: 'succeeded' }, ...more }];
  const look = async (plans = listed(), as = english) => (await book.all(plans, () => as)).get('a')?.state;
  assert.equal(await look(), 'steady');
  await look();
  assert.equal(reads, 1);
  await look(listed({ last: { at: '2026-01-10T08:00:00.000Z', status: 'running' } }));
  await look(listed({ last: { at: '2026-01-10T08:00:00.000Z', status: 'succeeded' } }));
  await look(listed({ last: { at: '2026-01-10T08:00:00.000Z', status: 'succeeded' }, revision: '2' }));
  assert.equal(reads, 4);
  await look(listed({ last: { at: '2026-01-10T08:00:00.000Z', status: 'succeeded' }, revision: '2' }), reader('de'));
  assert.equal(reads, 5, 'another language');
  assert.equal(await look([]), undefined);
});

test('the list says how each schedule does, in the language of the interface, and what somebody looked at stays seen until it was well again', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'waymark-health-')), store = new ScheduleStore(join(dir, 'schedules.sqlite')), clock = { now: START }, locale = { now: 'en' };
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const scheduler = new Scheduler(store, async () => { throw new Error('not run'); }, undefined, () => true, () => clock.now);
  const service = scheduleService(scheduler, { scripts: async () => [], profiles: () => [{ name: 'default' }], modules: { ...NO_MODULES, check: async () => undefined }, now: () => clock.now, language: () => locale.now, zone: () => 'UTC' });
  const { id } = await service.save(plan());
  const run = async (rows: number, more: object = {}) => {
    clock.now += DAY;
    const claim = store.claim(id, clock.now, true, 60_000)!, value = { rows: Array.from({ length: rows }, (_, n) => ({ name: `item ${n}`, readAt: new Date(clock.now).toISOString() })) };
    store.complete(id, claim.run, { ...await keepResult(value, id, claim.run, store.files), durationMs: 2000, status: 'succeeded', message: `${rows} rows`, ...more }, clock.now);
  };
  const look = async () => { const [{ health, seen, last }] = (await service.list()).items as unknown as Array<{ health: { state: string; why: string }; seen?: boolean; last: { said?: string } }>; return { state: health.state, why: health.why, seen, said: last?.said }; };
  assert.deepEqual(await look(), { state: 'new', why: 'It has not run yet.', seen: undefined, said: undefined });
  for (let n = 0; n < 12; n++) await run(200);
  assert.deepEqual(await look(), { state: 'steady', why: 'As usual, about 200 rows.', seen: undefined, said: undefined });
  await run(3); await run(4);
  assert.deepEqual(await look(), { state: 'thin', why: 'Far less since Jan 14, 08:00: about 4 rows, usually about 200 rows.', seen: false, said: undefined });
  locale.now = 'zh-CN';
  assert.equal((await look()).why, '1月14日 08:00 起明显变少：约 4 行，平时约 200 行。');
  locale.now = 'en';
  service.see(id);
  await run(2);
  assert.equal((await look()).seen, true, 'it is the same trouble');
  // It came back once after three runs, so it takes longer now until somebody hears of it.
  for (const rows of [...many(40, 200), 3, 3, 2, 2]) await run(rows);
  assert.equal((await look()).state, 'steady');
  for (const rows of [3, 3, 2]) await run(rows);
  assert.deepEqual([(await look()).state, (await look()).seen], ['thin', false], 'it was well, and falls anew');
  // The same rows again bring nothing new, although each says when it was read.
  const facts = store.facts(id);
  assert.deepEqual(facts.slice(0, 3).map(({ fresh }) => fresh), [undefined, false, false]);
  assert.deepEqual([facts[12].fresh, facts[12].rows, facts[12].run?.length], [true, 3, 36]);
  await run(0, { status: 'failed', code: 'SITE_PUSHBACK', message: 'Schedule stopped: login_wall.' });
  assert.deepEqual(await look(), { state: 'failing', why: 'Failed on Mar 5, 08:00: The site asked for a sign-in, so nothing was read.', seen: undefined, said: 'The site asked for a sign-in, so nothing was read.' });
});
