import assert from 'node:assert/strict';
import test from 'node:test';
import { armById } from '../arms.js';
import type { StepOutcome } from '../stepRunner.js';
import { executeTool } from '../toolExec.js';
import { call, execContext, recorder, recordingBackend, type FakePage } from './ablation_support.js';

/**
 * Review r7 §2.4 (中止事件落在步间): an abort event (a new page, a download) that lands between two steps, after the
 * first step's end state was read, used to be taken as the second step's baseline and swallowed; and a deadline that
 * passed while the dispatch row was being persisted still let the backend be called. Events are now latched per call
 * (baseline: the call's start), and the clock is read again after the pre-registration, before the real dispatch.
 * Each test was red on d437292.
 */

const page = (): FakePage => ({ document: 'doc-1', pages: 0, downloads: 0, replaced: new Set() });
const steps = [{ kind: 'click', role: 'button', name: 'First' }, { kind: 'click', role: 'button', name: 'Second' }];

for (const [what, bump, code] of [['new page', (p: FakePage) => { p.pages++; }, 'ABORT_NEW_PAGE'], ['download', (p: FakePage) => { p.downloads++; }, 'ABORT_DOWNLOAD']] as const) {
  test(`review r7 §2.4 abort between steps (${what}): an event after the first step's end state was read stops the call`, async () => {
    const rec = recorder(), fake = page();
    const ctx = execContext(armById('L2'), recordingBackend(rec, { page: fake }));
    const finished = ctx.sink.finished.bind(ctx.sink);
    // The event lands while the first step's result row is being written: after its end state was read.
    ctx.sink.finished = (o: StepOutcome, s) => { if (o.step === 0) bump(fake); finished(o, s); };
    const out = await executeTool(ctx, call('batch', { steps }));
    assert.deepEqual(rec.calls, ['act click'], `d437292: the second step was dispatched after the ${what}`);
    assert.deepEqual([out.ok, out.errorCode, out.dispatched], [false, code, 1]);
  });
}

test('review r7 §2.4 (table 3 opportunities): reads at offsets 0 -> 4 -> 0 of one document keep a baseline per range', async () => {
  const backend = recordingBackend(recorder());
  backend.read = async o => ({ text: `range ${o.offset ?? 0}`, hash: `h-${o.offset ?? 0}`, unchanged: false });
  const ctx = execContext(armById('L1c'), backend);
  const notes = [];
  for (const offset of [0, 4, 0]) notes.push((await executeTool(ctx, call('read', { offset }))).observation!);
  assert.deepEqual(notes.map(n => [n.eligible, n.would_mode]), [[false, 'full'], [false, 'full'], [true, 'unchanged']], 'd437292: the third read was recorded eligible=false, would_mode=full');
});

test('review r7 §2.4 dispatch clock: a deadline that passes while the dispatch row is persisted keeps the step from the backend', async () => {
  const rec = recorder();
  const ctx = execContext(armById('L2'), recordingBackend(rec), { deadlineMs: 40 });
  const dispatching = ctx.sink.dispatching.bind(ctx.sink);
  ctx.sink.dispatching = (i, s, o) => { dispatching(i, s, o); const until = performance.now() + 80; while (performance.now() < until) { /* a slow durable write */ } };
  const out = await executeTool(ctx, call('batch', { steps }));
  assert.deepEqual(rec.calls, [], 'd437292: the backend was called once after the deadline had passed');
  assert.equal(out.errorCode, 'DEADLINE');
  assert.deepEqual(out.outcomes.map(o => [o.step, o.action, o.code ?? null]), [[0, 'not_dispatched', 'DEADLINE'], [1, 'not_dispatched', 'STOPPED']], 'the reserved step is recorded as never sent');
});
