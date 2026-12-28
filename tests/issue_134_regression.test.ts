import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createCapabilities } from '../src/capabilities/local.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../src/config.js';
import { createBrowserRunner } from '../src/schedules/browser.js';
import type { Analyze } from '../src/schedules/analysis.js';
import * as planning from '../src/schedules/plan.js';
import type { Job, Plan, Sample } from '../src/schedules/plan.js';
import { Scheduler } from '../src/schedules/scheduler.js';
import { ScheduleStore } from '../src/schedules/store.js';
import { poolSchema, trackSchema, type Pool } from '../src/schedules/tracking.js';
import { removeDir } from './fixtures/removeDir.js';

const SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE, GAP = 45 * SECOND;
const START = Date.parse('2026-12-16T00:00:00.000Z');
const pool = (size: number, every = 6, more: Partial<Pool> = {}): Pool => poolSchema.parse({
  cohort: 'group', metric: 'views', take: 1, timezone: 'UTC', interval: { unit: 'hours', every, anchor: new Date(START).toISOString() },
  members: Array.from({ length: size }, (_, i) => ({ name: `Member ${i + 1}`, url: `https://one.example/item/${i + 1}` })), ...more
});
const single = (url: string, more: Partial<Plan> = {}): Plan => ({ name: 'Single', url, enabled: true, time: '00:00', timezone: 'UTC', days: [1, 2, 3, 4, 5, 6, 7],
  interval: { unit: 'hours', every: 6, anchor: new Date(START).toISOString() }, ...more });
const itemOf = (job: { url: string }) => Number(job.url.split('/').pop());

interface Visit { job: Job; at: number; end: number }
interface Setup { tookMs?: number; answer?: (job: Job, at: number) => Partial<Sample> | Error; analyze?: Analyze; stepMs?: number; random?: number }

/** The real store and scheduler on a clock the test moves; a visit lasts `tookMs` of that time. */
function kit(store: ScheduleStore, { tookMs = 10 * SECOND, answer, analyze, stepMs = 5 * SECOND, random = 0.5 }: Setup = {}) {
  const visits: Visit[] = [], open: Array<Visit & { finish: () => void }> = [];
  const clock = { now: START - 1 };
  let parallel = 0;
  const scheduler = new Scheduler(store, job => new Promise<Sample>((resolve, reject) => {
    const visit = { job, at: clock.now, end: clock.now + tookMs, finish: () => {
      const said = answer?.(job, clock.now) ?? {};
      if (said instanceof Error) reject(said); else resolve({ title: 'Fixture', text: 'Example text', url: job.url, metadata: { type: 'VideoObject', views: 1 }, ...said });
    } };
    visits.push(visit);
    open.push(visit);
    parallel = Math.max(parallel, open.length);
  }), analyze, () => true, () => clock.now, 60 * MINUTE, { random: () => random });
  const settled = async () => { for (let i = 0; i < 4; i++) await new Promise(done => setImmediate(done)); };
  return {
    scheduler, visits, clock, parallel: () => parallel,
    /** Lets time pass until `to`: visits end when their time is up, and the scheduler polls every step. */
    async until(to: number) {
      while (clock.now < to) {
        clock.now = Math.min(to, clock.now + stepMs);
        const done = open.filter(visit => visit.end <= clock.now);
        for (const visit of done) { open.splice(open.indexOf(visit), 1); visit.finish(); }
        if (done.length) await settled();
        scheduler.tick();
        if (open.some(visit => visit.at === clock.now)) await settled();
      }
    }
  };
}

function assertSpaced(visits: Visit[]) {
  for (const [i, visit] of visits.entries()) if (i) assert.ok(visit.at - visits[i - 1].end >= GAP, `visit ${i + 1} came ${visit.at - visits[i - 1].end} ms after the one before`);
}
const pushback = (reason: string): Error => { const { SitePushback } = planning as { SitePushback?: new (reason: string) => Error }; return SitePushback ? new SitePushback(reason) : new Error(reason); };
const lastRuns = (store: ScheduleStore) => new Map(store.list().map(item => [itemOf(item), store.history(item.id)[0]]));

test('#134: 40 members of one site are visited one at a time, with the gap between them, and none is lost', async () => {
  for (const random of [0, 0.999]) {
    const store = new ScheduleStore(':memory:');
    store.registerPool(pool(40), START - 1, false);
    const run = kit(store, { random });
    await run.until(START + 2 * HOUR);
    assert.equal(run.parallel(), 1);
    assert.deepEqual(run.visits.map(visit => itemOf(visit.job)), Array.from({ length: 40 }, (_, i) => i + 1));
    assertSpaced(run.visits);
    assert.ok([...lastRuns(store).values()].every(run => run.status === 'succeeded'));
    await run.scheduler.stop();
  }
});

test('#134: schedules that were given one time by hand are spaced too; another site or another exit does not wait for them', async () => {
  const exits: Record<string, string> = { work: 'proxy-a', home: 'proxy-a', away: 'proxy-b' };
  const store = new ScheduleStore(':memory:', plan => exits[plan.profile ?? ''] ?? 'direct');
  for (let i = 1; i <= 6; i++) store.save(single(`https://one.example/item/${i}`, { profile: i % 2 ? 'work' : 'home' }), START - 1);
  store.save(single('https://one.example/item/7', { profile: 'away' }), START - 1);
  store.save(single('https://two.example/item/8'), START - 1);
  const run = kit(store);
  await run.until(START + HOUR);
  const own = run.visits.filter(visit => itemOf(visit.job) <= 6);
  assert.equal(own.length, 6);
  assertSpaced(own);
  for (const item of [7, 8]) assert.ok(run.visits.find(visit => itemOf(visit.job) === item)!.at - START < MINUTE, `item ${item} waited`);
  assert.equal(run.parallel(), 2);
  await run.scheduler.stop();
});

test('#134: after a challenge on member 3 the rest of the round is skipped, other sites go on, and the next round runs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-134-')), file = join(dir, 'schedules.sqlite');
  let store = new ScheduleStore(file);
  // 100 members: the site rests for three hours, which is longer than the round.
  store.registerPool(pool(100), START - 1, false);
  const other = store.save(single('https://two.example/item/500', { interval: { unit: 'hours', every: 1, anchor: new Date(START + 20 * MINUTE).toISOString() } }), START - 1);
  const answer = (job: Job, at: number) => itemOf(job) === 3 && at < START + HOUR ? pushback('challenge') : {};
  let run = kit(store, { answer });
  await run.until(START + 30 * MINUTE);
  assert.deepEqual(run.visits.map(visit => itemOf(visit.job)), [1, 2, 3, 500]);
  await run.scheduler.stop();
  // A restart keeps the pause.
  store = new ScheduleStore(file);
  run = kit(store, { answer });
  run.clock.now = START + 30 * MINUTE;
  await run.until(START + 6 * HOUR - 1);
  assert.deepEqual([...new Set(run.visits.map(visit => itemOf(visit.job)))], [500]);
  assert.equal(store.history(other).filter(report => report.status === 'succeeded').length, 6);
  const reports = lastRuns(store);
  assert.deepEqual([1, 2, 3].map(item => reports.get(item).status), ['succeeded', 'succeeded', 'failed']);
  assert.match(reports.get(3).message, /^Schedule stopped: challenge\. Other schedules for https:\/\/one\.example rest until 2026-12-16T03:/);
  for (let item = 4; item <= 100; item++) {
    assert.equal(reports.get(item).status, 'skipped', `member ${item}`);
    assert.match(reports.get(item).message, /^skipped: site_cooldown\. https:\/\/one\.example answered "challenge"/);
    assert.equal(reports.get(item).dueAt, new Date(START + (item - 1) * MINUTE).toISOString());
  }
  run.visits.length = 0;
  await run.until(START + 8 * HOUR);
  assert.deepEqual(run.visits.map(visit => itemOf(visit.job)).filter(item => item !== 500), Array.from({ length: 100 }, (_, i) => i + 1));
  await run.scheduler.stop();
  removeDir(dir);
});

test('#134: a pool that does not fit its period is refused with the largest size that does', () => {
  const store = new ScheduleStore(':memory:');
  assert.throws(() => store.registerPool(pool(61, 1), START - 1, true), /61 members; at most 60 fit/);
  assert.equal((store.registerPool(pool(60, 1), START - 1, true) as { spreadMinutes: number }).spreadMinutes, 59);
  assert.equal((store.registerPool(pool(250), START - 1, true) as { spreadMinutes: number }).spreadMinutes, 249);
  // What already visits the site counts: 20 members each hour, and one plan each half of the group's period.
  store.registerPool(pool(20, 1, { cohort: 'first' }), START - 1, false);
  const second = pool(41, 1, { cohort: 'second' });
  assert.throws(() => store.registerPool(second, START - 1, true), /41 members; at most 40 fit.*other schedules/);
  store.registerPool({ ...second, members: second.members.slice(0, 40) }, START - 1, false);
  assert.equal(new Set(store.list().map(item => item.nextAt)).size, 60, 'no two share a minute');
  // Another exit has its own hour.
  assert.equal(store.registerPool(pool(60, 1, { cohort: 'third', profile: 'work' }), START - 1, true).preview, true);
  store.close();
});

test('#134: plans with one shared time make a group only as large as their samples stay on time', () => {
  const store = new ScheduleStore(':memory:');
  const rule = trackSchema.parse({ cohort: 'manual', metric: 'views', take: 1 }), hourly = { unit: 'hours' as const, every: 1, anchor: new Date(START).toISOString() };
  for (let i = 1; i <= 7; i++) store.save(single(`https://one.example/item/${i}`, { cohort: 'manual', interval: hourly }), START - 1);
  assert.equal(store.tracking.create(rule, START - 1).members.length, 7);
  store.save(single('https://one.example/item/8', { cohort: 'manual', interval: hourly }), START - 1);
  assert.throws(() => store.tracking.create(rule, START - 1), /8 plans; at most 7 fit/);
  // Times far apart are not one group, as before.
  for (const [i, minute] of [0, 30].entries()) store.save(single(`https://one.example/item/${i}`, { cohort: 'apart', interval: { ...hourly, anchor: new Date(START + minute * MINUTE).toISOString() } }), START - 1);
  assert.throws(() => store.tracking.create({ ...rule, cohort: 'apart' }, START - 1), /one shared period/);
  store.close();
});

test('#134: a staggered group is compared by each member\'s own times, and can be registered again within a round', async () => {
  const store = new ScheduleStore(':memory:');
  const { track } = store.registerPool(pool(5, 1), START - 1, false) as { track: { id: string; grace: number; members: Array<{ id: string; offset?: number }> } };
  assert.deepEqual(track.members.map(member => member.offset).sort((a, b) => a! - b!), [0, 1, 2, 3, 4].map(n => n * MINUTE));
  // Views per hour 10, 20, 30, 40, 50 in the first round; member 5 falls behind in the second.
  const grown = [[0, 10, 20], [0, 20, 40], [0, 30, 60], [0, 40, 80], [0, 50, 55]];
  const run = kit(store, { tookMs: 5 * SECOND, answer: (job, at) => ({ metadata: { type: 'VideoObject', views: 1000 + grown[itemOf(job) - 1][Math.floor((at - START) / HOUR)] } }) });
  await run.until(START + HOUR + 2 * MINUTE + 30 * SECOND);
  const again = store.tracking.create(trackSchema.parse({ cohort: 'group', metric: 'views', take: 1 }), run.clock.now);
  assert.deepEqual([again.start, Math.max(...again.members.map(member => member.offset!))], [START + 2 * HOUR, 4 * MINUTE]);
  // The last member is due 4 minutes after the first, and has the same grace.
  const signal = START + HOUR + 4 * MINUTE + track.grace;
  await run.until(signal - 1);
  assert.equal(store.tracking.result(track.id, 1, signal - 1).phase, 'collecting');
  const selected = store.tracking.result(track.id, 1, signal);
  assert.deepEqual([selected.phase, selected.decisionAt], ['selected', new Date(signal).toISOString()]);
  await run.until(signal + HOUR);
  const done = store.tracking.result(track.id, 1, signal + HOUR);
  assert.equal(done.phase, 'evaluated');
  assert.deepEqual([Math.round(done.picks!.rows[0].perHour), Math.round(done.picks!.medianPerHour!), Math.round(done.controls!.medianPerHour!)], [50, 5, 25]);
  await run.scheduler.stop();
});

test('#134: a manual run waits its turn while the site is being visited, and an analysis holds only its worker', async () => {
  const store = new ScheduleStore(':memory:');
  const ids = [1, 2, 3].map(i => store.save(single(`https://one.example/item/${i}`, i === 1 ? { instruction: 'Compare' } : {}), START - 1));
  let analysed: () => void = () => undefined;
  const run = kit(store, { analyze: () => new Promise(done => { analysed = () => done('Done'); }) });
  await run.until(START + 5 * SECOND);
  assert.throws(() => run.scheduler.run(ids[1]), /visiting this site/);
  await run.until(START + 2 * MINUTE);
  assert.equal(store.history(ids[0])[0].status, 'running');
  assert.deepEqual(run.visits.map(visit => itemOf(visit.job)), [1, 2], 'the second went after the gap, during the analysis');
  // The first run ends while the third visits: that must not let anyone else in.
  await run.until(run.visits[1].end + 55 * SECOND);
  assert.deepEqual([run.visits.length, run.visits[2]?.end > run.clock.now], [3, true]);
  analysed();
  await new Promise(done => setTimeout(done, 20));
  assert.equal(store.history(ids[0])[0].status, 'succeeded');
  assert.throws(() => run.scheduler.run(ids[0]), /visiting this site/);
  await run.until(START + HOUR);
  assertSpaced(run.visits);
  await run.scheduler.stop();
});

test('#134: the browser runner says why it stopped, and tells a refusal by the site from any other failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-134-run-'));
  const config = { ...loadConfig('server', { quiet: true }) };
  Object.assign(config.browser, { headless: true, userDataDir: join(dir, 'profile'), restoreWorkspace: false, settleMs: 20, showAgentPointer: false });
  config.browser.ambientMouse.enabled = false;
  config.audit.directory = join(dir, 'audit');
  config.audit.captureScreenshots = false;
  Object.assign(config.challenge, { ocrPrewarm: 'off', maxOcrAttempts: 0 });
  config.network = { ...config.network, checkEgress: false } as typeof config.network;
  const capabilities = await createCapabilities(config);
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities);
  new ChallengeBroker(runtime, config, capabilities);
  const article = `<main>${'<p>A long enough paragraph of ordinary text for this page to be read as content.</p>'.repeat(12)}</main>`;
  const pages: Record<string, [number, string]> = {
    '/ok': [200, article], '/403': [403, article], '/429': [429, article], '/429-empty': [429, ''], '/404': [404, article],
    '/login': [200, '<form><label>Name <input name="u"></label><label>Password <input type="password" name="p"></label><button>Sign in</button></form>'],
    '/captcha': [200, '<h1>Verify you are human</h1><div class="g-recaptcha" data-sitekey="x"><iframe title="reCAPTCHA" src="/frame" width="304" height="78"></iframe></div>']
  };
  const asked: string[] = [];
  const server = createServer((req, res) => {
    asked.push(req.url!);
    const [status, body] = pages[req.url!] ?? [204, ''];
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' }).end(body && `<!doctype html><title>Page</title>${body}`);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const collect = createBrowserRunner(runtime);
  const stopped = async (path: string, script?: string) => await collect({ id: 'x', name: 'x', url: base + path, script }, new AbortController().signal)
    .then(() => ['content', ''], (error: Error) => [error.constructor.name, error.message]);
  try {
    assert.deepEqual(await stopped('/ok'), ['content', '']);
    assert.deepEqual(await stopped('/403'), ['SitePushback', 'Schedule stopped: HTTP 403.']);
    assert.deepEqual(await stopped('/429'), ['SitePushback', 'Schedule stopped: HTTP 429.']);
    assert.deepEqual(await stopped('/429-empty'), ['SitePushback', 'Schedule stopped: HTTP 429.']);
    assert.deepEqual(await stopped('/login'), ['SitePushback', 'Schedule stopped: login_wall.']);
    assert.deepEqual(await stopped('/captcha'), ['SitePushback', 'Schedule stopped: challenge.']);
    assert.deepEqual(await stopped('/404'), ['PageFailed', 'The site answered 404 and did not give the page.']);
    // A refusal ends the run before the script opens anything else there.
    await runtime.manageScripts({ action: 'save', name: 'more', steps: [{ kind: 'navigate', url: `${base}/ok` }] });
    asked.length = 0;
    assert.deepEqual(await stopped('/403', 'more'), ['SitePushback', 'Schedule stopped: HTTP 403.']);
    assert.deepEqual(asked.filter(path => path !== '/favicon.ico'), ['/403']);
  } finally {
    await runtime.close();
    server.closeAllConnections();
    server.close();
    try { removeDir(dir); } catch { /* files may still be held */ }
  }
});
