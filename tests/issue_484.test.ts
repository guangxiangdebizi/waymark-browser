import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { identityDir } from '../src/browser/persona/IdentityResolver.js';
import { loadOrCreatePersona, retireProfilePersona } from '../src/browser/persona/PersonaCatalog.js';
import { personOf } from '../src/browser/session/profileHabits.js';
import { closeProfileStores } from '../src/browser/session/ProfileLifecycle.js';
import { loadConfig } from '../src/config.js';
import { StandingThread } from '../src/core/thread.js';
import { presetUiConfig } from '../src/core/uiConfig.js';
import { UiBehaviorTracker } from '../src/insights/UiBehavior.js';
import { TaskStore } from '../src/tasks/TaskStore.js';
import type * as Work from './fixtures/standingWork.js';
import { removeDir } from './fixtures/removeDir.js';

// Issue #484: four loads that cost far more than what they do. Each test holds the result and what made it dear.

const folder = (t: TestContext, end = () => undefined as void) => { const dir = mkdtempSync(join(tmpdir(), 'wm-484-')); t.after(() => { end(); removeDir(dir); }); return dir; };
const WORK = new URL('./fixtures/standingWork.ts', import.meta.url).href;

test('short calls follow each other in one thread, and one that takes long holds up nobody', async t => {
  const idOf = (threads: StandingThread) => () => threads.until<typeof Work.threadOf>(undefined, WORK, 'threadOf');
  const patient = new StandingThread(60_000), id = idOf(patient), first = await id();
  assert.deepEqual([...new Set(await Promise.all(Array.from({ length: 6 }, id)))], [first]);
  await assert.rejects(patient.until<typeof Work.fails>(undefined, WORK, 'fails'), { message: 'no', code: 'ENOENT' });
  assert.equal(await id(), first, 'an error is an answer');
  await assert.rejects(patient.until<typeof Work.ends>(undefined, WORK, 'ends'), /ended with code 3/);
  const second = await id();
  assert.notEqual(second, first, 'and one that ended is replaced');
  await assert.rejects(patient.until<typeof Work.threadOf>(AbortSignal.abort(new Error('too late')), WORK, 'threadOf'), /too late/);
  assert.ok(await id());

  const threads = new StandingThread(50), gone = new AbortController();
  t.after(() => { gone.abort(new Error('gave up')); });
  const own = await idOf(threads)(), lost = assert.rejects(threads.until<typeof Work.never>(gone.signal, WORK, 'never'), /gave up/);
  const others = await Promise.all([idOf(threads)(), idOf(threads)()]);
  assert.ok(!others.includes(own), 'they went on in another one');
  gone.abort(new Error('gave up'));
  await lost;
  assert.notEqual(await idOf(threads)(), own, 'the one that was given up is not used again');
});

test('a thread that nobody needs ends, and one that ended meanwhile is not asked', async () => {
  const brief = new StandingThread(1000, 30), id = () => brief.until<typeof Work.threadOf>(undefined, WORK, 'threadOf'), first = await id();
  await new Promise(done => setTimeout(done, 300));
  assert.notEqual(await id(), first);
  const own = new StandingThread(), before = await own.until<typeof Work.endsLater>(undefined, WORK, 'endsLater', 20);
  await new Promise(done => setTimeout(done, 300));
  assert.notEqual(await own.until<typeof Work.threadOf>(undefined, WORK, 'threadOf'), before);
});

test('all tasks are there after a start that reads them side by side, also one that cannot be read', async t => {
  const dir = folder(t), before = new TaskStore(dir), client = { kind: 'codex', label: 'Codex' } as const;
  const ids = Array.from({ length: 70 }, (_, n) => { const task = before.connect(`s${n}`, client); before.finish(task.id, 'done'); return task.id; }), open = before.connect('open', client);
  await before.flush();
  writeFileSync(join(dir, '0123abcd.json'), '{ half');
  writeFileSync(join(dir, '.0123abce.json.1.0123456789ab.tmp'), 'left by a process that is gone');
  const same = (store: TaskStore) => JSON.stringify(store.ordered().map(({ endedAt: _endedAt, ...task }) => task));
  const after = await TaskStore.open(dir, undefined, undefined, { active: [open.id], bindings: [['open', open.id]], stateless: [], recentPage: [] });
  assert.deepEqual([after.ordered().length, after.get(ids[69])?.status, after.forSession('open')?.id], [71, 'done', open.id]);
  await after.flush();
  assert.equal(same(after), same(new TaskStore(dir, undefined, undefined, { active: [open.id], bindings: [], stateless: [], recentPage: [] })));
  assert.equal(readFileSync(join(dir, '0123abcd.json'), 'utf8'), '{ half', 'left as it is');
  assert.deepEqual((await TaskStore.open(join(dir, 'new'))).ordered(), []);
});

test('a click after the first 5,000 adds a line; the file is written anew only now and then, and holds the newest', async t => {
  const dir = folder(t), file = join(dir, 'ui-behavior.jsonl');
  const lines = () => readFileSync(file, 'utf8').split('\n').filter(Boolean), line = (n: number) => JSON.stringify({ ts: new Date(Date.now() - (6000 - n) * 1000).toISOString(), type: 'console_route', target: `t${n}` });
  writeFileSync(file, Array.from({ length: 5000 }, (_, n) => line(n)).join('\n') + '\n');
  const tracker = new UiBehaviorTracker(dir), click = async (target: string) => { tracker.record({ type: 'console_route', target }); await tracker.flush(); };
  for (let n = 0; n < 3; n++) await click(`new-${n}`);
  assert.deepEqual([lines().length, lines()[0].includes('"t0"')], [5003, true], 'before, each of these rewrote all of it');
  for (let n = 0; n < 998; n++) tracker.record({ type: 'console_route', target: 'more' });
  await tracker.flush();
  assert.deepEqual([lines().length, lines()[0].includes('"t1001"')], [5000, true]);
  assert.equal(new UiBehaviorTracker(dir).insights(presetUiConfig('standard')).totalEvents, 5000);
  await click('one-more');
  assert.equal(lines().length, 5001);
  tracker.clear();
  await click('anew');
  assert.equal(lines().length, 1);
});

test('the listing shows whom an account presents as its file says now', async t => {
  const dir = folder(t, closeProfileStores), config = { ...loadConfig('desktop', { quiet: true }), settingsFile: join(dir, 'settings.json'), profiles: { shop: { persona: 'on' as const, engine: 'chrome' as const } } };
  config.browser = { ...config.browser, userDataDir: join(dir, 'profile') };
  const at = identityDir(config, 'shop');
  mkdirSync(at, { recursive: true });
  const fresh = personOf(config, 'shop');
  assert.equal('card' in fresh, false, 'nothing is drawn yet');
  const file = join(at, 'persona.json');
  /** As the first start of its browser leaves it, once the card is settled. */
  const settled = (card: string) => { const persona = JSON.parse(readFileSync(file, 'utf8')); writeFileSync(file, JSON.stringify({ ...persona, gpu: { ...persona.gpu, basis: 'family' }, webgl: { ...persona.webgl, unmaskedRenderer: `ANGLE (NVIDIA, NVIDIA GeForce RTX ${card} (0x00002684) Direct3D11 vs_5_0 ps_5_0, D3D11)` } })); };
  loadOrCreatePersona('shop', at);
  settled('3060');
  const drawn = personOf(config, 'shop');
  assert.match(String(drawn.card?.name), /3060/);
  assert.deepEqual(personOf(config, 'shop'), drawn);
  // Another one at once, within the tick of the clock of the drive, and of the same length.
  retireProfilePersona('shop', at);
  settled('4090');
  assert.match(String(personOf(config, 'shop').card?.name), /4090/);
  settled('4080');
  assert.match(String(personOf(config, 'shop').card?.name), /4080/);
});
