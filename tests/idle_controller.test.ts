import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import type { Page } from 'playwright-core';
import { IdleController, type IdleHost, type IdlePlanner, type IdleStep } from '../src/browser/IdleController.js';
import type { PointerActor, PointerInput } from '../src/browser/InputActor.js';
import type { AuditLog } from '../src/audit/AuditLog.js';

// Deterministic regressions for issue #8: an idle tick that runs past its 20 s limit must stay under yield's control,
// yield must wait for the undo, and the undo must never overwrite a navigation someone else made.
// Timers and Date are mocked (node:test mock.timers); page, pointer, planner and host are local fakes.

const START = 'https://site.test/note/1';
const VISITED = 'https://site.test/post/2';
const SEARCH = 'https://site.test/search?q=x';
/** Mocked clock start: far enough from 0 that the visit spacing (45 s since the last visit) allows the first one. */
const T0 = 1_000_000;

const flush = async (rounds = 8) => { for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve)); };
/** Move the mocked clock forward in small steps, letting promises settle between them. */
async function advance(ms: number, step = 50): Promise<void> {
  for (let passed = 0; passed < ms; passed += step) { mock.timers.tick(Math.min(step, ms - passed)); await flush(); }
}

interface Op { at: number; op: string; url?: string }
class FakePage {
  current = START;
  history: string[] = [];
  ops: Op[] = [];
  /** Replace to control how long history navigation takes. */
  goBackImpl: () => Promise<void> = async () => { this.back(); };
  closed = false;
  constructor(private log: (op: string, url?: string) => void) {}
  url() { return this.current; }
  isClosed() { return this.closed; }
  async title() { return `title ${this.current}`; }
  viewportSize() { return { width: 1000, height: 800 }; }
  mouse = { move: async () => undefined, click: async () => undefined, wheel: async (_x: number, dy: number) => { this.log('wheel', String(dy)); } };
  navigate(url: string, by: string) { this.history.push(this.current); this.current = url; this.log(`navigate:${by}`, url); }
  back() { const previous = this.history.pop(); if (previous) this.current = previous; }
  async goBack() { this.log('idle.goBack', this.current); await this.goBackImpl(); return null; }
  async goto(url: string) { this.log('idle.goto', url); this.navigate(url, 'goto'); return null; }
  async waitForURL(predicate: (url: URL) => boolean) { if (!predicate(new URL(this.current))) throw new Error('timeout'); }
  async waitForLoadState() { return undefined; }
  async evaluate(script: string) {
    if (script.includes('const margin')) return {
      width: 1000, height: 800, spots: [{ x: 500, y: 400 }], text: [], fresh: [],
      links: [{ x: 10, y: 10, width: 120, height: 20, href: VISITED }],
      editing: false, popup: false, dirty: false, secret: false, beforeunload: false, scrollX: 0, scrollY: 0, maxY: 1000, visibility: 'visible'
    };
    if (script.includes('window.__waymarkIdle = token')) return [];
    if (script.includes('window.__waymarkIdle === token')) return { same: true, restamped: 0, missing: 0 };
    if (script.includes("closest('a[href]')")) return true;
    return true; // safe-to-click checks
  }
}

class FakeActor implements PointerActor {
  readonly manifest = { id: 'test.pointer', version: '0', kind: 'action' as const, runtime: 'node' as const, dataEgress: 'local-only' as const, description: 'test' };
  /** Milliseconds one move takes; Infinity models a renderer that never answers. */
  moveMs = 200;
  constructor(private page: FakePage, private log: (op: string, url?: string) => void) {}
  async move({ signal }: PointerInput): Promise<void> {
    if (signal?.aborted) return;
    this.log('idle.move');
    if (this.moveMs === Infinity) return new Promise(() => undefined);
    await new Promise<void>(resolve => { const t = setTimeout(resolve, this.moveMs); signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true }); });
  }
  async invoke(input: PointerInput): Promise<void> {
    await this.move(input);
    if (input.signal?.aborted) return;
    this.log('idle.click');
    // The only link in the scene is the one to VISITED.
    if (input.y < 40) this.page.navigate(VISITED, 'idle');
  }
}

function setup(steps: IdleStep[], overrides: Partial<IdleHost> = {}) {
  const ops: Op[] = [];
  const log = (op: string, url?: string) => ops.push({ at: Date.now(), op, url });
  const page = new FakePage(log);
  const actor = new FakeActor(page, log);
  let plans = 0;
  const planner: IdlePlanner = {
    manifest: { id: 'test.idle', version: '0', kind: 'model', runtime: 'node', dataEgress: 'local-only', description: 'test' } as IdlePlanner['manifest'],
    plan: () => { plans++; return plans === 1 ? steps : []; },
    invoke: async () => []
  };
  const busy = new Set<number>();
  const events: Array<Record<string, any>> = [];
  const unrestorable: string[] = [];
  let guardError: string | undefined;
  const host: IdleHost = {
    target: () => ({ id: 1, page: page as unknown as Page }),
    busy: id => busy.has(id),
    guard: () => { if (guardError) throw new Error(guardError); },
    actor: () => actor,
    planner: () => planner,
    sinceAgentMs: () => 1000,
    fresh: () => [],
    pinned: () => undefined,
    unrestorable: (_id, origin, reason) => { unrestorable.push(`${origin}: ${reason}`); },
    refs: () => [],
    ...overrides
  };
  const audit = { record: (event: Record<string, any>) => { events.push(event); return event; } } as unknown as AuditLog;
  const idle = new IdleController({ minPauseMs: 1000, maxPauseMs: 1000, marginPx: 40 }, host, audit);
  /** What the runtime does at the start of every agent call (BrowserRuntime.claim): yield, then hold the page. */
  const claim = async () => { await idle.yield(); busy.add(1); };
  const release = () => busy.delete(1);
  return { idle, page, actor, ops, events, unrestorable, busy, claim, release, plans: () => plans, setGuard: (error?: string) => { guardError = error; } };
}

const visitThenLinger: IdleStep[] = [{ type: 'visit', link: 0, dwellMs: 6000 }, ...Array.from({ length: 8 }, () => ({ type: 'pause', ms: 3000 }) as IdleStep)];

test.beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: T0 }));
test.afterEach(() => mock.timers.reset());

test('a tick that runs past 20 s stays under yield: the agent never runs beside it and its back navigation is kept', async () => {
  const t = setup(visitThenLinger);
  t.idle.start();
  await advance(1000 + 500);                   // the tick starts and visits
  assert.equal(t.page.url(), VISITED);
  await advance(21500);                        // past the 20 s tick limit, the tick is still lingering on the visited page
  // The agent's next call: claim (yield + hold the page), then its own navigation.
  await t.claim();
  const agentStart = Date.now();
  t.page.navigate(SEARCH, 'agent');
  t.release();
  await advance(30000);
  t.idle.stop();
  assert.equal(t.page.url(), SEARCH, `the agent's navigation was overwritten: ${JSON.stringify(t.ops)}`);
  const late = t.ops.filter(op => op.op.startsWith('idle.') && op.at >= agentStart && t.ops.indexOf(op) > t.ops.findIndex(o => o.op === 'navigate:agent'));
  assert.deepEqual(late, [], 'idle steps ran after the agent took the page');
  // The undo ran before the agent's step, and returned to where the agent had been.
  const undo = t.ops.findIndex(op => op.op === 'idle.goBack');
  assert.ok(undo >= 0 && undo < t.ops.findIndex(op => op.op === 'navigate:agent'), JSON.stringify(t.ops));
  const record = t.events.find(event => event.action === 'idle.visit');
  assert.equal(record?.detail.restored, 'intact');
  assert.equal(record?.detail.interrupted, true);
});

test('yield waits for the whole undo, even when it takes longer than the old 12 s cap', async () => {
  const t = setup(visitThenLinger);
  // Back lands on an intermediate entry after 7 s, so the undo also needs a 10 s goto: 17 s in all.
  t.page.goBackImpl = () => new Promise<void>(resolve => setTimeout(() => { t.page.current = 'https://site.test/interstitial'; resolve(); }, 7000));
  const goto = t.page.goto.bind(t.page);
  t.page.goto = (url: string) => new Promise(resolve => setTimeout(() => resolve(goto(url)), 10000));
  t.idle.start();
  await advance(1500);
  assert.equal(t.page.url(), VISITED);
  let yielded = false;
  const claimed = t.claim().then(() => { yielded = true; });
  await advance(16000);
  assert.equal(yielded, false, 'yield returned while the undo was still navigating back');
  await advance(2000);
  await claimed;
  assert.equal(yielded, true);
  assert.equal(t.page.url(), START);
  t.idle.stop();
});

test('a history navigation that never answers is stopped, so nothing navigates after yield returns', async () => {
  const t = setup(visitThenLinger);
  let pending: (() => void) | undefined;
  t.page.goBackImpl = () => new Promise<void>(() => { pending = () => t.page.back(); });
  const evaluate = t.page.evaluate.bind(t.page);
  t.page.evaluate = async (script: string) => { if (script === 'window.stop()') { pending = undefined; t.ops.push({ at: Date.now(), op: 'idle.stop' }); return undefined; } return evaluate(script); };
  t.page.goto = async (url: string) => { t.ops.push({ at: Date.now(), op: 'idle.goto', url }); return new Promise(() => undefined); };
  t.idle.start();
  await advance(1500);
  const started = Date.now();
  await Promise.all([t.claim(), advance(40000)]);
  assert.ok(Date.now() - started <= 40000);
  assert.ok(t.ops.some(op => op.op === 'idle.stop'), 'the pending navigation was not stopped');
  t.page.navigate(SEARCH, 'agent');
  pending?.();                                 // a late history commit would land here
  assert.equal(t.page.url(), SEARCH);
  assert.equal(t.events.find(event => event.action === 'idle.visit')?.detail.restored, 'failed');
  t.idle.stop();
});

test('the watchdog only aborts: the next tick waits until the timed-out tick has undone its visit', async () => {
  const t = setup(visitThenLinger);
  t.idle.start();
  await advance(1500);
  await advance(20000);                        // the 20 s watchdog fires during the pauses
  await advance(5000);
  assert.equal(t.page.url(), START, 'the timed-out tick did not undo its visit');
  const undoAt = t.ops.find(op => op.op === 'idle.goBack')!.at;
  assert.ok(undoAt - T0 <= 1000 + 20000 + 1000, `undo started late (${undoAt - T0} ms): the watchdog must abort the steps`);
  const record = t.events.find(event => event.action === 'idle.visit');
  assert.equal(record?.detail.restored, 'intact');
  assert.equal(record?.detail.interrupted, true);
  await advance(3000);
  assert.ok(t.plans() >= 2, 'idle behaviour went on after the timed-out tick');
  t.idle.stop();
});

test('a step whose renderer never answers is cut off, and the visit is still undone', async () => {
  const t = setup([{ type: 'visit', link: 0, dwellMs: 6000 }]);
  t.idle.start();
  await advance(1500);
  assert.equal(t.page.url(), VISITED);
  t.actor.moveMs = Infinity;                   // the dwell's pointer moves now hang
  await advance(30000);
  assert.equal(t.page.url(), START);
  await t.claim();                             // and the agent is not held up afterwards
  t.idle.stop();
});

test('a pointer move cut off by its step limit is still in the ledger', async () => {
  const t = setup([{ type: 'move', x: 500, y: 400 }]);
  t.actor.moveMs = Infinity;                   // e.g. a native view that does not acknowledge input
  t.idle.start();
  await advance(1000 + 9000);
  const record = t.events.find(event => event.action === 'mouse.ambient');
  assert.ok(record, `no ledger entry for an idle tick that moved the pointer: ${JSON.stringify(t.events)}`);
  assert.equal(record.status, 'info');
  assert.equal(record.detail.cutOff, 'move');
  assert.match(record.detail.error, /did not finish within 2000 ms/);
  const cut = t.events.find(event => event.action === 'idle.cut');
  assert.equal(cut?.status, 'debug');
  assert.equal(cut?.detail.stepsDone, 0);
  assert.equal(cut?.detail.navigated, false);
  assert.equal(record.detail.clicked, false);
  t.idle.stop();
});

test('an ordinary visit is undone when it ends', async () => {
  const t = setup([{ type: 'visit', link: 0, dwellMs: 2000 }]);
  t.idle.start();
  await advance(1500);
  assert.equal(t.page.url(), VISITED);
  await advance(4000);
  assert.equal(t.page.url(), START);
  assert.deepEqual(t.ops.filter(op => op.op === 'idle.goto'), []);
  assert.equal(t.events.find(event => event.action === 'idle.visit')?.detail.restored, 'intact');
  t.idle.stop();
});

test('a navigation someone else made during the visit is never overwritten', async () => {
  const t = setup([{ type: 'visit', link: 0, dwellMs: 6000 }]);
  t.idle.start();
  await advance(1500);
  assert.equal(t.page.url(), VISITED);
  t.page.navigate('https://site.test/elsewhere', 'person');   // the user (or the page) goes somewhere else
  await advance(10000);
  assert.equal(t.page.url(), 'https://site.test/elsewhere');
  assert.deepEqual(t.ops.filter(op => op.op === 'idle.goBack' || op.op === 'idle.goto'), []);
  const record = t.events.find(event => event.action === 'idle.visit');
  assert.equal(record?.detail.restored, 'skipped');
  assert.equal(record?.status, 'warning');
  assert.equal(t.unrestorable.length, 1);
  // The agent is told once, with its next result, that the page is not where it left it.
  assert.deepEqual(t.idle.takeNotice(1), { restored: 'skipped', url: 'https://site.test/elsewhere', agentUrl: START, reason: 'the page navigated elsewhere after the idle visit' });
  assert.equal(t.idle.takeNotice(1), undefined);
  t.idle.stop();
});

test('a page someone took control of is not navigated back', async () => {
  for (const takeOver of ['busy', 'guard'] as const) {
    const t = setup([{ type: 'visit', link: 0, dwellMs: 6000 }]);
    t.idle.start();
    await advance(1500);
    assert.equal(t.page.url(), VISITED);
    if (takeOver === 'busy') t.busy.add(1);    // a call that holds the page without yielding first
    else t.setGuard('The user has paused automation');
    await advance(10000);
    assert.equal(t.page.url(), VISITED, takeOver);
    assert.deepEqual(t.ops.filter(op => op.op === 'idle.goBack' || op.op === 'idle.goto'), [], takeOver);
    assert.equal(t.events.find(event => event.action === 'idle.visit')?.detail.restored, 'skipped', takeOver);
    t.idle.stop();
    mock.timers.reset(); mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: T0 });
  }
});

test('yield aborts a tick that is still planning, before it has done anything', async () => {
  let release!: (steps: IdleStep[]) => void;
  const t = setup([]);
  const planner = { manifest: { id: 'slow', version: '0', kind: 'model', runtime: 'node', dataEgress: 'local-only', description: '' }, plan: () => new Promise<IdleStep[]>(resolve => { release = resolve; }), invoke: async () => [] } as unknown as IdlePlanner;
  const slow = setup([], { planner: () => planner });
  slow.idle.start();
  await advance(1500);
  const claimed = slow.claim();
  release([{ type: 'visit', link: 0, dwellMs: 2000 }]);  // the plan arrives after the agent asked for the page
  await advance(200);
  await claimed;
  assert.equal(slow.page.url(), START);
  assert.deepEqual(slow.ops.filter(op => op.op.startsWith('idle.')), []);
  slow.idle.stop();
  t.idle.stop();
});
