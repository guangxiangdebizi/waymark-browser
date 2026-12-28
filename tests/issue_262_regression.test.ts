import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { AuditLog } from '../src/audit/AuditLog.js';
import { restoreBackup } from '../src/browser/backup/restorer.js';
import { DownloadStore } from '../src/browser/Downloads.js';
import { inventory, removeTree } from '../src/core/files.js';
import { LastCount } from '../src/core/lastCount.js';
import { statePlaces, takeInventory } from '../src/core/state/inventory.js';
import { startState, storedState } from '../src/core/state/upgrade.js';
import { inThread } from '../src/core/thread.js';
import { WaymarkError } from '../src/errors.js';
import { newRecord, RecipeJournal } from '../src/ecosystem/recipes/journal.js';
import { attachBackupApi } from '../src/http/backupApi.js';
import { planSchema } from '../src/schedules/plan.js';
import { Scheduler } from '../src/schedules/scheduler.js';
import { ScheduleStore } from '../src/schedules/store.js';
import { identifyTaskClient, TaskStore } from '../src/tasks/TaskStore.js';
import type { AppConfig } from '../src/types.js';
import { WALKS_ALLOWED, walksIn, walksOfSource } from './fixtures/mainThread.js';
import { removeDir } from './fixtures/removeDir.js';
import type { hold, refuse } from './fixtures/slowWork.js';

// Issue #262: one thread answers every request, so nothing that goes through a whole folder or ledger may run on it.

const SLOW = new URL('./fixtures/slowWork.js', import.meta.url).href, DAY = 86_400_000;
const temp = (t: TestContext): string => { const dir = mkdtempSync(join(tmpdir(), 'wm-262-')); t.after(() => removeDir(dir)); return dir; };

/** How often others get their turn while `work` is under way. Work on this thread leaves them none. */
async function turnsDuring<T>(work: () => T | Promise<T>): Promise<{ value: T; turns: number }> {
  let turns = 0, over = false;
  const next = () => { if (!over) { turns++; setImmediate(next); } };
  await new Promise<void>(done => setImmediate(done));
  setImmediate(next);
  try { return { value: await work(), turns }; } finally { over = true; }
}
const others = async <T>(what: string, work: () => T | Promise<T>): Promise<T> => {
  const { value, turns } = await turnsDuring(work);
  assert.ok(turns > 3, `${what}: others had ${turns} turns meanwhile`);
  return value;
};

test('#262 work in a thread of its own: others get their turn, and answers and errors come as they are', async () => {
  assert.equal((await turnsDuring(() => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); return 1; })).turns, 0, 'what the measure says of work on this thread');
  assert.equal(await others('a thread', () => inThread<typeof hold>(SLOW, 'hold', 150)), 'held 150');
  await assert.rejects(inThread<typeof refuse>(SLOW, 'refuse'), (error: unknown) => error instanceof WaymarkError && error.code === 'USAGE' && error.data.reason === 'test');
  await assert.rejects(inThread<(path: string) => string[]>('node:fs', 'readdirSync', join(tmpdir(), 'wm-262-not-there')), { code: 'ENOENT' });
});

test('#262 a count is given at once with its time; there is one at a time, and asking again ends', async () => {
  let counted = 0, finish: Array<(value: number) => void> = [];
  const count = new LastCount(() => { counted++; return new Promise<number>(done => finish.push(done)); });
  assert.deepEqual([count.ask(), count.ask()], [{ counting: true }, { counting: true }], 'nothing is known yet, and nobody waits');
  assert.equal(counted, 1);
  finish[0](7);
  await new Promise<void>(done => setImmediate(done));
  const known = count.ask();
  assert.deepEqual([known.found, known.counting, counted], [7, false, 1], 'numbers this young are not counted again');
  assert.ok(Math.abs(Date.parse(known.countedAt!) - Date.now()) < 5000);
  const later = count.ask(Date.now() + 60_000);
  assert.deepEqual([later.found, later.counting, later.countedAt], [7, true, known.countedAt], 'the old ones, from when they are, while a newer count is at work');
  // Whoever changed something gets numbers from after that, not those of a count that began before.
  const now = count.now();
  finish[1](8);
  await new Promise<void>(done => setImmediate(done));
  finish[2](9);
  assert.equal(await now, 9);

  finish = [];
  const failing = new LastCount<number>(async () => { throw new Error('disk gone'); }, { found: 3, at: 0 });
  failing.ask();
  await new Promise<void>(done => setImmediate(done));
  const said = failing.ask();
  assert.deepEqual([said.found, said.problem, said.counting], [3, 'disk gone', false], 'the last numbers stay, the reason is said, and it is not tried again at once');
  await assert.rejects(failing.now(), /disk gone/);
  const never = new LastCount<number>(() => { throw new Error('no folder'); });
  assert.equal(never.ask().found, undefined);
  await new Promise<void>(done => setImmediate(done));
  assert.deepEqual(never.ask(), { counting: false, problem: 'no folder' });
});

function filled(t: TestContext) {
  const root = temp(t), data = join(root, 'data'), tasks = join(root, 'tasks'), user = join(root, 'profile');
  for (const folder of [data, tasks, user, join(root, 'audit')]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(data, 'settings.json'), JSON.stringify({ profiles: { shop: {} } }));
  const config = { settingsFile: join(data, 'settings.json'), taskDirectory: tasks, audit: { directory: join(root, 'audit') }, browser: { userDataDir: user }, downloads: { directory: join(root, 'downloads') }, profiles: { shop: {} } } as unknown as AppConfig;
  const task = (id: number) => writeFileSync(join(tasks, `${id.toString(16).padStart(8, '0')}.json`), '{}');
  for (let id = 0; id < 40; id++) task(id);
  return { root, config, task };
}

test('#262 what is stored: the numbers of the start at once, and the newer ones when they are counted', async t => {
  const { config, task } = filled(t);
  startState(config);
  const tasksIn = (stored: ReturnType<typeof storedState>) => stored.now?.items.find(({ id }) => id === 'tasks')?.counts.tasks;
  for (let id = 100; id < 110; id++) task(id);
  const at = Date.now();
  t.mock.method(Date, 'now', () => at + 60_000);
  const first = await turnsDuring(() => storedState(config));
  assert.deepEqual([tasksIn(first.value), first.value.counting, first.turns], [40, true, 0], 'no wait at all');
  assert.ok(Date.parse(first.value.countedAt!) <= at);
  const second = await others('the count', async () => { for (;;) { const stored = storedState(config); if (!stored.counting) return stored; await new Promise(done => setTimeout(done, 10)); } });
  assert.equal(tasksIn(second), 50);
  assert.deepEqual(second.now, takeInventory(statePlaces(config)), 'the same numbers as a count on the spot');
  assert.equal(second.atStart?.items.find(({ id }) => id === 'tasks')?.counts.tasks, 40);
});

const entry = (id: string, timestamp: string, more: object = {}) => JSON.stringify({ id, sequence: 1, timestamp, action: 'click', status: 'success', session: 's', run: 'r', ...more });

test('#262 pruning and looking up go through the whole ledger without holding anybody up, and lose nothing recorded meanwhile', async t => {
  const dir = temp(t), old = new Date(Date.now() - 40 * DAY).toISOString(), recent = new Date(Date.now() - 2 * DAY).toISOString();
  mkdirSync(join(dir, 'snapshots'), { recursive: true }); mkdirSync(join(dir, 'screens'), { recursive: true });
  const media = (path: string, when: string) => { writeFileSync(join(dir, path), '{}'); utimesSync(join(dir, path), new Date(when), new Date(when)); };
  for (let segment = 1; segment <= 3; segment++) {
    writeFileSync(join(dir, `events.seg-${segment}-000.jsonl`), Array.from({ length: 1500 }, (_, i) => entry(`seg${segment}-${i}`, segment < 3 ? old : recent, segment === 3 && !i ? { basisSnapshotId: 'kept-basis' } : {})).join('\n') + '\n{"torn\n');
  }
  // The file that is written now holds an old entry too, after a computer was off for long.
  writeFileSync(join(dir, 'events.jsonl'), [entry('active-old', old), entry('active-new', recent), entry('seg3-0', recent)].join('\n') + '\n');
  media('snapshots/kept-basis.json', old); media('snapshots/old-basis.json', old); media('screens/seg1-1.jpg', recent); media('screens/seg3-1.jpg', recent); media('screens/other-0.png', old);
  const audit = new AuditLog(dir), during: string[] = [];

  const found = await others('looking up', () => audit.get('seg1-7'));
  assert.equal(found?.event.id, 'seg1-7');
  assert.equal(await audit.get('nobody'), undefined);

  const dry = await audit.prune(30, true);
  assert.deepEqual([dry.removed, dry.kept, dry.snapshotsRemoved, dry.screenshotsRemoved, dry.dryRun], [3001, 1501, 1, 2, true]);
  assert.equal(readdirSync(dir).filter(name => name.startsWith('events.seg-')).length, 3, 'a dry run changes nothing');
  const recorder = setInterval(() => { during.push(audit.record({ action: 'click', status: 'success' }).id); }, 1);
  const real = await others('pruning', () => Promise.all([audit.prune(30), audit.prune(30)]));
  clearInterval(recorder);
  assert.deepEqual([real[0].removed, real[0].snapshotsRemoved, real[0].screenshotsRemoved, real[1].removed], [3001, 1, 2, 0], 'one after the other');
  assert.ok(during.length > 3);
  await audit.flush();

  const left = new AuditLog(dir).all().map(({ id }) => id);
  assert.equal(new Set(left).size, left.length);
  assert.deepEqual(left.filter(id => !during.includes(id)).sort(), ['active-new', ...Array.from({ length: 1500 }, (_, i) => `seg3-${i}`)].sort());
  assert.deepEqual(during.filter(id => !left.includes(id)), [], 'what was recorded meanwhile is all there');
  assert.equal(audit.list(5000).some(({ id }) => id === 'active-old'), false, 'and memory says the same as the disk');
  assert.deepEqual([readdirSync(join(dir, 'snapshots')), readdirSync(join(dir, 'screens'))], [['kept-basis.json'], ['seg3-1.jpg']]);
  assert.match(readFileSync(join(dir, 'events.seg-3-000.jsonl'), 'utf8'), /\{"torn/, 'a line that does not parse is left alone');
});

test('#262 old tasks go some at a time, and are gone for a reader at once', async t => {
  const dir = temp(t);
  let now = Date.parse('2026-12-01T00:00:00Z');
  const store = new TaskStore(dir, () => now), ids: string[] = [];
  for (let i = 0; i < 120; i++) { ids.push(store.connect(`s${i}`, identifyTaskClient({ name: 'codex' }), true).id); store.disconnect(`s${i}`, 0); }
  await store.flush();
  now += DAY;
  const kept = store.connect('later', identifyTaskClient({ name: 'codex' }), true).id;
  let early: unknown = 'not asked';
  store.once('removed', id => { early = store.get(String(id)); });
  assert.equal(await others('forgetting', () => store.prune(new Date(now).toISOString(), new Set())), 120);
  assert.equal(early, undefined, 'its file is still there at that moment, and it is not read again');
  await store.flush();
  assert.deepEqual([readdirSync(dir), store.ordered().map(({ id }) => id)], [[`${kept}.json`], [kept]]);
});

test('#262 folders are measured, listed and removed while others are served', async t => {
  const dir = temp(t);
  for (let i = 0; i < 300; i++) { mkdirSync(join(dir, 'many', String(i % 10)), { recursive: true }); writeFileSync(join(dir, 'many', String(i % 10), `${i}.bin`), 'x'.repeat(i)); }
  const files = await others('measuring', () => inventory(join(dir, 'many')));
  assert.deepEqual([files.length, files.reduce((sum, { bytes }) => sum + bytes, 0)], [300, 299 * 150]);
  assert.deepEqual([await inventory(join(dir, 'nothing')), (await inventory(join(dir, 'many', '0', '10.bin'))).length], [[], 1]);
  for (let i = 0; i < 80; i++) { const folder = join(dir, 'downloads', `20261225T0000${String(i).padStart(2, '0')}Z-0000000${i % 10}`); mkdirSync(folder, { recursive: true }); if (i) writeFileSync(join(folder, 'download.json'), JSON.stringify({ id: String(i), createdAt: `2026-12-25T00:00:${String(i % 60).padStart(2, '0')}Z` })); }
  const listed = await others('listing downloads', () => new DownloadStore({}, join(dir, 'downloads')).list());
  assert.deepEqual([listed.length, listed[0].createdAt], [79, '2026-12-25T00:00:59Z'], 'a folder without a record is no download');
  await others('removing', () => removeTree([join(dir, 'many'), join(dir, 'nothing')]));
  assert.equal(existsSync(join(dir, 'many')), false);
});

test('#262 a backup over HTTP leaves the server free, one at a time, and is whole or not there', async t => {
  const { root, config } = filled(t), site = join(root, 'profile', 'Default', 'IndexedDB', 'site');
  mkdirSync(site, { recursive: true });
  for (let i = 0; i < 60; i++) writeFileSync(join(site, `${i}.ldb`), Buffer.alloc(50_000, i));
  const app = express();
  app.use(express.json());
  attachBackupApi(app, config);
  app.get('/small', (_req, res) => { res.json(1); });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(done => server.once('listening', done));
  t.after(() => new Promise(done => { server.closeAllConnections(); server.close(done); }));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, file = join(root, 'one.zip');
  const post = async (path: string, body: object) => { const reply = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: reply.status, body: await reply.json() as Record<string, any> }; };

  let small = 0, over = false;
  const asking = (async () => { while (!over) { await (await fetch(base + '/small')).json(); small++; } })();
  const [first, second] = await others('two backups', () => Promise.all([post('/api/backup', { file }), post('/api/backup', { file })]));
  over = true;
  await asking;
  assert.ok(small > 3, `${small} other requests were answered meanwhile`);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual([second.status, second.body.reason], [400, 'backup-exists'], 'the refusal arrives as it was thrown');
  assert.deepEqual(readdirSync(root).filter(name => name.includes('.zip')), ['one.zip'], 'nothing half made is left');
  assert.equal(statSync(file).size > 0, true);
  const dry = await others('looking into it', () => post('/api/backup/restore', { file, dryRun: true }));
  assert.equal(dry.status, 200, JSON.stringify(dry.body));
  assert.deepEqual(dry.body, JSON.parse(JSON.stringify(restoreBackup(config, file, { dryRun: true }))));
  assert.equal((await post('/api/backup/restore', { file: join(root, 'none.zip'), dryRun: true })).status, 400);
});

test('#262 a watched folder is looked at beside the scheduler, and a deleted schedule leaves no files', async t => {
  const dir = temp(t), inbox = join(dir, 'inbox'), HOUR = 3600_000, clock = { now: Date.parse('2026-12-21T00:30:00.000Z') };
  mkdirSync(inbox);
  for (let i = 0; i < 200; i++) writeFileSync(join(inbox, `${i}.csv`), 'x');
  const past = clock.now / 1000 - 60;
  for (const path of [...readdirSync(inbox).map(name => join(inbox, name)), inbox]) utimesSync(path, past, past);
  const store = new ScheduleStore(join(dir, 's.sqlite'), () => 'exit');
  const scheduler = new Scheduler(store, async () => { throw new Error('no page here'); }, undefined, () => true, () => clock.now, 60_000, { gapMs: 0, jitter: 0 },
    async (_plan, _visits, _signal, _until, folder) => { writeFileSync(join(folder(), 'report.txt'), 'x'.repeat(1000)); return { value: { rows: [] }, moduleHash: 'h' }; });
  const id = store.save(planSchema.parse({ name: 'job', module: 'job', watch: inbox, enabled: true, time: '01:00', timezone: 'UTC', days: [1, 2, 3, 4, 5, 6, 7] }), clock.now);
  const pass = async () => { scheduler.tick(); while (scheduler.running() || scheduler.folders.looking) await new Promise(done => setTimeout(done, 5)); };
  clock.now += HOUR;
  await pass();
  assert.equal(store.history(id, 1)[0].status, 'succeeded');
  clock.now += DAY;
  scheduler.tick();
  assert.deepEqual([scheduler.folders.looking, scheduler.running(), store.history(id, 5).length], [1, 0, 1], 'nothing is decided before the look is over, and nobody waits for it');
  await others('the look', pass);
  assert.equal(store.history(id, 1)[0].code, 'NOTHING_NEW');
  writeFileSync(join(inbox, 'new.csv'), 'x');
  utimesSync(join(inbox, 'new.csv'), clock.now / 1000 + 60, clock.now / 1000 + 60);
  clock.now += DAY;
  await pass();
  assert.equal(store.history(id, 1)[0].status, 'succeeded', 'something new');

  assert.equal(readdirSync(join(dir, 's-files', id)).length, 2);
  await others('removing its files', () => { store.remove(id); return store.files.settled(); });
  assert.deepEqual(readdirSync(join(dir, 's-files')), []);
  await scheduler.stop();
});

test('#262 recipe runs are read some at a time, and a run somebody went on with meanwhile is not cleared away', async t => {
  const journal = new RecipeJournal(join(temp(t), 'runs'));
  const add = (n: number) => journal.save(newRecord({ key: `k${n % 50}`, recipe: { id: 'r', version: '1.0.0', hash: 'h', effects: 'read' }, profile: 'p', inputs: {}, grant: 'draft', trigger: 'console', by: 'c', status: 'failed', startedAt: new Date(n * 1000).toISOString() }));
  const all = Array.from({ length: 120 }, (_, n) => add(n));
  assert.equal((await others('reading', () => journal.latest('k7')))?.id, all[107].id);
  const pruning = journal.prune(10);
  journal.save({ ...all[3], updatedAt: '', status: 'running' });
  await pruning;
  assert.equal(journal.get(all[3].id).status, 'running');
  assert.deepEqual((await journal.list()).map(({ id }) => id).sort(), [all[3], ...all.slice(110)].map(({ id }) => id).sort());
});

test('#262 no new walk over a whole folder on the thread that serves', () => {
  const allowed = WALKS_ALLOWED.flatMap(({ at }) => at), found = walksOfSource();
  assert.deepEqual(found.filter(walk => !allowed.includes(walk)), [], 'use inThread() or removeTree() (src/core/thread.ts, files.ts) or node:fs/promises, or give the reason in tests/fixtures/mainThread.ts');
  assert.deepEqual(allowed.filter(walk => !found.includes(walk)), [], 'these are gone: take them off the list');
  assert.deepEqual(walksIn('x.ts', "class A { b() { return readdirSync('.'); } }\nconst c = () => { rmSync('d', { recursive: true }); rmSync('e', { force: true }); };\ninThread('node:fs', 'readdirSync');"), ['x.ts b: readdirSync', 'x.ts c: rmSync']);
});
