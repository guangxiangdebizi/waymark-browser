import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runAgent, type AgentDeps } from '../agent.js';
import { armById, type ArmSpec } from '../arms.js';
import type { ToolBackend } from '../backend.js';
import { ledgerPath, readRows, ShardLedger } from '../ledger.js';
import { LibraryView, type ScriptStep } from '../library.js';
import { ProviderMeter } from '../meter.js';
import { loadPriceTable } from '../prices.js';
import { ScriptedProvider, type ScriptedDecision } from '../providers/scripted.js';
import { FixturePolicy } from '../providers/scriptedPolicy.js';
import type { ModelProvider } from '../providers/types.js';
import { executeTool } from '../toolExec.js';
import { call, execContext, recorder, recordingBackend, TEST_ORIGIN, type FakePage, type Recorder } from './ablation_support.js';

/**
 * Review r6 §2.5 (one clock), §2.6 (one abort taxonomy, committed prefix never redone) and §3 (wait rows), through
 * the step executor and the agent loop with a recording backend; the real-browser cases are in
 * ablation_r6_browser.test.ts. Every test here was red on f023311.
 */

const prices = loadPriceTable(join(import.meta.dirname, '..', 'prices', 'scripted-test.json'));
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const freshPage = (): FakePage => ({ document: 'doc-1', pages: 0, downloads: 0, replaced: new Set() });

function library(steps: ScriptStep[], description = 'Do it'): LibraryView {
  return new LibraryView({ path: 'x', sha256: 'y', file: { schema: 'wm-ablation-library/1', frozen_at: 'now', entries: [{ name: 'task-a', task_id: 'a', description, steps, captured_from: { run: 'r', cell: 'c', attempt_id: 'a1', verdict_id: 'v1' } }] } });
}

function agentDeps(arm: ArmSpec, backend: ToolBackend, provider: ModelProvider, opts: { limits?: Partial<AgentDeps['limits']>; library?: LibraryView } = {}) {
  const ledger = new ShardLedger(mkdtempSync(join(tmpdir(), 'wm-abl-r6-runtime-')));
  const deps: AgentDeps = {
    arm, issue: { task_id: 't', intent: 'Do it', startUrl: `${TEST_ORIGIN}/`, allowedOrigins: [TEST_ORIGIN] }, provider, meter: new ProviderMeter(ledger, prices), ledger, backend, library: opts.library ?? library([]),
    limits: { maxTurns: 30, maxToolCalls: 30, maxMicroActions: 40, timeBudgetMs: 60_000, ...opts.limits }, retry: { maxRetries: 0, backoffMs: [0] }, sampling: {},
    attempt: { attempt_id: 'att', cell: 'cell' }
  };
  return { ledger, deps };
}

const scripted = (decide: (turn: number) => ScriptedDecision) => { let turn = 0; return new ScriptedProvider({ decide: () => decide(++turn) }); };
const rowsOf = <T = Record<string, unknown>>(ledger: ShardLedger, name: 'actions' | 'requests') => readRows<T>(ledgerPath(ledger.dir, name)).rows;

/** A step that is slow only for the button with this name (the other steps are instant). */
function slowFor(rec: Recorder, name: string, ms: number, page = freshPage()): ToolBackend {
  const backend = recordingBackend(rec, { page });
  const act = backend.act.bind(backend);
  return { ...backend, act: async input => { const out = await act(input); if (input.name === name) await sleep(ms); return out; } };
}

test('review r6 §2.5: a reply that arrives after the deadline keeps its cost and is not acted on (transport ignores the cancel)', async () => {
  const inner = scripted(() => ({ calls: [{ name: 'done', args: { status: 'completed', answer: 'too late' } }] }));
  // The transport does not honour the abort signal: the reply comes 120 ms into a 30 ms budget.
  const slow: ModelProvider = Object.assign(Object.create(Object.getPrototypeOf(inner)) as ModelProvider, inner, { send: async (wire: Parameters<ModelProvider['send']>[0]) => { await sleep(120); return inner.send(wire, new AbortController().signal); } });
  const rec = recorder();
  const { deps, ledger } = agentDeps(armById('L0'), recordingBackend(rec), slow, { limits: { timeBudgetMs: 30 } });
  const result = await runAgent(deps);
  ledger.close();
  assert.deepEqual([result.outcome, result.stop_reason, result.done_status, result.answer], ['budget_exhausted', 'time_budget', null, null], 'the late done is not adopted');
  const completed = rowsOf<{ phase: string; outcome: string; late: boolean; cost_status: string }>(ledger, 'requests').filter(r => r.phase === 'completed');
  assert.deepEqual(completed.map(r => [r.outcome, r.late, r.cost_status]), [['ok', true, 'priced']], 'its cost stays, marked late');
  assert.deepEqual(rowsOf<{ type: string }>(ledger, 'actions').filter(r => r.type === 'call'), [], 'no call of the late reply ran');
});

test('review r6 §2.5: the clock is read after the request is pre-registered: when it has run out nothing leaves and the row says not_sent', async () => {
  let transmitted = 0;
  const inner = scripted(() => ({ text: 'x' }));
  const counting: ModelProvider = Object.assign(Object.create(Object.getPrototypeOf(inner)) as ModelProvider, inner, { send: async (wire: Parameters<ModelProvider['send']>[0]) => { transmitted++; return inner.send(wire, new AbortController().signal); } });
  const ledger = new ShardLedger(mkdtempSync(join(tmpdir(), 'wm-abl-r6-presend-')));
  const meter = new ProviderMeter(ledger, prices);
  const ranOut = { signal: AbortSignal.abort(), expired: () => true };
  await assert.rejects(meter.send(counting, { system: 's', transcript: [{ role: 'user', content: 'x' }], tools: [], sampling: {} }, { attempt_id: 'att', cell: 'cell', turn: 1, retry: 0, parent: null }, ranOut));
  ledger.close();
  assert.equal(transmitted, 0, 'the transport was called');
  const rows = rowsOf<{ phase: string; outcome?: string; cost_status?: string }>(ledger, 'requests');
  assert.deepEqual(rows.map(r => [r.phase, r.outcome ?? null, r.cost_status ?? null]), [['sent', null, null], ['completed', 'not_sent', 'not_sent']]);
});

test('review r6 §2.5: a step that ends after the deadline is late: its result is not adopted, the call and the attempt stop', async () => {
  const rec = recorder();
  const steps = [{ kind: 'click', role: 'button', name: 'Fast' }, { kind: 'click', role: 'button', name: 'Slow' }];
  const { deps, ledger } = agentDeps(armById('L2'), slowFor(rec, 'Slow', 200), scripted(turn => turn === 1 ? { calls: [{ name: 'batch', args: { steps } }] } : { calls: [{ name: 'done', args: { status: 'completed' } }] }), { limits: { timeBudgetMs: 100 } });
  const result = await runAgent(deps);
  ledger.close();
  assert.deepEqual([result.outcome, result.stop_reason, result.done_status], ['budget_exhausted', 'time_budget', null]);
  const results = rowsOf<{ type: string; phase: string; step: number; code: string | null; late?: boolean; continued: boolean }>(ledger, 'actions').filter(r => r.type === 'atomic' && r.phase === 'result');
  assert.deepEqual(results.map(r => [r.step, r.code, r.late ?? false, r.continued]), [[0, null, false, true], [1, 'DEADLINE', true, false]]);
  const calls = rowsOf<{ type: string; ok: boolean; error_code: string | null }>(ledger, 'actions').filter(r => r.type === 'call');
  assert.deepEqual(calls.map(r => [r.ok, r.error_code]), [[false, 'DEADLINE']], 'the batch is not reported as done, and no later call ran');
});

test('review r6 §2.6: a download ends the call the same way in a single act, a batch and a replay script (suffix zero dispatches)', async () => {
  const onAct = (input: Record<string, unknown>, page: FakePage) => { if (input.name === 'Get file') { page.downloads++; return { outcome: 'download', downloadId: '1' }; } };
  const download = { kind: 'click', role: 'link', name: 'Get file' }, next = { kind: 'click', role: 'button', name: 'Next' };
  const single = recorder(), batch = recorder(), replay = recorder();
  const a = await executeTool(execContext(armById('D'), recordingBackend(single, { onAct })), call('act', download));
  const b = await executeTool(execContext(armById('L2'), recordingBackend(batch, { onAct })), call('batch', { steps: [download, next] }));
  const c = await executeTool(execContext(armById('L3'), recordingBackend(replay, { onAct }), { library: library([download, next]) }), call('replay', { action: 'run', name: 'task-a' }));
  for (const [out, rec, n] of [[a, single, 1], [b, batch, 2], [c, replay, 2]] as const) {
    assert.deepEqual([out.ok, out.errorCode, out.dispatched], [false, 'ABORT_DOWNLOAD', 1]);
    assert.deepEqual(rec.calls, ['act click'], 'nothing after the download reached the browser');
    assert.deepEqual(out.outcomes.map(o => [o.dispatched, o.code ?? null]), [[true, 'ABORT_DOWNLOAD'], ...(n === 2 ? [[false, 'STOPPED']] : [])]);
  }
});

test('review r6 §2.6: a step that opens another page ends the call; the rest is not dispatched', async () => {
  const rec = recorder();
  const onAct = (input: Record<string, unknown>, page: FakePage) => { if (input.name === 'Open') page.pages++; };
  const out = await executeTool(execContext(armById('L2'), recordingBackend(rec, { onAct })), call('batch', { steps: [{ kind: 'click', role: 'button', name: 'Open' }, { kind: 'click', role: 'button', name: 'Pay' }] }));
  assert.deepEqual([out.ok, out.errorCode, out.dispatched], [false, 'ABORT_NEW_PAGE', 1]);
  assert.deepEqual(rec.calls, ['act click']);
});

test('review r6 §2.6: a ref is acted on only while it names the node it named when the call began', async () => {
  // New document after step 0: the old ref of step 1 is not dispatched.
  const nav = recorder();
  const navigated = (input: Record<string, unknown>, page: FakePage) => { if ((input.fields as Array<{ ref: string }> | undefined)?.[0]?.ref === 'e1' || input.ref === 'e1') page.document = 'doc-2'; };
  const out = await executeTool(execContext(armById('L2'), recordingBackend(nav, { onAct: navigated })), call('batch', { steps: [{ kind: 'click', ref: 'e1' }, { kind: 'click', ref: 'e2' }] }));
  assert.deepEqual([out.ok, out.errorCode, out.dispatched], [false, 'ABORT_STALE_TARGET', 1]);
  assert.deepEqual(out.outcomes.map(o => [o.dispatched, o.code ?? null]), [[true, null], [false, 'ABORT_STALE_TARGET']]);
  // Same document, but the node behind e2 was replaced by a re-render.
  const swap = recorder();
  const replaced = (input: Record<string, unknown>, page: FakePage) => { if (input.ref === 'e1') page.replaced.add('e2'); };
  const out2 = await executeTool(execContext(armById('L2'), recordingBackend(swap, { onAct: replaced })), call('batch', { steps: [{ kind: 'click', ref: 'e1' }, { kind: 'click', ref: 'e2' }, { kind: 'click', role: 'button', name: 'Direct' }] }));
  assert.deepEqual([out2.errorCode, out2.dispatched, swap.calls], ['ABORT_STALE_TARGET', 1, ['act click']]);
  // An untargeted key press goes only into the document the call expects: after its own navigate step, yes.
  const keys = recorder();
  const page = freshPage();
  const viaLink = (input: Record<string, unknown>, p: FakePage) => { if (input.name === 'Next page') p.document = 'doc-2'; };
  const unplanned = await executeTool(execContext(armById('L2'), recordingBackend(keys, { onAct: viaLink, page })), call('batch', { steps: [{ kind: 'click', role: 'link', name: 'Next page' }, { kind: 'press', key: 'Enter' }] }));
  assert.deepEqual([unplanned.errorCode, unplanned.dispatched], ['ABORT_STALE_TARGET', 1]);
  const after = freshPage(), planned = recordingBackend(recorder(), { page: after });
  const nav2 = { ...planned, navigate: async (url: string) => { after.document = 'doc-3'; return { url, title: 'Y' }; } };
  const ok = await executeTool(execContext(armById('L2'), nav2), call('batch', { steps: [{ kind: 'navigate', url: `${TEST_ORIGIN}/y` }, { kind: 'press', key: 'Enter' }] }));
  assert.deepEqual([ok.ok, ok.dispatched], [true, 2]);
});

test('review r6 §2.6: a replay script runs at most once per attempt; a second run is refused before the browser', async () => {
  const rec = recorder();
  const c = execContext(armById('L3'), recordingBackend(rec), { library: library([{ kind: 'click', role: 'button', name: 'Submit' }]) });
  const first = await executeTool(c, call('replay', { action: 'run', name: 'task-a' }));
  const second = await executeTool(c, call('replay', { action: 'run', name: 'task-a' }));
  assert.deepEqual([first.ok, first.dispatched], [true, 1]);
  assert.deepEqual([second.ok, second.errorCode, second.refused, second.dispatched], [false, 'REPLAY_ALREADY_RUN', true, 0]);
  assert.deepEqual(rec.calls, ['act click']);
});

test('review r6 §2.6: when a script fails its last check, the L3 fallback goes on after the committed steps: one submission', async () => {
  const submit = { kind: 'click', role: 'button', name: 'Submit for approval', expect: { text: 'Submitted as request' } };
  const script: ScriptStep[] = [
    { kind: 'fill', role: 'textbox', name: 'Full name', value: 'Ada Quist' }, { kind: 'fill', role: 'textbox', name: 'Work email', value: 'ada.quist@example.test' },
    { kind: 'click', role: 'radio', name: 'Finance' }, { kind: 'fill', role: 'textbox', name: 'Start date', value: '2027-01-11' },
    { kind: 'fill', role: 'checkbox', name: 'I confirm these details are correct', value: 'true' }, submit
  ];
  const rec = recorder();
  const policy = new FixturePolicy(armById('L3'), 'form-onboarding', 'correct');
  const { deps, ledger } = agentDeps(armById('L3'), recordingBackend(rec, { expectPassed: false }), new ScriptedProvider(policy), { library: library(script) });
  const result = await runAgent(deps);
  ledger.close();
  const submits = rec.acts.filter(input => input.name === 'Submit for approval');
  assert.equal(submits.length, 1, `the submit click was dispatched ${submits.length} times`);
  assert.equal(rec.acts.length, script.length, 'no step of the committed prefix was sent again');
  assert.equal(result.outcome, 'done');
});

test('review r6 §3: a wait step and the wait tool are one wait row each: asked, waited, cut by the deadline', async () => {
  const rec = recorder();
  const { deps, ledger } = agentDeps(armById('L2'), recordingBackend(rec), scripted(turn => turn === 1
    ? { calls: [{ name: 'batch', args: { steps: [{ kind: 'click', role: 'button', name: 'A' }, { kind: 'wait', ms: 20 }, { kind: 'click', role: 'button', name: 'B' }] } }] }
    : turn === 2 ? { calls: [{ name: 'wait', args: { ms: 5000 } }] } : { calls: [{ name: 'done', args: { status: 'completed' } }] }), { limits: { timeBudgetMs: 400 } });
  const backend = deps.backend, wait = backend.wait.bind(backend);
  deps.backend = { ...backend, wait: async spec => { if (spec.kind === 'time') await sleep(Number(spec.value)); return wait(spec); } };
  const result = await runAgent(deps);
  ledger.close();
  const waits = rowsOf<{ type: string; step: number | null; requested_ms: number; actual_ms: number; cancelled: boolean; code: string | null }>(ledger, 'actions').filter(r => r.type === 'wait');
  assert.equal(waits.length, 2, JSON.stringify(waits));
  assert.deepEqual([waits[0].step, waits[0].requested_ms, waits[0].cancelled, waits[0].code], [1, 20, false, null]);
  assert.ok(waits[0].actual_ms >= 15 && waits[0].actual_ms < 200, `actual ${waits[0].actual_ms}`);
  assert.deepEqual([waits[1].step, waits[1].requested_ms, waits[1].cancelled], [null, 5000, true]);
  assert.ok(waits[1].actual_ms < 1000, `the wait tool was cut at the deadline (${waits[1].actual_ms} ms)`);
  assert.equal(result.stop_reason, 'time_budget');
  const atomic = rowsOf<{ type: string; kind: string }>(ledger, 'actions').filter(r => r.type === 'atomic');
  assert.ok(atomic.every(r => r.kind !== 'wait'), 'a wait is not an atomic action row');
});
