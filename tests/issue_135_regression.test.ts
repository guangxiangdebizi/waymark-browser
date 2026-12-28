import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ExitBook } from '../src/browser/network/exits.js';
import { retryAfter } from '../src/browser/network/egressNavigation.js';
import { pageTypeOf, siteOfUrl } from '../src/browser/network/place.js';
import { AdaptiveSessionCadence } from '../src/capabilities/providers/SessionCadence.js';
import type { CadencePlan } from '../src/core/readTypes.js';
import { WaymarkError } from '../src/errors.js';
import { DEFAULT_PACE, paceOf, type Pace } from '../src/schedules/pace.js';
import { SitePushback, type Plan, type Sample } from '../src/schedules/plan.js';
import { Scheduler } from '../src/schedules/scheduler.js';
import { scheduleService } from '../src/schedules/service.js';
import { ScheduleStore } from '../src/schedules/store.js';
import { VisitWatcher } from '../src/schedules/watch.js';
import { accessServer } from './fixtures/accessServer.js';
import { removeDir } from './fixtures/removeDir.js';

// Issue #135: one record of visits for each site, exit and type of page; limits and rests are read from it.

const SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const START = Date.parse('2026-12-20T00:00:00.000Z');
const iso = (at: number) => new Date(at).toISOString();
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
const plan = (url: string, more: Partial<Plan> = {}): Plan => ({ name: url, url, enabled: true, time: '00:00', timezone: 'UTC', days: [1, 2, 3, 4, 5, 6, 7],
  interval: { unit: 'hours', every: 6, anchor: iso(START) }, ...more });

interface Visit { url: string; profile: string; at: number; end: number }
/** The real store, scheduler and watcher on a clock the test moves. Two profiles leave through one exit, `away` through another. */
function kit(options: { file?: string; now?: number; tookMs?: number; pace?: Partial<Pace>; answer?: (url: string, at: number) => Error | undefined; enforce?: 'advise' | 'refuse' } = {}) {
  const { file = ':memory:', tookMs = 10 * SECOND, answer, pace } = options, clock = { now: options.now ?? START - 1 };
  const store = new ScheduleStore(file, visit => visit.profile === 'away' ? 'proxy-b' : 'proxy-a');
  const visits: Visit[] = [], open: Array<Visit & { finish: () => void }> = [];
  const scheduler = new Scheduler(store, job => new Promise<Sample>((resolve, reject) => {
    const visit = { url: job.url, profile: job.profile ?? 'default', at: clock.now, end: clock.now + tookMs, finish: () => {
      const said = answer?.(job.url, clock.now);
      if (said) reject(said); else resolve({ title: 'x', text: 'text', url: job.url });
    } };
    visits.push(visit); open.push(visit);
  }), undefined, () => true, () => clock.now, HOUR, { random: () => 0.5, ...pace });
  const settled = async () => { for (let i = 0; i < 4; i++) await new Promise(done => setImmediate(done)); };
  return {
    store, scheduler, visits, clock, watch: new VisitWatcher(store, scheduler.pacer, options.enforce, () => clock.now),
    async until(to: number, step = 5 * SECOND) {
      while (clock.now < to) {
        clock.now = Math.min(to, clock.now + step);
        const done = open.filter(visit => visit.end <= clock.now);
        for (const visit of done) { open.splice(open.indexOf(visit), 1); visit.finish(); }
        if (done.length) await settled();
        scheduler.tick();
      }
    }
  };
}
const overlaps = (visits: Visit[]) => visits.some((a, i) => visits.some((b, j) => i < j && a.at < b.end && b.at < a.end));
const most = (visits: Visit[], span: number) => Math.max(0, ...visits.map(({ at }) => visits.filter(other => other.at > at - span && other.at <= at).length));
const count = (visits: Visit[], of: string) => visits.filter(({ url }) => url.includes(of)).length;

test('#135: a site is the registrable domain, and a page type the first part of the path, without ids', () => {
  assert.deepEqual(['https://www.shop.example/a', 'http://m.shop.example:8080/', 'https://news.bbc.co.uk/x', 'http://127.0.0.1:81/x', 'http://[::1]:9/', 'http://localhost:3000/'].map(siteOfUrl),
    ['shop.example', 'shop.example', 'bbc.co.uk', '127.0.0.1:81', '[::1]:9', 'localhost:3000']);
  assert.deepEqual(['https://www.video.example/watch/77', 'https://space.video.example/3493119', 'https://video.example/@someone/videos', 'https://video.example/', 'https://video.example/Search?q=1', 'https://video.example/BV1xx411c7mD'].map(pageTypeOf),
    ['video.example/watch', 'space.video.example/*', 'video.example/*', 'video.example/', 'video.example/search', 'video.example/*']);
});

test('#135: one profile, two sites: while one rests the other is visited, and no two pages overlap', async () => {
  const run = kit({ pace: { gapMs: 5 * MINUTE } });
  for (const site of ['one', 'two']) for (const n of [1, 2, 3]) run.store.save(plan(`https://${site}.example/item/${n}`), START - 1);
  await run.until(START + HOUR);
  assert.equal(run.visits.length, 6);
  assert.equal(overlaps(run.visits), false);
  assert.deepEqual(run.visits.slice(0, 4).map(({ url }) => new URL(url).hostname), ['one.example', 'two.example', 'one.example', 'two.example']);
  assert.ok(run.visits[1].at - run.visits[0].end < MINUTE, 'the second site did not wait for the first one\'s gap');
  await run.scheduler.stop();
});

test('#135: two profiles behind one exit stay below the limits of a site together, also after a restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-135-')), file = join(dir, 'schedules.sqlite');
  t.after(() => removeDir(dir));
  const pace = { gapMs: 1000, perHour: 10, perDay: 25, sessionVisits: [1000, 1000] as [number, number] };
  let run = kit({ file, pace });
  for (let n = 0; n < 60; n++) run.store.save(plan(`https://one.example/item/${n}`, { profile: n % 2 ? 'b' : 'a' }), START - 1);
  for (let n = 0; n < 3; n++) run.store.save(plan(`https://one.example/other/${n}`, { profile: 'away' }), START - 1);
  await run.until(START + 30 * MINUTE);
  const shared = (visits: Visit[]) => visits.filter(({ profile }) => profile !== 'away');
  const first = shared(run.visits);
  assert.equal(first.length, 10, 'the hour is used up');
  assert.equal(run.visits.length - first.length, 3, 'another exit has its own');
  await run.scheduler.stop();
  run = kit({ file, pace, now: START + 30 * MINUTE });
  await run.until(START + 59 * MINUTE);
  assert.equal(shared(run.visits).length, 0, 'a restart gives nothing back');
  await run.until(START + 5 * HOUR);
  const all = [...first, ...shared(run.visits)];
  assert.equal(new Set(all.map(({ profile }) => profile)).size, 2);
  assert.deepEqual([most(all, HOUR), all.length], [10, 25], 'ten an hour, and no more than the day has');
  const skipped = run.store.list().map(item => run.store.history(item.id)[0]).filter(report => report.status === 'skipped');
  assert.ok(skipped.length > 0);
  assert.equal(skipped[0].code, 'SITE_PACED');
  assert.ok(skipped[0].retryAfterMs > 6 * HOUR);
  assert.match(skipped[0].message, /^skipped: site_paced\. one\.example has had its visits for a day; visits resume after 2026-12-21T/);
  await run.scheduler.stop();
});

test('#135: the default limits take nothing from a group registered with one visit a minute around the clock', () => {
  assert.deepEqual([DEFAULT_PACE.perHour, DEFAULT_PACE.perDay], [120, 24 * 60]);
  const { store } = kit(), at = START;
  for (let n = 0; n < 1440; n++) store.visits.add(store.placeOf({ url: 'https://one.example/item/1' }), 'default', at + n * MINUTE, at + n * MINUTE + 10 * SECOND, 200);
  const place = store.placeOf({ url: 'https://one.example/item/2' });
  assert.ok(store.visits.turn(place, at + DAY, { planned: true }).at <= at + DAY, 'the next slot is free on time');
  assert.equal(paceOf({ pagesPerHourBudget: 30, tempo: 1, awayEveryPages: [60, 90], awayMs: [1, 2], challengePenalty: 0.35, minSpeedFactor: 0.2 }).perHour, 30, 'one setting for agents and schedules');
  store.close();
});

test('#135: a long session has a break, which a registered comparison does not take', () => {
  const { store } = kit({ pace: { sessionVisits: [5, 5], breakMs: [10 * MINUTE, 10 * MINUTE] } }), place = store.placeOf({ url: 'https://one.example/item/1' });
  let now = START;
  const visit = () => { store.visits.add(place, 'default', now, now + 5 * SECOND, 200); now += MINUTE; };
  for (let n = 0; n < 4; n++) visit();
  assert.equal(store.visits.turn(place, now).why, undefined);
  visit();
  assert.deepEqual([store.visits.turn(place, now).why, store.visits.turn(place, now, { planned: true }).why], ['break', undefined]);
  now += 10 * MINUTE;
  assert.equal(store.visits.turn(place, now).why, undefined);
  visit();
  assert.equal(store.visits.turn(place, now).why, undefined, 'the next session starts at one');
  store.close();
});

test('#135: a challenge pauses the site for every profile behind the exit; other sites and exits go on', async () => {
  const run = kit({ answer: url => url.includes('one.example/item/0') ? new SitePushback('challenge') : undefined });
  const ids = [['a', 'one'], ['b', 'one'], ['a', 'two'], ['away', 'one']].map(([profile, site], n) => run.store.save(plan(`https://${site}.example/item/${n}`, { profile }), START - 1));
  await run.until(START + 30 * MINUTE);
  assert.deepEqual(ids.map(id => run.store.history(id)[0].status), ['failed', 'skipped', 'succeeded', 'succeeded']);
  const skipped = run.store.history(ids[1])[0];
  assert.deepEqual([skipped.code, skipped.retryAfterMs > 2 * HOUR && skipped.retryAfterMs <= 3 * HOUR], ['SITE_PACED', true]);
  assert.match(skipped.message, /^skipped: site_cooldown\. https:\/\/one\.example answered "challenge"/);
  await run.scheduler.stop();
});

test('#135: a refusal is about its type of page; a second type, a captcha or a 429 is about the site', () => {
  const { store } = kit(), { visits } = store, at = (path: string) => store.placeOf({ url: `https://space.one.example${path}` });
  const creator = at('/123'), search = at('/search'), other = at('/about');
  visits.refused(creator, { reason: 'HTTP 403', profile: 'a' }, START);
  assert.deepEqual([visits.restOf(at('/456'), START)?.type, visits.restOf(search, START)], ['space.one.example/*', undefined]);
  // More than an hour later a second type stands for itself.
  visits.refused(search, { reason: 'login_wall', profile: 'a' }, START + HOUR + 1);
  assert.equal(visits.restOf(other, START + HOUR + 1), undefined);
  visits.refused(other, { reason: 'HTTP 403', profile: 'a' }, START + HOUR + 2);
  assert.equal(visits.restOf(at('/new'), START + HOUR + 2)?.whole, true, 'two within an hour');
  store.close();
  for (const reason of ['challenge', 'HTTP 429']) {
    const next = kit().store, page = next.placeOf({ url: 'https://one.example/watch/1' });
    next.visits.refused(page, { reason, profile: 'a' }, START);
    assert.equal(next.visits.restOf(next.placeOf({ url: 'https://m.one.example/search' }), START)?.whole, true, reason);
    next.close();
  }
});

test('#135: each refusal that follows a rest doubles the next, up to 48 hours; a page that works ends it', () => {
  const { store } = kit(), { visits } = store, place = store.placeOf({ url: 'https://one.example/watch/1' });
  let now = START;
  const refuse = () => (visits.refused(place, { reason: 'HTTP 403', profile: 'a' }, now).until - now) / HOUR;
  assert.equal(refuse(), 3);
  now += HOUR;
  assert.equal(refuse(), 3, 'a refusal during the rest belongs to it');
  const rests = [];
  for (let n = 0; n < 6; n++) { now = visits.restOf(place, now)!.until; rests.push(refuse()); }
  assert.deepEqual(rests, [6, 12, 24, 48, 48, 48]);
  visits.accepted(place, 'b', now + 1);
  assert.ok(visits.restOf(place, now + 1), 'another profile that is let in says nothing about this one');
  visits.accepted(place, 'a', now + 1);
  assert.equal(visits.restOf(place, now + 1), undefined);
  now += 2;
  assert.equal(refuse(), 3, 'it starts again at the beginning');
  store.close();
});

test('#135: Retry-After is honoured when it is longer, and outlasts a page that works', () => {
  assert.deepEqual([retryAfter('7200'), retryAfter(new Date(START + 90_000).toUTCString(), START), retryAfter('soon'), retryAfter('-5'), retryAfter(undefined)], [7_200_000, 90_000, undefined, undefined, undefined]);
  const { store, watch } = kit(), { visits } = store, url = 'https://one.example/watch/1', place = store.placeOf({ url });
  const seen = (httpStatus: number, retryAfterMs?: number) => watch.visited({ profile: 'a', url, exit: 'proxy-a', at: START, ended: START, httpStatus, retryAfterMs });
  seen(503);
  assert.equal(visits.restOf(place, START), undefined, 'an outage is not a refusal');
  seen(503, 5 * HOUR);
  assert.equal(visits.restOf(place, START)!.until, START + 5 * HOUR);
  seen(429, 20 * HOUR);
  visits.accepted(place, 'a', START + 1);
  assert.equal(visits.restOf(place, START + 1)!.until, START + 20 * HOUR);
  seen(429, 7200 * SECOND);
  assert.ok(visits.restOf(place, START + 1)!.until >= START + 2 * HOUR);
  store.close();
});

test('#135: two sites that refuse an exit within an hour slow all of it', () => {
  const { store } = kit(), { visits } = store, free = store.placeOf({ url: 'https://free.example/' });
  const limit = () => visits.state(free, START).visits.hourLimit;
  visits.refused(store.placeOf({ url: 'https://one.example/a' }), { reason: 'challenge', profile: 'a' }, START);
  assert.equal(limit(), 120);
  visits.refused(store.placeOf({ url: 'https://two.example/a' }), { reason: 'challenge', profile: 'a' }, START);
  assert.equal(limit(), 78, 'what challengePenalty leaves of it');
  assert.equal(visits.state(store.placeOf({ url: 'https://free.example/', profile: 'away' }), START).visits.hourLimit, 120);
  assert.equal(visits.state(free, START + 3 * HOUR).visits.hourLimit, 120, 'as long as the first rest');
  store.close();
});

const echo = (ip: string) => ({ domestic: null, international: { ip } });
test('#135: two proxy ports with one address behind them are one exit, before and after a restart', t => {
  const config = { profiles: { a: { proxy: 'http://127.0.0.1:7001' }, b: { proxy: 'http://127.0.0.1:7002' }, c: { proxy: 'http://127.0.0.1:7003' } } };
  const dir = mkdtempSync(join(tmpdir(), 'wm-135-')), file = join(dir, 's.sqlite');
  t.after(() => removeDir(dir));
  const open = () => {
    const book = new ExitBook(config), store = new ScheduleStore(file, visit => book.keyOf(visit.profile ?? 'default', visit.url));
    store.visits.exits = book;
    book.bind(store.visits.exitMemory(), memory => store.visits.keepExits(memory));
    const key = (profile: string) => store.visits.keyOf(store.placeOf({ url: 'https://one.example/a', profile }));
    return { book, store, key };
  };
  const { book, store, key } = open();
  assert.notEqual(key('a'), key('b'));
  // A visit from before the address was known counts for the exit all the same.
  store.visits.add(store.placeOf({ url: 'https://one.example/a', profile: 'a' }), 'a', START, START, 200);
  book.note('a', echo('198.51.100.7')); book.note('b', echo('198.51.100.7')); book.note('c', echo('198.51.100.8'));
  assert.equal(key('a'), key('b'));
  assert.notEqual(key('a'), key('c'));
  assert.equal(store.visits.state(store.placeOf({ url: 'https://one.example/z', profile: 'b' }), START + 1).visits.hour, 1);
  store.close();
  const again = open();
  assert.equal(again.key('a'), again.key('b'));
  const kept = JSON.stringify(again.store.visits.exitMemory());
  assert.ok(!kept.includes('198.51.100'), 'the address itself is not stored');
  // Another address on the same /64 is the same line; the port moved elsewhere is not.
  again.book.note('a', echo('2001:db8:1:2:aaaa::1')); again.book.note('b', echo('2001:db8:1:2:bbbb::9'));
  assert.equal(again.key('a'), again.key('b'));
  again.book.note('b', echo('203.0.113.5'));
  assert.notEqual(again.key('a'), again.key('b'));
  again.store.close();
});

test('#135: pauses of the release before are kept', t => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-135-')), file = join(dir, 's.sqlite');
  t.after(() => removeDir(dir));
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE pauses (site TEXT PRIMARY KEY, until INTEGER NOT NULL, reason TEXT NOT NULL); INSERT INTO pauses VALUES('https://www.one.example via proxy-a', ${START + HOUR}, 'challenge')`);
  db.close();
  const { store } = kit({ file });
  assert.deepEqual(store.visits.restOf(store.placeOf({ url: 'https://one.example/x' }), START), { until: START + HOUR, reason: 'challenge', whole: true, type: '*' });
  store.close();
});

test('#135: an agent is told when to come back and where to go meanwhile; a schedule and an agent share the visits', async () => {
  const { store, watch, clock } = kit(), plan: CadencePlan = { profile: 'a', phase: 'dwell', dwellMs: 1000, nextDelayMs: 30_000, effectivePagesPerHour: 120, speedFactor: 1, pagesRead: 1 };
  clock.now = START;
  const see = (url: string, httpStatus = 200, profile = 'a') => watch.visited({ profile, url, exit: 'proxy-a', at: clock.now, ended: clock.now, httpStatus });
  see('https://two.example/a'); see('https://three.example/a', 200, 'b'); see('https://one.example/a');
  const paced = () => watch.paced('a', 'https://one.example/a', 'proxy-a', plan);
  assert.equal(paced(), plan, 'nothing is added while the site has room');
  watch.found('a', 'https://one.example/a', 'proxy-a', 'challenge');
  const held = paced();
  assert.deepEqual([held.nextDelayMs, held.resting], [3 * HOUR, 'one.example: challenge']);
  assert.deepEqual(held.otherSites?.map(({ site }) => site), ['two.example'], 'sites of another profile are not told');
  watch.allow('a', 'https://one.example/a', 'proxy-a');
  const strict = new VisitWatcher(store, new Scheduler(store, async () => { throw new Error('not run'); }).pacer, 'refuse', () => clock.now);
  assert.throws(() => strict.allow('a', 'https://one.example/a', 'proxy-a'), (error: WaymarkError) => error.code === 'SITE_PACED' && error.data.retryAfterMs === 3 * HOUR && /was not opened/.test(error.message));
  strict.allow('a', 'https://two.example/a', 'proxy-a');
  // The page that is let in ends the rest; a refusal read as text does not.
  see('https://one.example/a', 403);
  watch.found('a', 'https://one.example/a', 'proxy-a', 'content');
  assert.ok(paced().resting);
  see('https://one.example/a', 200);
  watch.found('a', 'https://one.example/a', 'proxy-a', 'content');
  assert.equal(paced().resting, undefined);
  // A page of this computer is nobody's exit.
  watch.visited({ profile: 'a', url: 'http://127.0.0.1:5000/', exit: 'loopback', at: START, ended: START, httpStatus: 429 });
  assert.equal(store.visits.restOf(store.visits.place('http://127.0.0.1:5000/', 'loopback'), START), undefined);
  store.close();
});

test('#135: pace answers which of these sites a profile may visit next, the one waiting longest first', async () => {
  const run = kit(), service = scheduleService(run.scheduler, { scripts: async () => [], profiles: () => [{ name: 'default' }, { name: 'a' }], modules: { list: async () => [], check: async () => undefined }, now: () => run.clock.now });
  const visit = (site: string, at: number) => run.store.visits.add(run.store.placeOf({ url: `https://${site}/`, profile: 'a' }), 'a', at, at + SECOND, 200);
  run.clock.now = START + HOUR;
  visit('old.example', START); visit('newer.example', START + 10 * MINUTE); visit('now.example', START + HOUR - 5 * SECOND);
  const recent = service.pace({ profile: 'a' });
  assert.deepEqual(recent.sites.map(({ site, why }) => [site, why]), [['old.example', undefined], ['newer.example', undefined], ['now.example', 'gap']]);
  assert.deepEqual(recent.sites[0].visits, { hour: 0, hourLimit: 120, day: 1, dayLimit: 1440 });
  assert.ok(recent.sites[2].retryAfterMs > 40 * SECOND);
  assert.deepEqual(service.pace({ sites: 'now.example,https://never.example/x' }).sites.map(({ site }) => site), ['never.example', 'now.example']);
  assert.throws(() => service.pace({ sites: ['not a site'] }));
  assert.throws(() => service.pace({ profile: 'nobody' }), /Unknown profile/);
  await run.scheduler.stop();
});

test('#135: a site has a clock of its own for each exit; a provider that ignores the site works as before', () => {
  const cadence = new AdaptiveSessionCadence({}, () => 0.5), at = (profile: string, site: string, exit = 'x') => ({ profile, site, exit });
  const speed = (place: { profile: string; site?: string; exit?: string }) => cadence.planCadence({ ...place, textLength: 100, outcome: 'content' }).speedFactor;
  for (let i = 0; i < 3; i++) cadence.recordOutcome({ ...at('a', 'one.example'), outcome: 'challenge' });
  assert.ok(speed(at('a', 'one.example')) < 0.5);
  assert.equal(speed(at('b', 'one.example')), speed(at('a', 'one.example')), 'the exit is what the site sees');
  assert.deepEqual([speed(at('a', 'two.example')), speed(at('a', 'one.example', 'y')), speed({ profile: 'a' })], [1, 1, 1]);
  assert.throws(() => new AdaptiveSessionCadence({ enforce: 'maybe' as 'advise' }), /browser\.cadence\.enforce/);
});

test('#135: over HTTP, pace is asked for a profile, and a mistake is named', async () => {
  const s = await accessServer({ access: 'token' });
  try {
    const token = s.master();
    const listed = await s.send('/api/pacing?sites=one.example,two.example&profile=work', { token });
    assert.deepEqual([listed.status, listed.body.profile, listed.body.sites.map((item: { site: string }) => item.site)], [200, 'work', ['one.example', 'two.example']]);
    assert.equal((await s.send('/api/pacing?profile=nobody', { token })).status, 409);
    assert.equal((await s.send('/api/pacing?sites=not%20a%20site', { token })).status, 400);
  } finally { await s.close(); }
});

/** A page of a real browser whose site sends Retry-After. */
test('#135: a real browser passes Retry-After on to the record of visits', async (t: TestContext) => {
  const { chromium } = await import('playwright-core');
  const executablePath = process.env.WAYMARK_CHROME;
  if (!executablePath) return t.skip('WAYMARK_CHROME names no browser');
  const { EgressNavigation } = await import('../src/browser/network/egressNavigation.js');
  const server = createServer((req, res) => { res.writeHead(req.url === '/busy' ? 429 : 200, { 'retry-after': '7200', 'content-type': 'text/html' }).end('<p>hello'); });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as { port: number };
  const browser = await chromium.launch({ executablePath, args: ['--no-sandbox', '--host-resolver-rules=MAP * 127.0.0.1'] });
  t.after(async () => { await browser.close(); server.closeAllConnections(); server.close(); });
  const nav = new EgressNavigation({ config: { profiles: {}, proxy: { default: 'direct' } } as never, poolNode: () => undefined }, { lastRequestedUrl: new Map(), lastNavStatus: new Map(), lastNavFailure: new Map() });
  const { store, scheduler } = kit();
  nav.ledger.visits = new VisitWatcher(store, scheduler.pacer);
  const page = await browser.newPage(), go = (url: string) => nav.run(page, 1, url, 'default', () => page.goto(url));
  await go(`http://one.example:${port}/fine`);
  const place = store.visits.place(`http://one.example:${port}/x`, 'direct');
  assert.equal(store.visits.restOf(place, Date.now()), undefined);
  await go(`http://one.example:${port}/busy`);
  const rest = store.visits.restOf(place, Date.now())!;
  assert.deepEqual([rest.whole, rest.reason, store.visits.state(place, Date.now()).visits.hour], [true, 'HTTP 429', 2]);
  // Longer than the first rest of three hours is not needed here: what the site asked for is kept apart.
  store.visits.accepted(store.visits.place(`http://one.example:${port}/busy`, 'direct'), 'default', Date.now());
  const left = store.visits.restOf(place, Date.now())!.until - Date.now();
  assert.ok(left > 7190_000 && left <= 7200_000, `${left} ms`);
  await scheduler.stop();
});
