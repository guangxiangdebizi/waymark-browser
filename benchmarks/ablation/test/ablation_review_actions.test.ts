import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runAgent, type AgentDeps } from '../agent.js';
import { armById, type ArmSpec } from '../arms.js';
import { agentActor, WaymarkBackend } from '../backend.js';
import { ledgerPath, readRows, ShardLedger } from '../ledger.js';
import { LibraryView } from '../library.js';
import { ProviderMeter } from '../meter.js';
import { loadPriceTable } from '../prices.js';
import { ScriptedProvider, type ScriptedDecision } from '../providers/scripted.js';
import { executeTool } from '../toolExec.js';
import { call, execContext, recorder, recordingBackend, TEST_ORIGIN, type Recorder } from './ablation_support.js';

/**
 * Review r5 §2 (实测 counterexamples on 4c2722f, red there): the same action budget allowed different work per arm, a
 * single step and a one-element batch disagreed, assertion failures were success in one arm and failure in another,
 * several calls in one reply ran, the deadline did not reach the batch, navigation left the task's site, and
 * act.changes reached some arms. Every case drives the harness through a recording backend; no browser needed.
 */

const prices = loadPriceTable(join(import.meta.dirname, '..', 'prices', 'scripted-test.json'));
const library = new LibraryView({ path: 'x', sha256: 'y', file: { schema: 'wm-ablation-library/1', frozen_at: 'now', entries: [{ name: 'task-a', task_id: 'a', description: 'Do a', steps: [{ kind: 'click', role: 'button', name: 'Go' }], captured_from: { run: 'r', cell: 'c', attempt_id: 'a1', verdict_id: 'v1' } }] } });
const ctx = (arm: ArmSpec, rec: Recorder, opts: Parameters<typeof recordingBackend>[1] = {}) => execContext(arm, recordingBackend(rec, opts), { library });

test('review §2.2: an empty fields list on a click is refused before the browser and costs no action', async () => {
  const rec = recorder();
  const out = await executeTool(ctx(armById('D'), rec), call('act', { kind: 'click', role: 'radio', name: 'Finance', fields: [] }));
  assert.deepEqual([out.ok, out.errorCode, out.refused, out.dispatched], [false, 'USAGE', true, 0]);
  assert.deepEqual(rec.calls, [], 'nothing reached the browser');
});

test('review §2.2 / decision 2: a multi-field fill is refused in plain act and inside a batch, in every arm', async () => {
  for (const [arm, tool, args] of [
    ['L0', 'act', { kind: 'fill', fields: [{ ref: 'e1', value: 'a' }, { ref: 'e2', value: 'b' }] }],
    ['L2', 'act', { kind: 'fill', fields: [{ ref: 'e1', value: 'a' }, { ref: 'e2', value: 'b' }] }],
    ['L2', 'batch', { steps: [{ kind: 'fill', fields: [{ ref: 'e1', value: 'a' }, { ref: 'e2', value: 'b' }] }] }],
    ['L2', 'batch', { steps: [{ kind: 'click', role: 'button', name: 'Go', fields: [] }] }]
  ] as const) {
    const rec = recorder();
    const out = await executeTool(ctx(armById(arm), rec), call(tool, args));
    assert.deepEqual([out.ok, out.errorCode, out.dispatched], [false, 'USAGE', 0], `${arm} ${tool}`);
    assert.deepEqual(rec.calls, [], `${arm}: nothing reached the browser`);
  }
});

test('review §2.2: replay without action is refused, not run as an implicit "run"', async () => {
  const rec = recorder();
  const out = await executeTool(ctx(armById('L3'), rec), call('replay', { name: 'task-a' }));
  assert.deepEqual([out.ok, out.errorCode, out.dispatched], [false, 'USAGE', 0]);
  assert.deepEqual(rec.calls, []);
});

/** A stand-in for BrowserRuntime under the real WaymarkBackend: act records what the runtime would receive. */
function fakeRuntime(sink: Array<Record<string, unknown>>) {
  return {
    act: async (input: Record<string, unknown>) => { sink.push(JSON.parse(JSON.stringify(input))); return { ok: true, after: { url: `${TEST_ORIGIN}/x`, title: 'X' } }; },
    snapshot: async () => ({ refs: {} }), read: async () => ({ text: '' }), navigateAction: async () => ({}), wait: async () => ({})
  };
}

/** A watch of a page that never changes (no document change, tab or download). */
const STILL_PAGE = { pagesOpened: () => 0, downloads: () => 0, document: async () => 'doc-1' };

test('review §2.2: a single fill(ref, value) and the same step as a one-element batch reach the browser identically', async () => {
  const single: Array<Record<string, unknown>> = [], batched: Array<Record<string, unknown>> = [];
  const page = { url: () => `${TEST_ORIGIN}/x` };
  const real = (sink: typeof single) => execContext(armById('L2'), new WaymarkBackend(fakeRuntime(sink) as never, 1, page as never, agentActor('eq'), STILL_PAGE));
  const a = await executeTool(real(single), call('act', { kind: 'fill', ref: 'e4', value: 'Ada' }));
  const b = await executeTool(real(batched), call('batch', { steps: [{ kind: 'fill', ref: 'e4', value: 'Ada' }] }));
  assert.deepEqual(single, batched, 'the runtime receives the same normalised act input');
  assert.deepEqual(single, [{ kind: 'fill', page: 1, fields: [{ ref: 'e4', value: 'Ada' }] }]);
  assert.deepEqual([a.ok, a.errorCode, a.dispatched], [b.ok, b.errorCode, b.dispatched]);
});

test('review §2.2: a failed inline expect fails the tool call the same way in L2s (act) and L2 (batch)', async () => {
  const step = { kind: 'click', role: 'link', name: 'Support', expect: { text: 'No such text' } };
  const l2s = await executeTool(ctx(armById('L2s'), recorder(), { expectPassed: false }), call('act', step));
  const l2 = await executeTool(ctx(armById('L2'), recorder(), { expectPassed: false }), call('batch', { steps: [step] }));
  assert.deepEqual([l2s.ok, l2s.errorCode, l2s.dispatched], [false, 'EXPECT_FAILED', 1]);
  assert.deepEqual([l2.ok, l2.errorCode, l2.dispatched], [false, 'EXPECT_FAILED', 1]);
  assert.deepEqual(l2s.outcomes.map(o => [o.action, o.assertion, o.continued]), l2.outcomes.map(o => [o.action, o.assertion, o.continued]));
});

test('review §2.2: after a failed step the rest of a batch is not dispatched, and each step is reported', async () => {
  const rec = recorder();
  const c = ctx(armById('L2'), rec, { expectPassed: false });
  const out = await executeTool(c, call('batch', { steps: [{ kind: 'click', role: 'button', name: 'A', expect: { text: 'x' } }, { kind: 'click', role: 'button', name: 'B' }, { kind: 'wait', ms: 1 }] }));
  assert.deepEqual(rec.calls, ['act click']);
  assert.deepEqual(out.outcomes.map(o => o.action), ['ok', 'not_dispatched', 'not_dispatched']);
  assert.deepEqual([out.planned, out.dispatched, c.budget.used], [2, 1, 1], 'charged for what was dispatched');
  assert.deepEqual(c.sink.log.finished.map(o => o.action), ['ok', 'not_dispatched', 'not_dispatched']);
});

test('review §2.2: expect on navigate or wait is refused, not silently skipped', async () => {
  for (const step of [{ kind: 'navigate', url: '/x', expect: { text: 'y' } }, { kind: 'wait', ms: 5, expect: { text: 'y' } }]) {
    const out = await executeTool(ctx(armById('L2'), recorder()), call('batch', { steps: [step] }));
    assert.deepEqual([out.errorCode, out.dispatched], ['USAGE', 0]);
  }
});

test('decision 1: act results never carry the compact change list, in any arm', async () => {
  for (const id of ['R', 'L0', 'L1d', 'D', 'L2']) {
    const out = await executeTool(ctx(armById(id), recorder()), call('act', { kind: 'click', ref: 'e1' }));
    assert.ok(!out.content.includes('"changes"'), `${id} receives act.changes`);
    assert.ok(!out.content.includes('tokensSavedEst'), `${id} receives an estimate`);
  }
});

test('review §2.2: navigation is restricted to the task\'s origins (tool and batch step)', async () => {
  for (const [tool, args] of [['navigate', { url: 'https://example.com/elsewhere' }], ['batch', { steps: [{ kind: 'click', role: 'button', name: 'A' }, { kind: 'navigate', url: '//evil.test/x' }] }]] as const) {
    const rec = recorder();
    const out = await executeTool(ctx(armById('L2'), rec), call(tool, args));
    assert.deepEqual([out.ok, out.errorCode, out.dispatched], [false, 'NAVIGATION_NOT_ALLOWED', 0], tool);
    assert.deepEqual(rec.calls, [], 'a foreign origin never reaches the browser');
  }
  const rec = recorder();
  const relative = await executeTool(ctx(armById('L0'), rec), call('navigate', { url: '/orders' }));
  assert.deepEqual([relative.ok, rec.calls], [true, [`navigate /orders`]], 'a relative address on the task site is fine');
});

test('protocol budget: a call needing more atomic actions than are left is refused whole and ends the attempt', async () => {
  const rec = recorder();
  const c = execContext(armById('L2'), recordingBackend(rec), { maxAtomic: 2 });
  const out = await executeTool(c, call('batch', { steps: [1, 2, 3].map(i => ({ kind: 'click', role: 'button', name: `B${i}` })) }));
  assert.deepEqual([out.ok, out.errorCode, out.refused, out.dispatched, out.stop], [false, 'BUDGET_EXCEEDED', true, 0, 'max_micro_actions']);
  assert.deepEqual(rec.calls, []);
});

function agentDeps(arm: ArmSpec, rec: Recorder, decide: (turn: number) => ScriptedDecision, limits: Partial<AgentDeps['limits']> = {}, opts: Parameters<typeof recordingBackend>[1] = {}) {
  const ledger = new ShardLedger(mkdtempSync(join(tmpdir(), 'wm-abl-review-agent-')));
  let turn = 0;
  const provider = new ScriptedProvider({ decide: () => decide(++turn) });
  const deps: AgentDeps = {
    arm, issue: { task_id: 't', intent: 'Do it', startUrl: `${TEST_ORIGIN}/`, allowedOrigins: [TEST_ORIGIN] }, provider, meter: new ProviderMeter(ledger, prices), ledger, backend: recordingBackend(rec, opts), library,
    limits: { maxTurns: 10, maxToolCalls: 20, maxMicroActions: 20, timeBudgetMs: 60_000, ...limits }, retry: { maxRetries: 0, backoffMs: [0] }, sampling: {},
    attempt: { attempt_id: 'att', cell: 'cell' }
  };
  return { ledger, deps };
}

test('review §2.2: two tool calls in one reply are refused together (one call per reply), and the request still counts', async () => {
  const rec = recorder();
  const { deps, ledger } = agentDeps(armById('L2s'), rec, turn => turn === 1
    ? { calls: [{ name: 'act', args: { kind: 'click', role: 'button', name: 'A', expect: { text: 'gone' } } }, { name: 'act', args: { kind: 'click', role: 'button', name: 'B' } }] }
    : { calls: [{ name: 'done', args: { status: 'gave_up' } }] }, {}, { expectPassed: false });
  const result = await runAgent(deps);
  ledger.close();
  assert.deepEqual(rec.calls.filter(c => c.startsWith('act')), [], 'neither call of the two-call reply reached the browser');
  assert.deepEqual([result.counts.requests, result.counts.tool_calls, result.counts.refused_calls, result.counts.micro_actions], [2, 3, 2, 0]);
  const rows = readRows<{ type: string; refused?: boolean; error_code?: string }>(ledgerPath(ledger.dir, 'actions')).rows.filter(r => r.type === 'call');
  assert.deepEqual(rows.map(r => [r.refused, r.error_code]), [[true, 'USAGE'], [true, 'USAGE'], [false, null]]);
});

test('review §2.2: the attempt deadline reaches every action of a batch; actions after it are neither dispatched nor counted', async () => {
  const rec = recorder();
  const steps = [1, 2, 3, 4, 5].map(i => ({ kind: 'click', role: 'button', name: `B${i}` }));
  const { deps, ledger } = agentDeps(armById('L2'), rec, turn => turn === 1 ? { calls: [{ name: 'batch', args: { steps } }] } : { calls: [{ name: 'done', args: { status: 'gave_up' } }] }, { timeBudgetMs: 500 }, { actMs: 200 });
  const started = performance.now();
  const result = await runAgent(deps);
  ledger.close();
  const dispatched = rec.calls.filter(c => c.startsWith('act')).length;
  assert.ok(dispatched <= 3, `${dispatched} actions dispatched for a 500 ms budget with 200 ms actions`);
  assert.equal(result.counts.micro_actions, dispatched, 'counted = dispatched');
  assert.equal(result.stop_reason, 'time_budget');
  assert.ok(performance.now() - started < 1200, 'the batch stopped at the deadline');
  const atomic = readRows<{ type: string; phase: string }>(ledgerPath(ledger.dir, 'actions')).rows.filter(r => r.type === 'atomic');
  assert.equal(atomic.filter(r => r.phase === 'dispatch').length, dispatched, 'one dispatch row per dispatched action');
  assert.equal(atomic.filter(r => r.phase === 'not_dispatched').length, 5 - dispatched, 'the tail is recorded as not dispatched');
});
