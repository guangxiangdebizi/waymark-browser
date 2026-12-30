import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import express from 'express';
import { ConversationStore } from '../src/assistant/store.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { keepWithinDays } from '../src/audit/retention.js';
import { OnceADay } from '../src/core/onceADay.js';
import { attachUpdateCopies, type UpdateCopies } from '../src/http/updateCopies.js';
import { planSchema, type Plan } from '../src/schedules/plan.js';
import { ScheduleStore } from '../src/schedules/store.js';
import type { AppConfig } from '../src/types.js';
import { accessServer } from './fixtures/accessServer.js';
import { removeDir } from './fixtures/removeDir.js';

// Issue #482: what grows without end can be seen and tidied up, goes by itself only when a person says so, and never takes
// along what something still goes by.

const DAY = 86_400_000, NOW = Date.parse('2026-12-30T08:00:00Z');
const folder = (t: TestContext, close = () => undefined as void) => { const dir = mkdtempSync(join(tmpdir(), 'wm-482-')); t.after(() => { close(); removeDir(dir); }); return dir; };
/** Without waiting for the disk after each of some hundred runs. */
const quick = (file: string): ScheduleStore => { const store = new ScheduleStore(file); (store as unknown as { db: { exec(sql: string): void } }).db.exec('PRAGMA synchronous=OFF; PRAGMA journal_mode=MEMORY'); return store; };
const plan = (name: string) => planSchema.parse({ enabled: true, time: '00:00', timezone: 'UTC', days: [1, 2, 3, 4, 5, 6, 7], name, module: name } satisfies Partial<Plan>);
/** A run that began `ago` days before now and ended so. */
function run(store: ScheduleStore, id: string, ago: number, result: object = {}): string {
  const claim = store.claim(id, NOW - ago * DAY, true, 1000)!;
  store.complete(id, claim.run, { status: 'failed', message: 'no', ...result } as never, NOW - ago * DAY + 10);
  return claim.run;
}
const ids = (store: ScheduleStore, id: string) => (store.history(id, 1000) as Array<{ run: string }>).map(item => item.run);

test('once a day: not again before, later after a change of the setting, and a clock that jumped ahead does not stop it for long', async () => {
  let now = NOW, days = 14, times = 0;
  const daily = new OnceADay(() => ({ days }), async () => { times++; }, () => now);
  const after = async (hours: number) => { now += hours * 3_600_000; await daily.look(); return times; };
  assert.deepEqual([await after(1), await after(22), await after(1), await after(1), await after(23)], [0, 0, 1, 1, 2]);
  days = 1;
  assert.deepEqual([await after(24), await after(23), await after(1)], [2, 2, 3], 'a slip can be taken back for a day');
  assert.equal(await after(400 * 24), 4);
  now -= 400 * DAY;
  assert.equal(await after(0), 5);
});

test('pictures past their days go while Waymark runs on, and steps only when a person has set days for them', async t => {
  const root = folder(t), audit = new AuditLog(root), config = { audit: { directory: root, captureScreenshots: true } } as AppConfig;
  mkdirSync(join(root, 'screens'), { recursive: true });
  audit.record({ action: 'browser.click', status: 'success' });
  await audit.flush();
  for (const [name, age] of [['old', 15], ['young', 13]] as const) { const file = join(root, 'screens', `${name}.jpg`); writeFileSync(file, 'x'); utimesSync(file, Date.now() / 1000 - age * 86_400, Date.now() / 1000 - age * 86_400); }
  await keepWithinDays(audit, config);
  assert.deepEqual(readdirSync(join(root, 'screens')), ['young.jpg']);
  assert.equal(audit.list(10, event => event.action === 'browser.click').length, 1);
});

test('old runs go with their files; what a schedule still goes by stays', async t => {
  const root = folder(t, () => store.close()), store = quick(join(root, 'schedules-a.sqlite')), busy = store.save(plan('hourly'), NOW - 400 * DAY), rare = store.save(plan('rare'), NOW - 400 * DAY);
  const good = run(store, busy, 300, { status: 'succeeded' }), before = run(store, busy, 301, { status: 'succeeded' });
  const places = run(store, busy, 299, { places: [{ site: 'a.test', exit: 'e', type: 't', profile: 'default' }] });
  const runs = Array.from({ length: 160 }, (_, n) => run(store, busy, 298 - n, { result: 'x'.repeat(500) }));
  mkdirSync(join(root, 'schedules-a-files', busy, runs[0], 'files'), { recursive: true });
  const withFiles = store.claim(busy, NOW - 298.5 * DAY, true, 1000)!;
  writeFileSync(join(store.files.folder(busy, withFiles.run), 'a.txt'), 'x'.repeat(1000));
  store.complete(busy, withFiles.run, { status: 'failed', message: 'no' } as never, NOW - 298.5 * DAY + 10);
  for (let n = 0; n < 40; n++) run(store, rare, 390 - n);
  const all = ids(store, busy);

  const plan1 = await store.clearRuns(NOW - 200 * DAY, { preview: true });
  assert.deepEqual([ids(store, busy).length, ids(store, rare).length], [all.length, 40], 'a preview removes nothing');
  assert.deepEqual(await store.clearRuns(NOW - 200 * DAY), plan1);
  const left = new Set(ids(store, busy));
  assert.ok(left.has(good) && left.has(places), 'the last that succeeded and the last that says where it went');
  assert.ok(!left.has(before) && !left.has(withFiles.run) && !existsSync(join(root, 'schedules-a-files', busy, withFiles.run)));
  assert.equal(left.size, 2 + runs.filter((_, n) => 298 - n <= 200).length);
  assert.equal(ids(store, rare).length, 40, 'a schedule with few runs keeps all, however old: the pause after failures counts them');
  assert.ok(plan1.bytes > 1000 + 98 * 500, String(plan1.bytes));
  assert.deepEqual(await store.clearRuns(NOW - 200 * DAY), { runs: 0, bytes: 0 });
  // The newest 50 stay, whatever the number of days is.
  await store.clearRuns(NOW);
  assert.equal(ids(store, busy).length, 52);
  // One at work stays, and an end of Waymark in the middle stops it.
  assert.deepEqual(await store.clearRuns(NOW, { goesOn: () => false }), { runs: 0, bytes: 0 });
});

test('the space of removed runs goes back to the disk at the next start, and the order of the runs stays', async t => {
  const root = folder(t, () => store.close()), file = join(root, 'schedules-b.sqlite');
  let store = quick(file);
  const id = store.save(plan('large'), NOW - 400 * DAY);
  for (let n = 0; n < 160; n++) run(store, id, 300 - n, { result: 'x'.repeat(200_000) });
  await store.clearRuns(NOW - 100 * DAY);
  const left = ids(store, id);
  store.close();
  const full = statSync(file).size;
  store = new ScheduleStore(file);
  assert.ok(full > 30_000_000 && statSync(file).size < full / 2, `${full} -> ${statSync(file).size}`);
  assert.deepEqual([left.length, ids(store, id)], [50, left]);
});

test('conversations go after the days a person set; one that waits for the person does not', async t => {
  const root = folder(t);
  let days = 0, now = NOW - 100 * DAY;
  const store = new ConversationStore(join(root, 'assistant'), { scrub: text => text, keepDays: () => days, now: () => now });
  const make = async (title: string, state: 'idle' | 'waiting') => { const one = await store.create({ title, connection: 'c', model: 'm' }); one.state = state; store.changed(one, true); await store.save(one); return one.id; };
  const old = await make('old', 'idle'), waits = await make('waits', 'waiting');
  now = NOW;
  const young = await make('young', 'idle'), left = async () => (await store.find()).conversations.map(({ id }) => id).sort();
  await store.tidy();
  assert.equal((await left()).length, 3, 'kept until somebody says otherwise');
  const preview = await store.clear(NOW - 30 * DAY, true);
  assert.deepEqual([preview.count, preview.bytes > 50, (await left()).length], [1, true, 3]);
  days = 30;
  await store.tidy();
  assert.deepEqual(await left(), [waits, young].sort());
  assert.equal(existsSync(join(root, 'assistant', old)), false);
  await store.close();
});

test('cleaning up says first what goes; runs and conversations only when they are named', async t => {
  const s = await accessServer({ access: 'token' });
  t.after(() => s.close());
  const token = s.master(), clean = async (body: object) => (await s.send('/api/storage/cleanup', { token, body })).body;
  const kinds = (answer: { parts: Array<{ kind: string }> }) => answer.parts.map(({ kind }) => kind);
  const plain = await clean({ olderThanDays: 30, dryRun: true });
  assert.deepEqual([plain.dryRun, kinds(plain), plain.freedBytes], [true, ['steps', 'screenshots', 'recordings', 'tasks'], 0]);
  assert.deepEqual(kinds(await clean({ olderThanDays: 30, dryRun: true, kinds: ['runs', 'conversations'] })), ['runs', 'conversations']);
  assert.equal((await s.send('/api/storage/cleanup', { token, body: { olderThanDays: 30, kinds: ['sign-ins'] } })).status, 400);
  assert.equal((await clean({ olderThanDays: 30, kinds: ['tasks'] })).ok, true);

  const settings = async () => (await s.send('/api/settings', { token })).body, before = await settings();
  assert.deepEqual([before.audit, before.assistant, before.schedules.runDays], [{ retentionDays: 0, screenshotRetentionDays: 14 }, { keepDays: 0 }, 0], 'as it was: only pictures have days');
  assert.deepEqual([before.defaults.audit, before.defaults.assistant], [before.audit, before.assistant]);
  const saved = await s.send('/api/settings', { token, body: { audit: { retentionDays: 90 }, assistant: { keepDays: 180 }, schedules: { runDays: 365 } } });
  assert.deepEqual([saved.status, saved.body.audit, saved.body.assistant, saved.body.schedules.runDays], [200, { retentionDays: 90, screenshotRetentionDays: 14 }, { keepDays: 180 }, 365]);
  assert.equal(s.config.audit.directory.endsWith('audit'), true, 'the other settings of the ledger stay');
  assert.equal((await s.send('/api/settings', { token, body: { audit: { retentionDays: -1 } } })).status, 400);
  assert.equal((await s.send('/api/settings', { token, body: { audit: { directory: 'x' } } })).status, 400, 'and only these can be set here');
});

test('old versions and backups: shown, and then only what was shown goes', { skip: process.platform !== 'win32' }, async t => {
  const home = folder(t), asked: string[][] = [], noted: unknown[] = [], app = express().use(express.json());
  const found: UpdateCopies = { removed: [{ folder: 'releases/0.1.0-a', bytes: 5 }], kept: [], failed: [], freedBytes: 5, keep: { releases: 2, backups: 3 }, always: null, last: null };
  attachUpdateCopies(app, { record: (event: { detail?: unknown }) => { noted.push(event.detail); } } as never, async (...words) => { asked.push(words); if (words.includes('--only=releases/busy')) throw new Error('An update of Waymark is under way.'); return found; }, home);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>(done => server.once('listening', done));
  const send = async (body?: object) => { const answer = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/storage/copies`, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}); return { status: answer.status, body: await answer.json() as any }; };
  assert.deepEqual((await send()).body, { none: true, counting: false }, 'an installed copy has none of this');
  mkdirSync(join(home, 'releases'));
  assert.equal((await send()).body.counting, true, 'nobody waits for the count');
  while ((await send()).body.counting) await new Promise(done => setTimeout(done, 5));
  assert.deepEqual([(await send()).body.freedBytes, asked], [5, [[]]]);
  for (const wrong of [{}, { folders: [] }, { folders: ['--always'] }, { folders: ['a\nb'] }, { always: 'yes' }]) assert.equal((await send(wrong)).status, 400, JSON.stringify(wrong));
  assert.equal((await send({ folders: ['releases/0.1.0-a'] })).body.removed.length, 1);
  assert.deepEqual([asked[1], noted], [['--yes', '--only=releases/0.1.0-a'], [{ removed: 1, freedBytes: 5, failed: 0 }]]);
  await send({ always: true });
  assert.ok(asked.some(words => words.join() === '--no-list,--always'), 'turning it on waits for no list');
  assert.deepEqual(await send({ folders: ['releases/busy'] }), { status: 409, body: { error: 'An update of Waymark is under way.' } });
});
