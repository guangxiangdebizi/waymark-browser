import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { listingOf } from '../src/browser/perception/listing.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';
import { dueNow } from '../src/app/due.js';
import { ageOf, choose, delayOf, learn, NEW, published, rateOf, type Known } from '../src/schedules/adaptive.js';
import { createBrowserRunner } from '../src/schedules/browser.js';
import { planSchema, SitePushback, type Capture, type Plan } from '../src/schedules/plan.js';
import { replay } from '../src/schedules/replay.js';
import type { Visit } from '../src/schedules/rounds.js';
import { Scheduler } from '../src/schedules/scheduler.js';
import { NO_MODULES, scheduleService } from '../src/schedules/service.js';
import { ScheduleStore } from '../src/schedules/store.js';
import { removeDir } from './fixtures/removeDir.js';

// Issue #136: a schedule goes back to the pages of a list that promise the most new entries, with the visits it has.

const HOUR = 3600_000, DAY = 24 * HOUR, START = Date.parse('2026-12-01T00:00:00.000Z');
const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));
const exact = (...times: number[]) => times.map(at => ({ at, until: at }));
/** Every way on the same made-up entries, the mean of several draws. */
function compare(more: Record<string, unknown>, seeds = 8) {
  const mean: Record<string, { delay: number; day: number; hopeless: number; visits: number; longest: number }> = {};
  for (let seed = 1; seed <= seeds; seed++) for (const one of replay({ synthetic: { items: 60, rates: [0.05, 1], seed }, ...more }, ['inTurn', 'rateAge2'])) {
    const sum = mean[one.way] ??= { delay: 0, day: 0, hopeless: 0, visits: 0, longest: 0 };
    sum.delay += one.meanDelayHours / seeds; sum.day += one.seenWithin24h / seeds; sum.hopeless += one.hopeless; sum.visits += one.visits; sum.longest = Math.max(sum.longest, one.longestAgeDays);
  }
  return mean;
}

test('#136: with rates of 0.05 to 1 entry a day it finds entries sooner than visiting in turn, at the same visits', () => {
  for (const visitsPerDay of [15, 30, 60]) {
    const { inTurn, rateAge2 } = compare({ visitsPerDay });
    assert.equal(rateAge2.visits, inTurn.visits);
    assert.ok(rateAge2.delay < inTurn.delay * 0.92, `${visitsPerDay} a day: ${rateAge2.delay.toFixed(1)} h against ${inTurn.delay.toFixed(1)} h`);
    assert.ok(rateAge2.longest <= 14.01, `no item waits longer than 14 days: ${rateAge2.longest}`);
  }
  const fixture = JSON.parse(readFileSync('examples/adaptive-replay.json', 'utf8'));
  assert.deepEqual(replay(fixture), replay(fixture), 'the same fixture gives the same answer');
});

test('#136: where entries show six days late, visits are not spent before one can be seen', () => {
  const { inTurn, rateAge2 } = compare({ visitsPerDay: 30, delayDays: 6, totals: true });
  // Where the page counts its entries, a page that has shown them all can have nothing new for six days.
  assert.ok(inTurn.hopeless / inTurn.visits > 0.2, `in turn: ${inTurn.hopeless} of ${inTurn.visits}`);
  assert.ok(rateAge2.hopeless / rateAge2.visits < 0.01, `${rateAge2.hopeless} of ${rateAge2.visits}`);
  assert.ok(rateAge2.delay < inTurn.delay * 0.75);
  const uncounted = compare({ visitsPerDay: 30, delayDays: 6 }, 4);
  assert.ok(uncounted.rateAge2.delay < uncounted.inTurn.delay, 'without a count it is no worse off than without the delay');
});

test('#136: the longest wait is kept when there are only just enough visits for it', () => {
  // 60 items, 14 days, 4.3 visits a day: 60.2 visits in the time every item may wait.
  const [one] = replay({ synthetic: { items: 60, rates: [0.05, 1] }, visitsPerDay: 4.3, warmupDays: 20, days: 40 }, ['rateAge2']);
  assert.ok(one.longestAgeDays <= 14.01, `${one.longestAgeDays} days`);
});

test('#136: recorded entries can be replayed, and a fixture that says nothing is refused', () => {
  const [one] = replay({ items: [{ posts: ['2026-01-16T00:00:00Z', 17.5] }, { posts: [20] }], visitsPerDay: 4 }, ['rateAge2']);
  assert.deepEqual([one.entries, one.unseen], [3, 0]);
  assert.throws(() => replay({}), /Give either items or synthetic/);
});

test('#136: a rate comes from the entries a page listed, from changes where it gives no times, and leans on the group at first', () => {
  const daily = learn(NEW, START, { posts: exact(...Array.from({ length: 11 }, (_, day) => START - (day + 0.5) * DAY)) }, undefined, 0.2).known;
  assert.ok(Math.abs(rateOf(daily, 0.2, 0) - (0.2 * 5 + 10) / 15.5) < 0.001);
  let silent: Known = learn(NEW, START, { posts: [], print: 'a' }, undefined, 0.2).known;
  for (let day = 1; day <= 10; day++) silent = learn(silent, START + day * DAY, { posts: [], print: day % 2 ? 'b' : 'a' }, undefined, 0.2).known;
  assert.deepEqual([silent.changes, silent.days, rateOf(silent, 0.2, 0)], [10, 10, 11 / 15]);
  assert.equal(rateOf(NEW, 0.2, 0), 0.2);
});

test('#136: the delay of a site is only believed as far as the visits prove it', () => {
  // One quiet account whose last entry is 20 days old proves nothing.
  const quiet = learn(NEW, START, { posts: exact(START - 20 * DAY, START - 60 * DAY) }, undefined, 0.2).delay!;
  assert.equal(delayOf(quiet), 0);
  assert.equal(delayOf({ youngest: 6.4 * DAY, evidence: 0.5 }), 0);
  const known = delayOf({ youngest: 6.4 * DAY, evidence: 46 });
  assert.ok(known > 6.2 * DAY && known < 6.4 * DAY);
  // A date without a time leaves the day open, so today's date is no sign of a delay.
  const [today] = published(['2026-12-01', 'tomorrow', '2027-01-01'], START + 20 * HOUR);
  assert.deepEqual(today, { at: START, until: START + 20 * HOUR });
});

test('#136: a page that counts its entries says when none is hidden, and since when one is', () => {
  const delay = { youngest: 6 * DAY, evidence: 1e6 }, old = START - 40 * DAY;
  const see = (known: Known, at: number, total: number, ...posts: number[]) => learn(known, at, { posts: exact(...posts), total }, delay, 0.2).known;
  let known = see(NEW, START, 5, old);
  assert.ok(ageOf(known, START + HOUR, 6 * DAY) > 0, 'what came before the first visit may still show up');
  known = see(known, START + 8 * DAY, 5, old);
  assert.equal(ageOf(known, START + 13 * DAY, 6 * DAY), -1 * DAY, 'nothing hidden: nothing can show for six days');
  known = see(known, START + 9 * DAY, 6, old);
  assert.equal(ageOf(known, START + 14 * DAY, 6 * DAY), 0, 'one came between the two visits: it can show six days after the first of them');
  known = see(known, START + 15 * DAY, 6, START + 8.5 * DAY, old);
  assert.equal(ageOf(known, START + 16 * DAY, 6 * DAY), -5 * DAY);
});

test('#136: weights count, and the choice says what it rests on', () => {
  const item = (name: string, days: number, weight?: number) => ({ item: { name, url: name, weight }, site: 's', known: { ...NEW, visited: START - days * DAY } });
  const rules = { maxAge: 90 * DAY, visitsBy: () => 1000, delay: () => 0 };
  assert.equal(choose([item('a', 2), item('b', 3)], [item('a', 2), item('b', 3)], START, rules)!.candidate.item.name, 'b');
  const pair = [item('a', 2, 4), item('b', 3)], { candidate, by, age, rate, score } = choose(pair, pair, START, rules)!;
  assert.deepEqual([candidate.item.name, by, age, score], ['a', 'score', 2 * DAY, 4 * rate * 4]);
  assert.equal(choose(pair, [pair[1]], START, rules)!.candidate.item.name, 'b', 'only among those whose site is free');
});

test('#136: dates and the number of entries are read from what pages state for machines', () => {
  const profile = JSON.stringify({ '@context': 'https://schema.org', '@type': 'ProfilePage', mainEntity: { '@type': 'Person', agentInteractionStatistic: { '@type': 'InteractionCounter', interactionType: 'https://schema.org/WriteAction', userInteractionCount: 42 },
    interactionStatistic: { interactionType: 'https://schema.org/FollowAction', userInteractionCount: 7 } }, hasPart: [{ '@type': 'Article', datePublished: '2026-11-30T08:00:00Z' }, { uploadDate: '2026-11-29' }] });
  const { published: dates, total } = listingOf([profile, '{broken'], ['2026-11-30T09:00:00+01:00', 'PT5M', '']);
  assert.deepEqual([dates.sort(), total], [['2026-11-29', '2026-11-30T08:00:00Z', '2026-11-30T09:00:00+01:00'], 42]);
  assert.equal(listingOf([profile, profile.replace('42', '43')], []).total, undefined, 'two authors on one page');
});

const base = { enabled: true, time: '00:00', timezone: 'UTC', days: [1, 2, 3, 4, 5, 6, 7], interval: { unit: 'hours', every: 6, anchor: '2026-12-01T00:00:00Z' } };
const url = (site: string, name: string) => `https://${site}.example/@${name}`;
const list = (more: Record<string, unknown> = {}): Plan => planSchema.parse({ ...base, name: 'list', visits: 2, maxAgeDays: 7, items: ['a', 'b', 'c'].map(name => ({ name, url: url('one', name) })), ...more });

function setup(t: TestContext, capture: Capture, gapMs = 0) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-136-')), clock = { now: START };
  const store = new ScheduleStore(join(dir, 's.sqlite'), () => 'exit');
  const scheduler = new Scheduler(store, capture, undefined, () => true, () => clock.now, 60_000, { gapMs, jitter: 0 });
  t.after(async () => { await scheduler.stop(); removeDir(dir); });
  const at = async (time: number) => { clock.now = time; scheduler.tick(); while (scheduler.running()) await sleep(2); };
  const rows = (id: string) => (store.history(id, 1)[0].result as { rows: Visit[] } | undefined)?.rows ?? [];
  const service = scheduleService(scheduler, { scripts: async () => [], profiles: () => [{ name: 'default' }], modules: NO_MODULES, now: () => clock.now });
  return { store, scheduler, clock, at, rows, service, last: (id: string) => store.history(id, 1)[0] };
}

test('#136: a list is visited in rounds; every visit keeps why it was made, and what it taught survives a restart', async t => {
  const entries: Record<string, number[]> = { a: [START - DAY], b: Array.from({ length: 20 }, (_, n) => START - n * DAY / 2), c: [START - 30 * DAY] };
  const { store, at, rows, last } = setup(t, async plan => {
    assert.equal(plan.listing, true);
    return { title: 't', text: `page of ${plan.url}`, url: plan.url, listing: { published: entries[plan.url.at(-1)!].map(time => new Date(time).toISOString()) } };
  });
  const id = store.save(list(), START - 1);
  await at(START);
  assert.deepEqual(rows(id).map(({ item, by, new: found, score }) => [item, by, found, score]), [['a', 'first', null, null], ['b', 'first', null, null]]);
  await at(START + 6 * HOUR);
  assert.deepEqual(rows(id).map(({ item, by }) => [item, by]), [['c', 'first'], ['b', 'score']], 'the unknown one first, then the one that publishes twice a day');
  const [, busy] = rows(id);
  assert.ok(busy.perDay > 1.2 && busy.perDay < 2.2, `${busy.perDay} a day`);
  assert.equal(busy.ageHours, 6);
  assert.equal(busy.score, Number((busy.perDay * (6 / 24) ** 2).toFixed(3)));
  entries.b.push(START + 8 * HOUR);
  await at(START + 12 * HOUR);
  assert.equal(rows(id).find(({ item }) => item === 'b')!.new, 1);
  assert.match(last(id).message, /^2 pages, 1 with something new\.$/);
  assert.deepEqual([last(id).mode, last(id).pages], ['items', 2]);
  assert.equal(new Set([...store.items.known(id).keys()]).size, 3);
  store.remove(id);
  assert.equal(store.items.known(id).size, 0, 'what was learnt goes with the schedule');
});

test('#136: no item waits longer than maxAgeDays in real rounds, and no round takes more than its visits or the site\'s hour', async t => {
  let pages = 0;
  const { store, at, rows } = setup(t, async plan => { pages++; return { title: 't', text: 'x', url: plan.url, listing: { published: plan.url.endsWith('/@a') ? [new Date(START - DAY).toISOString()] : [] } }; });
  const names = Array.from({ length: 20 }, (_, n) => `n${n}`), seen = new Map<string, number>();
  const id = store.save(list({ maxAgeDays: 3, items: names.map(name => ({ name, url: url('one', name), weight: name === 'n0' ? 100 : 1 })) }), START - 1);
  let longest = 0;
  for (let round = 0; round < 60; round++) {
    const now = START + round * 6 * HOUR;
    await at(now);
    assert.ok(rows(id).length <= 2);
    for (const { item } of rows(id)) { if (seen.has(item)) longest = Math.max(longest, now - seen.get(item)!); seen.set(item, now); }
  }
  assert.equal(seen.size, 20);
  assert.ok(longest <= 3 * DAY, `${longest / DAY} days`);
  store.pace = { ...store.pace, perHour: 1 };
  const before = pages;
  await at(START + 60 * 6 * HOUR);
  assert.equal(pages - before, 1, 'the site gives one visit an hour, so the round makes one and stops');
});

test('#136: while one site rests or waits for its gap the round uses another, and a page that fails does not end it', async t => {
  const order: string[] = [];
  const { store, scheduler, clock, rows, at, last } = setup(t, async plan => {
    order.push(new URL(plan.url).hostname.split('.')[0]);
    if (plan.url.includes('one.')) throw new SitePushback('challenge');
    if (plan.url.endsWith('/@y')) throw new Error('broken');
    return { title: 't', text: 'x', url: plan.url };
  }, 1000);
  const id = store.save(list({ visits: 4, items: [['one', 'a'], ['one', 'b'], ['two', 'x'], ['two', 'y'], ['three', 'z']].map(([site, name]) => ({ name, url: url(site, name) })) }), START - 1);
  const ticking = setInterval(() => { clock.now += 100; }, 1);
  t.after(() => clearInterval(ticking));
  await at(START);
  assert.deepEqual(order, ['one', 'two', 'three', 'two'], 'the site that refused is left alone, and the gap of the second is spent on the third');
  assert.deepEqual(rows(id).map(({ outcome }) => outcome), ['challenge', 'content', 'content', 'failed']);
  assert.match(last(id).message, /4 pages, 0 with something new, 2 without content/);
  assert.ok(store.visits.restOf(store.placeOf({ url: url('one', 'b') }), clock.now));
  assert.equal(scheduler.running(), 0);
});

test('#136: a round in which every page fails is a failed run', async t => {
  const { store, at, last } = setup(t, async () => { throw new Error('no network'); });
  const id = store.save(list(), START - 1);
  await at(START);
  assert.deepEqual([last(id).status, last(id).message], ['failed', 'no network']);
});

test('stopping a round keeps completed visits without teaching it that the interrupted page failed', async t => {
  for (const prior of ['none', 'content', 'failed']) await t.test(prior, { timeout: 5000 }, async t => {
    const reading = Promise.withResolvers<string>(), by = { by: 'person', via: 'console' } as const;
    const { store, scheduler, at, rows, last } = setup(t, async ({ url }) => {
      if (prior === 'none' || url.endsWith('/@b')) {
        reading.resolve(url);
        return new Promise<never>(() => {});
      }
      if (prior === 'failed') throw new Error('no network');
      return { title: 't', text: 'x', url };
    });
    const id = store.save(list(), START - 1), round = at(START);
    const interrupted = await reading.promise;
    assert.equal(scheduler.stopRun(id, by), true);
    await round;
    const run = last(id);
    assert.deepEqual([run.status, run.code, run.stoppedBy, run.more], ['interrupted', 'STOPPED', by, true]);
    if (prior === 'none') assert.equal(run.message, 'Stopped by hand.');
    assert.deepEqual(rows(id).map(row => row.outcome), prior === 'none' ? [] : [prior]);
    assert.equal(store.items.known(id).has(interrupted), false);
  });
});

test('#136: a round is left out without a browser when nothing new can be there', async t => {
  const { store, at, last, clock } = setup(t, async plan => ({ title: 't', text: 'x', url: plan.url, listing: { published: [new Date(START - 7 * DAY).toISOString()], total: 1 } }));
  const id = store.save(list({ visits: 3, maxAgeDays: 30 }), START - 1);
  store.items.keepDelay('one.example', { youngest: 6 * DAY, evidence: 1e6 });
  await at(START);
  for (let round = 1; round < 4 * 8 + 1; round++) await at(START + round * 6 * HOUR);
  assert.deepEqual([last(id).status, last(id).code], ['skipped', 'NOTHING_NEW']);
  clock.now += 6 * HOUR;
  assert.equal(dueNow(store, id, clock.now).code, 'NOTHING_NEW');
});

test('#136: a list that its visits cannot get through is refused when it is saved, with the numbers that would do', async t => {
  const { service } = setup(t, async plan => ({ title: 't', text: 'x', url: plan.url }));
  const items = Array.from({ length: 100 }, (_, n) => ({ name: `n${n}`, url: url('one', `n${n}`) }));
  await assert.rejects(service.save(list({ items, visits: 1, maxAgeDays: 7 })), /100 items need as many visits within maxAgeDays \(7\); this schedule makes 28: 28 rounds of 1\. Raise visits to 4, shorten the interval, or raise maxAgeDays\./);
  const { id } = await service.save(list({ items, visits: 4, maxAgeDays: 7 }));
  assert.equal((await service.list()).items[0].id, id);
  for (const [more, said] of [[{ cohort: 'g' }, /belongs to a url/], [{ url: 'https://a.example/' }, /names one thing/], [{ visits: undefined }, /how many of the items/], [{ items: [items[0], items[0]] }, /one address twice/]] as const) assert.throws(() => list(more), said);
});

test('#136: a real page\'s times and count are read in the round\'s own tab', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-136-b-'));
  const server = createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end(req.url === '/favicon.ico' ? '' : `<title>Channel</title><main><h1>Channel</h1>${'<p>A list of entries with enough words to be taken for content.</p>'.repeat(12)}
    <article><time datetime="2026-11-30T10:00:00Z">Nov 30</time></article></main><script type="application/ld+json">{"@type":"ProfilePage","mainEntity":{"@type":"Person","agentInteractionStatistic":{"interactionType":"https://schema.org/WriteAction","userInteractionCount":3}}}</script>`); });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const config = loadConfig('server', { quiet: true });
  Object.assign(config.browser, { headless: true, userDataDir: join(dir, 'profile'), restoreWorkspace: false, settleMs: 20, showAgentPointer: false });
  config.browser.ambientMouse.enabled = false;
  Object.assign(config.audit, { directory: join(dir, 'audit'), captureScreenshots: false });
  config.network = { ...config.network, checkEgress: false } as typeof config.network;
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), createLocalCapabilities(config));
  t.after(async () => { await runtime.close(); server.close(); server.closeAllConnections(); removeDir(dir); });
  const page = `http://127.0.0.1:${(server.address() as { port: number }).port}/@a`, capture = createBrowserRunner(runtime);
  const plan = { ...list(), items: undefined, id: 'x', url: page };
  assert.deepEqual((await capture({ ...plan, listing: true }, new AbortController().signal)).listing, { published: ['2026-11-30T10:00:00Z'], total: 3 });
  assert.equal('listing' in await capture(plan, new AbortController().signal), false, 'other schedules read what they read before');
});
