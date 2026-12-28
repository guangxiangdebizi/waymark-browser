import assert from 'node:assert/strict';
import test from 'node:test';
import { ARMS, armById, armViolations, validateArms, type ArmSpec } from '../arms.js';
import { LibraryView } from '../library.js';
import { presentResult, stripEstimates } from '../present.js';
import { executeTool } from '../toolExec.js';
import { exposedParams, promptHashes, SYSTEM_PROMPT, toolsFor } from '../tools.js';
import { call, execContext, recorder, recordingBackend } from './ablation_support.js';

test('the registry has the nine arms of the design and is valid', () => {
  assert.deepEqual(ARMS.map(arm => arm.id), ['R', 'L0', 'L1d', 'L1c', 'L1', 'D', 'L2s', 'L2', 'L3']);
  assert.deepEqual(validateArms(ARMS), []);
  const flags = (id: string) => { const { id: _id, description: _d, ...rest } = armById(id); return rest; };
  assert.deepEqual(flags('L1'), { ...flags('L0'), delta: true, conditionalRead: true });
  assert.deepEqual(flags('D'), { ...flags('L1'), directTarget: true });
  assert.deepEqual(flags('L2'), { ...flags('D'), batch: true, inlineExpect: true });
  assert.deepEqual(flags('L2s'), { ...flags('D'), inlineExpect: true });
  assert.deepEqual(flags('L3'), { ...flags('L2'), replay: true });
});

test('illegal combinations and duplicate arms are rejected', () => {
  const base = armById('L0');
  assert.match(armViolations({ ...base, replay: true, inlineExpect: true }).join(), /replay-needs-batch/);
  assert.match(armViolations({ ...base, replay: true, batch: true }).join(), /replay-needs-expect/);
  assert.match(armViolations({ ...armById('R'), delta: true }).join(), /delta-needs-compact/);
  assert.match(validateArms([...ARMS, { ...armById('L0'), id: 'L1' }]).join(), /duplicate arm id/);
  assert.match(validateArms([armById('L0'), { ...armById('L0'), id: 'R' }]).join(), /same mechanisms as L0/);
});

test('tool lists follow the flags; the planning prompt is shared; tool hashes differ per arm', () => {
  const params = (id: string, tool: string) => [...(exposedParams(armById(id), tool) ?? [])].sort();
  const names = (id: string) => toolsFor(armById(id)).map(tool => tool.name);
  assert.deepEqual(names('R'), ['snapshot', 'read', 'navigate', 'act', 'wait', 'done']);
  assert.deepEqual(names('L2'), ['snapshot', 'read', 'navigate', 'act', 'batch', 'wait', 'done']);
  assert.deepEqual(names('L3'), ['snapshot', 'read', 'navigate', 'act', 'batch', 'replay', 'wait', 'done']);
  assert.deepEqual(params('L0', 'snapshot'), []);
  assert.deepEqual(params('L1d', 'snapshot'), ['since']);
  assert.ok(!params('L1d', 'read').includes('ifNoneMatch'));
  assert.ok(params('L1c', 'read').includes('ifNoneMatch'));
  assert.ok(!params('L1c', 'snapshot').includes('since'));
  assert.ok(!params('L1', 'act').includes('role') && params('D', 'act').includes('role'));
  assert.ok(!params('D', 'act').includes('expect') && params('L2s', 'act').includes('expect'));
  assert.equal(exposedParams(armById('L2s'), 'batch'), undefined);
  for (const arm of ARMS) {
    const text = JSON.stringify(toolsFor(arm));
    if (!arm.delta) assert.ok(!text.includes('since'), `${arm.id} must not describe since`);
    if (!arm.conditionalRead) assert.ok(!text.includes('ifNoneMatch'), `${arm.id} must not describe ifNoneMatch`);
    if (!arm.inlineExpect) assert.ok(!text.includes('expect'), `${arm.id} must not describe expect`);
  }
  const hashes = ARMS.map(promptHashes);
  assert.equal(new Set(hashes.map(h => h.prompt_sha256)).size, 1);
  assert.equal(new Set(hashes.map(h => h.tools_sha256)).size, ARMS.length);
  assert.ok(!/\bsince\b|ifNoneMatch|batch|replay/.test(SYSTEM_PROMPT), 'the shared prompt names no arm mechanism');
});

const ctx = (arm: ArmSpec, rec = recorder(), library?: LibraryView) => execContext(arm, recordingBackend(rec), { library });

test('an arm cannot use a mechanism it lacks, even if the model sends the parameter', async () => {
  const rec = recorder();
  const directOnL1 = await executeTool(ctx(armById('L1'), rec), call('act', { kind: 'click', role: 'button', name: 'Go' }));
  assert.deepEqual([directOnL1.ok, directOnL1.errorCode, directOnL1.dispatched], [false, 'USAGE', 0]);
  const sinceOnL0 = await executeTool(ctx(armById('L0'), rec), call('snapshot', { since: 'last' }));
  assert.equal(sinceOnL0.errorCode, 'USAGE');
  const batchOnD = await executeTool(ctx(armById('D'), rec), call('batch', { steps: [{ kind: 'click', role: 'button', name: 'Go' }] }));
  assert.match(batchOnD.content, /Unknown tool/);
  const expectInStepOnL2 = await executeTool(ctx({ ...armById('L2'), inlineExpect: false }, rec), call('batch', { steps: [{ kind: 'click', role: 'button', name: 'Go', expect: { text: 'x' } }] }));
  assert.match(expectInStepOnL2.content, /step 0 does not take expect/);
  assert.deepEqual(rec.calls, [], 'nothing reached the browser');
});

test('counts: a five-step batch is one call and five atomic actions; observation follows the arm; estimates are stripped', async () => {
  const rec = recorder();
  const steps = [1, 2, 3, 4, 5].map(i => ({ kind: 'click', role: 'button', name: `B${i}` }));
  const batch = await executeTool(ctx(armById('L2'), rec), call('batch', { steps: [...steps.slice(0, 2), { kind: 'wait', ms: 1 }, ...steps.slice(2)] }));
  assert.deepEqual([batch.ok, batch.planned, batch.dispatched], [true, 5, 5], 'wait is not an atomic action');
  assert.ok(!batch.content.includes('tokensSavedEst'));
  assert.match(batch.content, /^\[UNTRUSTED_PAGE_CONTENT nonce=n0 origin=local-waymark\]/);
  const fill = await executeTool(ctx(armById('L0'), rec), call('act', { kind: 'fill', ref: 'e1', value: 'secret-typed-value' }));
  assert.equal(fill.dispatched, 1);
  assert.ok(!JSON.stringify(fill.argsSummary).includes('secret-typed-value'), 'typed values stay out of the ledger summary');
  await executeTool(ctx(armById('R'), rec), call('snapshot', {}));
  await executeTool(ctx(armById('L0'), rec), call('snapshot', {}));
  assert.deepEqual(rec.calls.slice(-2), ['fullAx', 'snapshot {}']);
  const done = await executeTool(ctx(armById('L0'), rec), call('done', { status: 'completed', answer: 'TRK-1' }));
  assert.deepEqual(done.done, { status: 'completed', answer: 'TRK-1' });
});

test('replay looks up the frozen library only; an unknown script is TARGET_NOT_FOUND and submits nothing', async () => {
  const rec = recorder();
  const library = new LibraryView({ path: 'x', sha256: 'y', file: { schema: 'wm-ablation-library/1', frozen_at: 'now', entries: [{ name: 'task-a', task_id: 'a', description: 'Do a', steps: [{ kind: 'click', role: 'button', name: 'Go' }, { kind: 'wait', ms: 10 }], captured_from: { run: 'r', cell: 'c', attempt_id: 'a1', verdict_id: 'v1' } }] } });
  const l3 = () => ctx(armById('L3'), rec, library);
  const list = await executeTool(l3(), call('replay', { action: 'list' }));
  assert.match(list.content, /"name": "task-a"/);
  assert.ok(!list.content.includes('"steps": ['), 'list shows names and descriptions, not steps');
  const missing = await executeTool(l3(), call('replay', { action: 'run', name: 'task-b' }));
  assert.deepEqual([missing.ok, missing.errorCode, missing.dispatched], [false, 'TARGET_NOT_FOUND', 0]);
  const run = await executeTool(l3(), call('replay', { action: 'run', name: 'task-a' }));
  assert.deepEqual([run.ok, run.dispatched], [true, 1], 'the wait step is not an atomic action');
  assert.deepEqual(rec.calls, ['act click', 'wait {"kind":"time","value":10}']);
});

test('estimate keys are recognised without catching ordinary words', () => {
  const cleaned = stripEstimates({ tokensSavedEst: 1, estTokens: 2, estimatedCost: 3, savedChars: 4, charsPerToken: 5, latest: 6, request: 7, nested: [{ tokensSavedEst: 1, ok: true }] });
  assert.deepEqual(cleaned, { latest: 6, request: 7, nested: [{ ok: true }] });
  assert.ok(!presentResult({ tokensSavedEst: 1200 }, 'n').includes('1200'));
});
