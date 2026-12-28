import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { after, before } from 'node:test';
import { runAs, type Actor } from '../src/audit/Actor.js';
import type { BatchResult, BatchStep } from '../src/browser/Batch.js';
import { HumanPacing, NoPacing, seededRandom, type PacingContext, type PacingModel } from '../src/browser/Pacing.js';
import type { RuntimeState } from '../src/browser/session/RuntimeState.js';
import { withCallSignal } from '../src/core/callSignal.js';
import { WaymarkError } from '../src/errors.js';
import { perceptionHarness, type PerceptionHarness } from './fixtures/perception.js';

let h: PerceptionHarness, state: RuntimeState, page: number;
before(async () => {
  h = await perceptionHarness({ '/page': '<title>Page</title><body><button id="b" onclick="window.n = (window.n || 0) + 1">Go</button></body>' });
  state = (h.runtime as unknown as { s: RuntimeState }).s;
  page = (await h.open('/page')).id;
});
after(async () => { await h.close(); });
const STEPS: BatchStep[] = [{ kind: 'read' }, { kind: 'read' }, { kind: 'wait_jitter' }, { kind: 'read' }, { kind: 'read' }];
const batch = (steps: BatchStep[], session = 'one') => runAs({ agent: 'reader', source: 'declared', transport: 'mcp-http', session } as Actor, () => h.runtime.batch({ page, steps })) as Promise<BatchResult>;
const sampled = (result: BatchResult) => result.steps.map(step => step.jitterMs);
async function pacedBy<T>(pacing: PacingModel, work: () => Promise<T>): Promise<T> {
  const own = state.pacing;
  state.pacing = pacing;
  try { return await work(); } finally { state.pacing = own; }
}

test('#153: a zero pacing provider leaves a batch without pauses; waits the caller asked for stay', async () => {
  await pacedBy(new NoPacing(), async () => {
    const quiet = await batch(STEPS);
    assert.equal(quiet.ok, true);
    assert.deepEqual(quiet.pauses, { sampledMs: 0, sleptMs: 0 });
    const start = Date.now(), asked = await batch([{ kind: 'wait', ms: 300 }, { kind: 'wait_jitter', ms: 200 }, { kind: 'hover', selector: '#b', expect: { text: 'never there', timeoutMs: 300 } }]);
    assert.ok(Date.now() - start >= 790, 'wait, wait_jitter with ms and expect keep their time');
    assert.deepEqual([asked.pauses, asked.steps[1].jitterMs, asked.steps[2].ok], [{ sampledMs: 0, sleptMs: 0 }, 200, false]);
  });
});

test('#153: the pacing slot is asked for each pause by kind and place, and its answer is what is slept', async () => {
  const asked: PacingContext[] = [];
  const result = await pacedBy({ manifest: new NoPacing().manifest, delay: context => { asked.push(context); return 60; }, invoke: async () => 0 }, () => batch(STEPS, 'asked'));
  assert.deepEqual(asked.map(({ kind, index, block }) => [kind, index, block]), [['batch-step', 1, 1], ['requested-wait', 2, 1], ['batch-step', 4, 1]]);
  assert.deepEqual(sampled(result), [undefined, 60, 60, undefined, 60]);
  assert.equal(result.pauses.sampledMs, 180);
  assert.ok(result.steps.filter(step => step.jitterMs).every(step => step.sleptMs! >= 55), JSON.stringify(result.steps));
  assert.equal(result.pauses.sleptMs, result.steps.reduce((sum, step) => sum + (step.sleptMs ?? 0), 0));
});

test('#153: the same seed gives the same pauses in the same places of two runs', async () => {
  const run = (session: string, seed: string) => pacedBy(new HumanPacing({ seed }), async () => [...sampled(await batch(STEPS, session)), ...sampled(await batch(STEPS, session))]);
  const first = await run('run-a', 'x'), again = await run('run-b', 'x'), other = await run('run-c', 'y');
  assert.deepEqual(again, first);
  assert.notDeepEqual(other, first);
  assert.notDeepEqual(first.slice(5), first.slice(0, 5), 'the second batch has pauses of its own');
});

test('#153: a seeded draw depends on its place, not on what was drawn before; the defaults are as they were', () => {
  const at = (block: number, index: number): PacingContext => ({ kind: 'batch-step', block, index, sinceObservedMs: 0, shownLines: 0, commit: false });
  const one = new HumanPacing({ seed: 7 }), two = new HumanPacing({ seed: 7 });
  const forward = [1, 2, 3, 4].map(index => one.delay(at(1, index)));
  assert.deepEqual([4, 3, 2, 1].map(index => two.delay(at(1, index))).reverse(), forward);
  const numbers = Array.from({ length: 5000 }, (_, i) => seededRandom('s').at(String(i))());
  assert.ok(numbers.every(n => n >= 0 && n < 1) && Math.abs(numbers.reduce((a, b) => a + b) / 5000 - 0.5) < 0.02);
  const chance = new HumanPacing(), drawn = Array.from({ length: 2001 }, () => chance.delay({ ...at(1, 1), sinceObservedMs: 6000 })).sort((a, b) => a - b);
  assert.ok(drawn[0] >= 110 && drawn[2000] <= 680 && drawn[1000] > 215 && drawn[1000] < 265, `median ${drawn[1000]}`);
});

test('#153: a cancelled batch does not sleep out its pause', async () => {
  const cancel = new AbortController(), start = Date.now();
  setTimeout(() => cancel.abort(new WaymarkError('USER_ABORTED', 'stopped')), 300);
  await pacedBy({ manifest: new NoPacing().manifest, delay: () => 5000, invoke: async () => 0 }, () => assert.rejects(withCallSignal(cancel.signal, () => batch([{ kind: 'read' }, { kind: 'read' }])), { code: 'USER_ABORTED' }));
  assert.ok(Date.now() - start < 1500);
});

test('#153: Batch.ts draws nothing itself', () => {
  assert.doesNotMatch(readFileSync(new URL('../src/browser/Batch.ts', import.meta.url), 'utf8'), /Math\.random/);
});
