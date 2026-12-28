import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { sha256 } from '../canonical.js';
import { BridgeError, WorkArenaEpisode, type BridgeAction, type StepReceipt, type WorkArenaBridge } from '../workarena/contract.js';
import { curriculumProblems, loadCurriculum, parseCurriculum, type CurriculumMeta, type CurriculumRow } from '../workarena/curriculum.js';
import { l1Draws, legacyRandint, MT19937 } from '../workarena/legacyRandom.js';

/**
 * WorkArena offline half (review r6 §7.1): the exported L1 curriculum (33 × 10, meta_seed 42, 15 steps, single tab),
 * an independent recomputation of its seeds, and the bridge contract against a fake environment (no instance).
 */

const dir = new URL('../workarena/', import.meta.url);
const jsonl = readFileSync(new URL('l1-curriculum.v1.jsonl', dir));
const metaText = readFileSync(new URL('l1-curriculum.v1.meta.json', dir), 'utf8');
const rows = () => jsonl.toString('utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as CurriculumRow);
const meta = () => JSON.parse(metaText) as CurriculumMeta;

test('curriculum: 33 types × 10 positions, orders 0..329, 15 steps, single tab, digest equal to the meta', () => {
  const c = loadCurriculum();
  assert.equal(c.rows.length, 330);
  assert.equal(c.taskTypes.length, 33);
  assert.equal(c.meta.unique_seed_values, 273, 'review r6 §7.1: 330 draws, 273 distinct values');
  assert.equal(c.meta.unique_task_seed_pairs, 330, 'no type repeats a seed in this curriculum (occurrence is 0 throughout)');
  assert.ok(c.rows.every((r, i) => r.order === i && r.max_steps === 15 && r.multi_tab === false && r.occurrence === 0));
  assert.equal(c.sha256, c.meta.curriculum_sha256);
  assert.equal(sha256(jsonl), 'e38154aec483f6bd6695b974d46035ff543c02cf5c864a84122ff87fcc6586a2');
  assert.equal(c.meta.derivation, 'imported the pinned packages and called the official functions; no instance, no network');
  assert.equal(Object.keys(c.meta.categories).length, 33);
  assert.equal(330 * 6 * 3 * 2, 11_880, 'main design: 11,880 WorkArena cells (not cells run)');
});

test('curriculum: seeds recomputed independently (MT19937 + legacy masked randint), first group 102,435,860,…', () => {
  const rng = new MT19937(5489);
  assert.equal(rng.nextUint32(), 3499211612, 'MT19937 reference: first output for the default seed 5489');
  assert.deepEqual(legacyRandint(new MT19937(42), 0, 1000, 10), [102, 435, 860, 270, 106, 71, 700, 20, 614, 121]);
  const draws = l1Draws(42, 33, 10);
  assert.deepEqual(draws.flat(), loadCurriculum().rows.map(r => r.official_seed), 'the exported seeds are RandomState(42).randint(0,1000,10) per type, in type order');
  assert.equal(new Set(draws.flat()).size, 273);
});

test('curriculum: seedMapping is a table lookup; position is never the seed; out-of-range and unknown types refused', () => {
  const c = loadCurriculum();
  const first = c.taskTypes[0];
  assert.deepEqual(c.seedMapping(first, 0), { position: 0, official_seed: 102, order: 0, occurrence: 0, max_steps: 15 });
  assert.equal(c.seedMapping(first, 3).official_seed, 270);
  assert.notEqual(c.seedMapping(first, 3).official_seed, 3);
  assert.throws(() => c.seedMapping(first, 10), /outside 0..9/);
  assert.throws(() => c.seedMapping(first, -1), /outside/);
  assert.throws(() => c.seedMapping(first, 1.5), /outside/);
  assert.throws(() => c.seedMapping('workarena.servicenow.order-ipad', 0), /not a task type/);
});

test('curriculum: a re-export is byte-identical; every kind of tampering is refused', () => {
  assert.equal(parseCurriculum(jsonl, metaText).sha256, sha256(jsonl));
  const write = (rs: CurriculumRow[]) => Buffer.from(rs.map(r => JSON.stringify(r)).join('\n') + '\n');
  const problems = (rs: CurriculumRow[], m = meta(), recomputeSha = true) => { const bytes = write(rs); return curriculumProblems(rs, { ...m, curriculum_sha256: recomputeSha ? sha256(bytes) : m.curriculum_sha256 }, sha256(bytes)); };
  assert.deepEqual(problems(rows()), []);
  const edited = Buffer.from(jsonl.toString('utf8').replace('"official_seed":102,', '"official_seed":103,'));
  assert.throws(() => parseCurriculum(edited, metaText), /SHA-256/);
  const missing = rows().filter((r, i) => i !== 5);
  assert.ok(problems(missing).some(p => /position 6, expected 5|rows for/.test(p)), 'missing position');
  const twice = rows(); twice[5] = { ...twice[5], position: 4, official_seed: 999 };
  assert.ok(problems(twice).some(p => /appears twice \(seed 106 and 999\)/.test(p)), 'same position, other value');
  const wrongType = rows(); wrongType[0] = { ...wrongType[0], task_id: 'workarena.servicenow.not-a-task' };
  assert.ok(problems(wrongType).some(p => /task types/.test(p)));
  const order = rows(); [order[1], order[2]] = [order[2], order[1]];
  assert.ok(problems(order).some(p => /order/.test(p)));
  const steps = rows(); steps[7] = { ...steps[7], max_steps: 30 };
  assert.ok(problems(steps).some(p => /max_steps/.test(p)));
  const range = rows(); range[0] = { ...range[0], official_seed: 1000 };
  assert.ok(problems(range).some(p => /official_seed 1000/.test(p)));
  // Occurrence: a constructed repeat of (type, seed) must count up, as the exporter does.
  const repeat = rows(); repeat[1] = { ...repeat[1], official_seed: repeat[0].official_seed };
  const m = { ...meta(), unique_task_seed_pairs: 329, unique_seed_values: new Set(repeat.map(r => r.official_seed)).size };
  assert.ok(problems(repeat, m).some(p => /row 1: occurrence 0, expected 1/.test(p)));
  repeat[1] = { ...repeat[1], occurrence: 1 };
  assert.deepEqual(problems(repeat, m), [], 'a repeated seed is kept with occurrence 1');
  assert.ok(problems(rows(), { ...meta(), sources: { ...meta().sources, 'browsergym-workarena': { ...meta().sources['browsergym-workarena'], commit: 'f'.repeat(40) } } }).some(p => /e885130/.test(p)));
});

// ---------------------------------------------------------------------------------------------------------------
// The bridge contract against a fake environment (BrowserGym order: pre_step -> action -> post_step(validate) -> obs)

interface FakeEnv { resets: number; steps: number; closes: number; finishes: number; pages: number; seen: Map<string, StepReceipt>; log: string[] }

function fakeBridge(opts: { terminateOn?: string; maxSteps?: number; teardown?: boolean; flakyOnce?: boolean; newPageOn?: string } = {}): WorkArenaBridge & { env: FakeEnv } {
  const env: FakeEnv = { resets: 0, steps: 0, closes: 0, finishes: 0, pages: 1, seen: new Map(), log: [] };
  let maxSteps = 15, ended = false, flaky = opts.flakyOnce ?? false;
  return {
    env,
    async reset(p) { env.resets++; maxSteps = p.max_steps; env.log.push(`reset ${p.task_id} seed=${p.official_seed}`); return { episode_id: 'ep1', page_handle: 'page-1', goal: 'Sort the incident list by number', witness_ref: 'w1' }; },
    async observe() { return { public_observation: 'tree', observation_id: 'o' }; },
    async step(p) {
      const prior = env.seen.get(p.op_id);
      if (prior) return { receipt: prior, public_feedback: 'resend' };
      if (ended) throw new BridgeError('ENDED', false, false, 'episode ended');
      env.steps++;
      const label = p.action.kind === 'message' ? `message:${p.action.text}` : `${p.action.step.kind}:${p.action.step.value ?? p.action.step.url ?? p.action.step.ms ?? ''}`;
      env.log.push(`step ${env.steps} ${label}`);
      if (opts.newPageOn === label) env.pages = 2;
      const terminated = opts.terminateOn === label, truncated = !terminated && env.steps >= maxSteps;
      if (terminated || truncated) ended = true;
      const receipt: StepReceipt = { seq: p.seq, op_id: p.op_id, dispatched: true, action: 'ok', assertion: 'none', env_step: env.steps, terminated, truncated, code: null, pages: env.pages };
      env.seen.set(p.op_id, receipt);
      if (flaky) { flaky = false; throw new BridgeError('TRANSPORT', true, true, 'connection lost after the step was sent'); }
      return { receipt, public_feedback: 'ok' };
    },
    async finish() { env.finishes++; return { restricted_score_ref: 'score-ref', environment_index_ref: 'env-ref' }; },
    async close() { env.closes++; return { teardown_ok: opts.teardown ?? true, cleanup_witness_ref: 'clean' }; }
  };
}

const click = (n: number): BridgeAction => ({ kind: 'step', step: { kind: 'click', target: { ref: `e${n}` }, value: undefined } });
const fill = (v: string): BridgeAction => ({ kind: 'step', step: { kind: 'fill', target: { ref: 'e1' }, value: v } });
const tenant = () => { const t = { quarantined: null as string | null, quarantine(r: string) { t.quarantined ??= r; } }; return t; };
const TASK = 'workarena.servicenow.sort-incident-list';

async function episode(bridge: WorkArenaBridge, maxAtomic = 80) {
  const t = tenant();
  const e = new WorkArenaEpisode(bridge, loadCurriculum(), { attempt_id: 'a1', epoch: 1, max_atomic: maxAtomic }, t);
  return { e, t };
}

test('contract: one reset with the official seed; reads cost no environment step; after step 14 a two-step batch is refused whole, one step runs as step 15', async () => {
  const bridge = fakeBridge();
  const { e } = await episode(bridge);
  const started = await e.start(TASK, 2);
  assert.equal(started.official_seed, loadCurriculum().seedMapping(TASK, 2).official_seed);
  assert.deepEqual(bridge.env.log, [`reset ${TASK} seed=${started.official_seed}`]);
  await assert.rejects(e.start(TASK, 2), /once/);
  await e.observe('snapshot'); await e.observe('read');
  e.refuse();
  assert.equal(e.counters.env_steps, 0);
  for (let i = 0; i < 14; i++) assert.equal((await e.run([click(i)])).dispatched, 1);
  assert.equal(e.envStepsLeft(), 1);
  const batch = await e.run([click(20), click(21)]);
  assert.match(batch.refused!, /needs 2 environment step\(s\).*1 and/);
  assert.equal(batch.dispatched, 0);
  assert.equal(bridge.env.steps, 14, 'nothing of the refused batch reached the environment');
  const last = await e.run([click(22)]);
  assert.equal(last.dispatched, 1);
  assert.equal(last.receipts[0].truncated, true, 'the environment truncates at its own 15th step');
  const after = await e.run([{ kind: 'message', text: 'done', infeasible: false }]);
  assert.match(after.refused!, /ended the episode \(truncated\)/, 'no answer is fabricated after the environment ended');
  assert.deepEqual(e.counters, { env_steps: 15, atomic: 15, explicit_waits: 0, messages: 0, observations: 2, refused_calls: 3, resends: 0 });
});

test('contract: a batch whose first step terminates dispatches nothing after it; waits and the answer message are environment steps, not atomic actions', async () => {
  const bridge = fakeBridge({ terminateOn: 'fill:ok' });
  const { e } = await episode(bridge);
  await e.start(TASK, 0);
  const r1 = await e.run([{ kind: 'step', step: { kind: 'wait', ms: 100 } }, { kind: 'message', text: 'working', infeasible: false }]);
  assert.equal(r1.dispatched, 2);
  const r2 = await e.run([fill('ok'), click(1), click(2)]);
  assert.equal(r2.dispatched, 1);
  assert.deepEqual(r2.receipts.map(r => r.action), ['ok', 'not_dispatched', 'not_dispatched']);
  assert.equal(r2.stopped, 'terminated');
  assert.equal(bridge.env.steps, 3);
  assert.deepEqual([e.counters.env_steps, e.counters.atomic, e.counters.explicit_waits, e.counters.messages], [3, 1, 1, 1]);
});

test('contract: an uncertain transport failure resends the same op_id and the environment does not step twice', async () => {
  const bridge = fakeBridge({ flakyOnce: true });
  const { e } = await episode(bridge);
  await e.start(TASK, 0);
  const r = await e.run([click(1)]);
  assert.equal(r.dispatched, 1);
  assert.equal(bridge.env.steps, 1, 'one environment step for one op_id');
  assert.equal(e.counters.env_steps, 1);
  assert.equal(e.counters.resends, 1);
});

test('contract: a second task page stops the call; the atomic budget is checked as well as the step limit', async () => {
  const bridge = fakeBridge({ newPageOn: 'click:' });
  const { e } = await episode(bridge, 2);
  await e.start(TASK, 0);
  const r = await e.run([click(1), fill('x')]);
  assert.equal(r.stopped, 'ABORT_NEW_PAGE');
  assert.equal(r.dispatched, 1);
  const over = await e.run([fill('a'), fill('b')]);
  assert.match(over.refused!, /2 atomic action\(s\); \d+ and 1 left/);
});

test('contract: finish once, close once whatever happened; an unconfirmed teardown quarantines the tenant', async () => {
  const bridge = fakeBridge({ teardown: false });
  const { e, t } = await episode(bridge);
  await e.start(TASK, 0);
  const [f1, f2] = await Promise.all([e.finish('done'), e.finish('done')]);
  assert.deepEqual(f1, f2);
  assert.equal(bridge.env.finishes, 1);
  await e.close(); await e.close();
  assert.equal(bridge.env.closes, 1);
  assert.match(t.quarantined!, /teardown of ep1 not confirmed/);
  await assert.rejects(e.run([click(1)]), /closed/);
  const next = new WorkArenaEpisode(fakeBridge(), loadCurriculum(), { attempt_id: 'a2', epoch: 1, max_atomic: 80 }, t);
  await assert.rejects(next.start(TASK, 0), /quarantined/, 'no new episode (and no re-run of the cell) before the reset is confirmed');
});
