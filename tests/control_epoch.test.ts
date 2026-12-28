import assert from 'node:assert/strict';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import type { Page } from 'playwright-core';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { AbortRegistry, controlChange, withControl } from '../src/core/abortRegistry.js';
import { TaskStore } from '../src/tasks/TaskStore.js';
import { perceptionHarness, type PerceptionHarness } from './fixtures/perception.js';

// #175: the user pauses, edits the field an old call is about to write, and resumes. The old call must not overwrite the edit.
// All of it runs in a real browser; the gates only hold a call where the user is quicker than it.
const PAGE = '<title>Draft</title><body><textarea id="box" aria-label="Box"></textarea></body>';
let h: PerceptionHarness, tasks: TaskStore;
before(async () => {
  h = await perceptionHarness({ '/draft': PAGE }, config => { config.browser.typing = { ...config.browser.typing, typoChance: 0 }; });
  h.runtime.tasks = tasks = new TaskStore(join(h.dir, 'tasks'));
});
after(async () => { await tasks.flush(); await h.close(); });

let sessions = 0;
function agent(): Actor {
  const session = `agent-${++sessions}`, task = tasks.connect(session, { kind: 'codex', label: 'Codex' });
  return { agent: 'codex', source: 'declared', transport: 'mcp-http', session, taskId: task.id, call: `call-${sessions}`, warnings: [] };
}
const valueOf = (page: Page) => page.evaluate('document.getElementById("box").value') as Promise<string>;
const edit = (page: Page, text: string) => page.evaluate(`document.getElementById("box").value = ${JSON.stringify(text)}`);
const fill = (value: string) => ({ kind: 'fill' as const, selector: '#box', value, speed: 'instant' as const });
async function until(check: () => Promise<boolean> | boolean): Promise<void> {
  for (let i = 0; i < 400; i++) { if (await check()) return; await new Promise(done => setTimeout(done, 10)); }
  throw new Error('waited in vain');
}
function gate() {
  let open!: () => void, reached!: () => void;
  const opened = new Promise<void>(done => { open = done; }), arrived = new Promise<void>(done => { reached = done; });
  return { open, arrived, hold: async () => { reached(); await opened; } };
}
async function draft() {
  const actor = agent(), as = <T>(work: () => T) => runAs(actor, work);
  const { id, page } = await as(() => h.open('/draft'));
  return { id, page, actor, as, act: (value: string) => as(() => h.runtime.act({ page: id, ...fill(value) } as never)) };
}
type Tab = Awaited<ReturnType<typeof draft>>;
const CONTROLS: Array<{ name: string; by: string; take: (tab: Tab) => void; give: (tab: Tab) => void }> = [
  { name: 'pause', by: 'pause', take: () => h.runtime.setPaused(true), give: () => h.runtime.setPaused(false) },
  { name: 'tab takeover', by: 'tab_takeover', take: ({ id }) => assert.ok(h.runtime.setTabTakeover(id, true)), give: ({ id }) => { h.runtime.setTabTakeover(id, false); } },
  { name: 'task takeover', by: 'task_takeover', take: ({ actor }) => assert.ok(h.runtime.setTaskTakeover(actor.taskId!, true)), give: ({ actor }) => { h.runtime.setTaskTakeover(actor.taskId!, false); } },
  { name: 'emergency stop', by: 'emergency_stop', take: () => { h.runtime.guards.interruptAll('Operator triggered emergency stop.'); }, give: () => undefined }
];
const ledger = (id: number) => h.runtime.audit.list(200, event => event.pageId === id);

for (const control of CONTROLS) {
  test(`#175: ${control.name} between two acts of a batch: the user's edit stays, whatever the batch was waiting in`, { timeout: 120_000 }, async () => {
    for (const between of [[{ kind: 'wait' as const, ms: 2500 }], [{ kind: 'wait_jitter' as const, ms: 2500 }], []]) {
      const tab = await draft();
      const pauses = h.runtime.batchPauses;
      // With no step in between, the batch is in the pause it adds by itself; it ends when the user has given control back.
      const held = gate();
      if (!between.length) h.runtime.batchPauses = () => async () => { await held.hold(); return 0; };
      try {
        const running = tab.as(() => h.runtime.batch({ page: tab.id, steps: [fill('A'), ...between, fill('OLD')] }));
        await until(async () => await valueOf(tab.page) === 'A');
        await until(() => h.runtime.busyCount() === 0);
        // The batch is between two acts for a moment before it waits; the user comes while it waits.
        await (between.length ? new Promise(done => setTimeout(done, 400)) : held.arrived);
        control.take(tab);
        await edit(tab.page, 'B');
        control.give(tab);
        held.open();
        const result = await running, last = result.steps.at(-1)!;
        assert.equal(await valueOf(tab.page), 'B', `the edit survives ${between[0]?.kind ?? 'the automatic pause'}`);
        assert.deepEqual([result.ok, last.code, result.completed], [false, 'CONTROL_CHANGED', 1 + between.length]);
        assert.match(last.error!, /fresh snapshot/);
        assert.ok(ledger(tab.id).some(event => event.action === 'batch' && (event.detail as { stoppedBy?: string }).stoppedBy === 'CONTROL_CHANGED'));
        await tab.act('C');
        assert.equal(await valueOf(tab.page), 'C', 'a new call works normally');
      } finally { h.runtime.batchPauses = pauses; }
    }
  });

  test(`#175: ${control.name} while an act is still being checked: it is not sent`, { timeout: 60_000 }, async () => {
    const tab = await draft(), held = gate(), safety = h.runtime.guards.safetyGate, original = safety.enforceBeforeAction;
    await tab.act('A');
    // Before the act is registered as running, so nothing aborts it.
    safety.enforceBeforeAction = async function (...args) { const checked = await original.apply(this, args); await held.hold(); return checked; };
    try {
      const running = tab.act('OLD').then(() => undefined, (error: { code?: string; data?: { by?: string } }) => error);
      await held.arrived;
      control.take(tab);
      await edit(tab.page, 'B');
      control.give(tab);
      held.open();
      const error = await running;
      assert.equal(await valueOf(tab.page), 'B');
      assert.deepEqual([error?.code, error?.data?.by], ['CONTROL_CHANGED', control.by]);
    } finally { safety.enforceBeforeAction = original; }
    const noted = ledger(tab.id).find(event => event.action === 'control.changed');
    assert.equal((noted?.detail as { by?: string }).by, control.by, 'the ledger tells it from a pause that still holds');
    await tab.act('C');
    assert.equal(await valueOf(tab.page), 'C');
  });
}

test('#175: while the pause still holds the code is PAUSED, and another tab is not concerned by a takeover', { timeout: 60_000 }, async () => {
  const tab = await draft(), other = await draft();
  const running = tab.as(() => h.runtime.batch({ page: tab.id, steps: [fill('A'), { kind: 'wait', ms: 300 }, fill('OLD')] }));
  await until(async () => await valueOf(tab.page) === 'A');
  await until(() => h.runtime.busyCount() === 0);
  h.runtime.setPaused(true);
  await edit(tab.page, 'B');
  const result = await running;
  h.runtime.setPaused(false);
  assert.deepEqual([result.steps.at(-1)!.code, await valueOf(tab.page)], ['PAUSED', 'B']);
  assert.ok(!ledger(tab.id).some(event => event.action === 'control.changed'));

  const batch = other.as(() => h.runtime.batch({ page: other.id, steps: [fill('A'), { kind: 'wait', ms: 300 }, fill('Z')] }));
  await until(async () => await valueOf(other.page) === 'A');
  h.runtime.setTabTakeover(tab.id, true);
  h.runtime.setTabTakeover(tab.id, false);
  assert.equal((await batch).ok, true);
  assert.equal(await valueOf(other.page), 'Z');
});

test('#175: a page script and a navigation that waited do not run after a pause either', { timeout: 60_000 }, async () => {
  const tab = await draft(), held = gate(), safety = h.runtime.guards.safetyGate, original = safety.enforceBeforeAction, priv = safety.enforcePrivileged;
  await edit(tab.page, 'B');
  safety.enforceBeforeAction = async function (...args) { const checked = await original.apply(this, args); await held.hold(); return checked; };
  const nav = gate();
  safety.enforcePrivileged = async function (...args) { const checked = await priv.apply(this, args); await nav.hold(); return checked; };
  try {
    const script = tab.as(() => h.runtime.evaluate(tab.id, 'document.getElementById("box").value = "OLD"')).then(() => 'ran', (error: { code?: string }) => error.code);
    const away = tab.as(() => h.runtime.navigateAction(tab.id, 'url', `${h.base}/other`)).then(() => 'went', (error: { code?: string }) => error.code);
    await Promise.all([held.arrived, nav.arrived]);
    h.runtime.setPaused(true); h.runtime.setPaused(false);
    held.open(); nav.open();
    assert.deepEqual(await Promise.all([script, away]), ['CONTROL_CHANGED', 'CONTROL_CHANGED']);
    assert.equal(await valueOf(tab.page), 'B');
  } finally { safety.enforceBeforeAction = original; safety.enforcePrivileged = priv; }
});

test('#175: the epoch only goes up, and a call inside another keeps the first one', () => {
  const registry = new AbortRegistry();
  withControl(registry, () => {
    assert.equal(controlChange({ pageId: 1 }), undefined);
    registry.abortPage(2);
    assert.equal(controlChange({ pageId: 1 }), undefined);
    assert.equal(controlChange({ pageId: 2 })?.code, 'CONTROL_CHANGED');
    registry.abortTask('t');
    const before = registry.controlEpoch;
    withControl(registry, () => assert.equal(controlChange({ taskId: 't' })?.data.by, 'task_takeover'));
    registry.abortAll();
    assert.ok(registry.controlEpoch > before);
  });
  withControl(registry, () => assert.equal(controlChange({ pageId: 2, taskId: 't' }), undefined, 'a new call starts from now'));
});
