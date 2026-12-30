import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { tablesFromRun } from '../analysis/cli.js';
import { buildFacts, type FactSet } from '../analysis/facts.js';
import { pairCells } from '../analysis/pairing.js';
import { recheckTables } from '../analysis/recheck.js';
import { analysisSha, bindAnalysis, draftSpec, validateSpec, type AnalysisSpec, type Contrast } from '../analysis/spec.js';
import { sha256 } from '../canonical.js';
import { PROTOCOL_ID, PROTOCOL_SHA256 } from '../protocol.js';
import { contrastRows, table2, table3, table4, totalRatio, TABLE3_METRICS, type FamilyInput } from '../analysis/tables.js';
import { loadRunConfig } from '../config.js';
import { writePlan } from '../plan.js';
import { runWorker } from '../session.js';
import { summarizeRun } from '../summarize.js';
import type { VerifiedDataset } from '../verifyLedger.js';

/**
 * Paired fact layer and tables 2-4 (review r6 §7.2, §7.3). The acceptance vectors are SYNTHETIC datasets small enough
 * to compute by hand (the derivation is next to each assertion); one test builds the tables from a real self-test run
 * and checks them with the independent re-check.
 */

const U = 1_000_000_000n; // one currency unit in nano
// Review r8 §2: the analysis plan is a complete registration (protocol, price basis, currency, expected blocks × arms,
// routes, clusters, family) checked against the run record, so the SYNTHETIC dataset below carries a run record and a
// price table that match it (benchmark "synthetic": WebArena clusters must come from the pinned manifest).
const SYN_PRICES = Buffer.from(JSON.stringify({ schema: 'wm-ablation-prices/1', version: 'synthetic-usd-1', models: { m: { provider: 'openai-chat', currency: 'USD', dimensions: [], rates: { default: { input_plain: 1, output: 1 } } } } }));
const family = (members: Array<[string, string]>) => ({ id: 'test-family', kind: 'declared' as const, currency: 'USD', members: members.map(([contrast, model]) => ({ contrast, model })) });
const spec = (patch: Partial<AnalysisSpec> = {}): AnalysisSpec => ({
  ...draftSpec({
    cohort: 'synthetic', prices: SYN_PRICES,
    expected: { study: 's', release: 'r', benchmark: 'synthetic', tasks: ['t1', 't2', 't3', 't4'].map(id => ({ id })), arms: ['L0', 'L1', 'L1d', 'L1c'], reps: 1, models: ['m'] },
    contrasts: [{ id: 'L1-L0', kind: 'pair', treatment: 'L1', control: 'L0' }], model_routes: { m: 'openai-chat:m' }, currencies: ['USD'],
    clusters: { t1: { cluster: 'c1', stratum: 'reddit' }, t2: { cluster: 'c1', stratum: 'reddit' }, t3: { cluster: 'c2', stratum: 'reddit' }, t4: { cluster: 'c3', stratum: 'reddit' } },
    cluster_key: 'template_text', cluster_source: { kind: 'declared', note: 'synthetic test clusters' }, bootstrap_seed: 'b-seed', B: 500, permutation_seed: 'p-seed', P: 500,
    family: family([['L1-L0', 'm']])
  }),
  ...patch
});

interface SynAttempt { id: string; cost: number | null | 'unknown'; quarantined?: boolean; requests?: number; initial?: string; model?: string }
interface SynCell { task: string; arm: string; attempts: SynAttempt[]; seal?: { business: 'success' | 'failure' | 'not_judgeable'; strict?: boolean } }

/** A SYNTHETIC VerifiedDataset with only what buildFacts reads (plan cells, attempt rows, verdicts, billing, records). */
function dataset(cells: SynCell[], opts: { ok?: boolean } = {}): VerifiedDataset {
  const attempts: unknown[] = [], verdicts: unknown[] = [], transmissions: unknown[] = [], events: unknown[] = [], records = new Map<string, unknown>(), requests: unknown[] = [];
  const planCells = cells.map((c, i) => {
    const coords = { study: 's', release: 'r', benchmark: 'synthetic', task_id: c.task, seed_position: 0, rep: 0, model: 'm', arm: c.arm };
    const key = `s/r/synthetic/${c.task}/0/0/m/${c.arm}`;
    for (const a of c.attempts) {
      attempts.push({ type: 'attempt_started', attempt_id: a.id, cell: key });
      if (a.quarantined) attempts.push({ type: 'attempt_quarantined', attempt_id: a.id, cell: key });
      else attempts.push({ type: 'attempt_ended', attempt_id: a.id, cell: key, outcome: 'done', setup_ms: 10, counts: { requests: 1 }, timings: { wall_ms: 100, model_wait_ms: 60, backoff_ms: 0, tool_ms: 30 } });
      records.set(a.id, { env: { witness: { initial_sha256: a.initial ?? 'init-1' } } });
      for (let r = 0; r < (a.requests ?? 1); r++) {
        const rid = `${a.id}-r${r}`, state = a.cost === 'unknown' ? 'unknown' : 'priced', cost = r === 0 && typeof a.cost === 'number' ? BigInt(Math.round(a.cost * 1e9)) : 0n;
        transmissions.push({ request_id: rid, shard: 'w0', attempt_id: a.id, cell: key, turn: r + 1, provider: 'openai-chat', synthetic: true, completed: state === 'priced', replied: state === 'priced', usage: 'valid', state, cost: state === 'priced' ? cost : null, currency: state === 'priced' ? 'USD' : null, rate_key: 'x', event: `e-${rid}`, mismatch: null });
        events.push({ event: `e-${rid}`, members: [rid], attempts: [a.id], state, cost: state === 'priced' ? cost : null, currency: state === 'priced' ? 'USD' : null, allocated: { attempt_id: a.id, cell: key }, note: null });
        requests.push({ phase: 'completed', request_id: rid, attempt_id: a.id, model_reported: a.model ?? 'm' });
      }
    }
    if (c.seal) {
      const last = c.attempts.at(-1)!.id, strict = c.seal.strict ?? c.seal.business === 'success';
      attempts.push({ type: 'cell_sealed', cell: key, attempt_id: last, verdict_id: `v-${last}`, index_sha256: `i-${last}`, success: strict, verifiable: c.seal.business !== 'not_judgeable', business: c.seal.business, protocol: strict ? 'completed' : 'not_completed' });
      verdicts.push({ verdict_id: `v-${last}`, official: null, integrity: false, infrastructure: false, conflict: null });
    }
    return { key, order: i, block: `${c.task}/0/0/m`, coords };
  });
  return {
    schema: 'wm-ablation-dataset/1', ok: opts.ok ?? true, mode: 'publishable', problems: [], warnings: [], counts: {}, root_sha256: 'synthetic-root', files: [],
    run: { protocol: { id: PROTOCOL_ID, sha256: PROTOCOL_SHA256 }, invariant: { library: { validity: 'held-out-transfer', learned_on: [] }, price_table: { version: 'synthetic-usd-1', sha256: sha256(SYN_PRICES) }, models: [{ model: 'm', provider: 'openai-chat', options: { provider_model: 'm' } }], witnesses: [] } },
    plan: { file: {} as never, cells: planCells }, table: JSON.parse(SYN_PRICES.toString('utf8')), controls: [],
    shards: [{ name: 'w0', worker: 0, attempts, requests, actions: [], observations: [], resources: [], verdicts, manifests: [], records, dependencies: new Map() }],
    billing: { transmissions, events }
  } as unknown as VerifiedDataset;
}

test('S2 acceptance vector: 3 cells, one fails (2), one quarantined (3) then succeeds (5), one succeeds (4) -> 4 attempts, S=2, C=14, C/S=7', () => {
  const ds = dataset([
    { task: 't1', arm: 'L0', attempts: [{ id: 'a', cost: 2 }], seal: { business: 'failure' } },
    { task: 't2', arm: 'L0', attempts: [{ id: 'b1', cost: 3, quarantined: true }, { id: 'b2', cost: 5 }], seal: { business: 'success' } },
    { task: 't3', arm: 'L0', attempts: [{ id: 'c', cost: 4 }], seal: { business: 'success' } }
  ]);
  const facts = buildFacts(ds, spec());
  assert.equal(facts.cells.find(c => c.task_id === 't2')!.cost.USD, String(8n * U), 'the second cell carries 3 + 5, not only 5');
  const [row] = table2(facts, spec());
  assert.deepEqual([row.attempts, row.quarantined, row.s_business, row.cost_total_nano], [4, 1, 2, String(14n * U)]);
  assert.equal(row.cost_per_business_success, '7.000000000');
  assert.equal(row.cost_per_started, '4.666666667', '14 / 3 started, half up');
  assert.equal(row.unit_cost_note, null);
  const [t3] = table3(facts, spec());
  assert.deepEqual([t3.attempts, t3.timed_attempts, t3.untimed_attempts], [4, 3, 1], 'the quarantined attempt has no end row: untimed, not 0 ms');

  // Any one cost unknown: the known subtotal and a gap, no unit cost.
  const gap = buildFacts(dataset([
    { task: 't1', arm: 'L0', attempts: [{ id: 'a', cost: 2 }], seal: { business: 'failure' } },
    { task: 't2', arm: 'L0', attempts: [{ id: 'b1', cost: 'unknown', quarantined: true }, { id: 'b2', cost: 5 }], seal: { business: 'success' } },
    { task: 't3', arm: 'L0', attempts: [{ id: 'c', cost: 4 }], seal: { business: 'success' } }
  ]), spec());
  const [g] = table2(gap, spec());
  assert.equal(g.cost_total_nano, String(11n * U), 'known subtotal 2 + 5 + 4');
  assert.equal(g.cost_gaps, 1);
  assert.equal(g.cost_per_business_success, null);
  // Review r8 §2.2 row 3: an unknown billing event makes the whole run diagnostic under the one admission predicate the
  // summary uses (before, only this group withheld its unit cost while the index stayed formal).
  assert.equal(gap.formal, false);
  assert.match(g.unit_cost_note!, /^diagnostic: 1 billing event\(s\) without a known cost \(unknown\)/);
});

test('S2: zero successes give the spending and no finite unit cost; an unsealed cell or a dataset that did not verify gives none', () => {
  const zero = buildFacts(dataset([1, 2, 3].map(i => ({ task: `t${i}`, arm: 'L0', attempts: [{ id: `a${i}`, cost: 2 }], seal: { business: 'failure' as const } }))), spec());
  const [z] = table2(zero, spec());
  assert.equal(z.cost_per_business_success, null);
  assert.equal(z.unit_cost_note, 'spent 6.000000000 USD, 0 / 3, no finite unit cost');
  const open = buildFacts(dataset([{ task: 't1', arm: 'L0', attempts: [{ id: 'a', cost: 2 }], seal: { business: 'success' } }, { task: 't2', arm: 'L0', attempts: [{ id: 'b', cost: 1 }] }, { task: 't3', arm: 'L0', attempts: [] }]), spec());
  const [o] = table2(open, spec());
  assert.deepEqual([o.n_planned, o.n_started, o.n_sealed, o.cost_sunk_nano], [3, 2, 1, String(1n * U)], 'the unstarted cell stays a row, the unsealed one is sunk cost');
  assert.match(o.unit_cost_note!, /not closed/);
  assert.equal(o.cost_per_business_success, null);
  const bad = buildFacts(dataset([{ task: 't1', arm: 'L0', attempts: [{ id: 'a', cost: 2 }], seal: { business: 'success' } }], { ok: false }), spec());
  assert.equal(bad.formal, false);
  assert.match(table2(bad, spec())[0].unit_cost_note!, /^diagnostic/);
  // A not-judgeable cell stays in every denominator and out of the numerator.
  const nj = table2(buildFacts(dataset([{ task: 't1', arm: 'L0', attempts: [{ id: 'a', cost: 1 }], seal: { business: 'not_judgeable' } }, { task: 't2', arm: 'L0', attempts: [{ id: 'b', cost: 1 }], seal: { business: 'success' } }]), spec()), spec())[0];
  assert.deepEqual([nj.n_sealed, nj.n_verifiable, nj.not_judgeable, nj.s_business, nj.business_per_started], [2, 1, 1, 1, 0.5]);
});

test('pairing: unpaired, unsealed, drifted and duplicated cells become gap rows; the contrast is not closed and not formal', () => {
  const ds = dataset([
    { task: 't1', arm: 'L0', attempts: [{ id: 'a0', cost: 1 }], seal: { business: 'success' } },
    { task: 't1', arm: 'L1', attempts: [{ id: 'a1', cost: 1 }], seal: { business: 'success' } },
    { task: 't2', arm: 'L0', attempts: [{ id: 'b0', cost: 1 }], seal: { business: 'success' } },
    { task: 't2', arm: 'L1', attempts: [{ id: 'b1', cost: 1 }] },
    { task: 't3', arm: 'L0', attempts: [{ id: 'c0', cost: 1, initial: 'init-1' }], seal: { business: 'success' } },
    { task: 't3', arm: 'L1', attempts: [{ id: 'c1', cost: 1, initial: 'init-2' }], seal: { business: 'failure' } },
    { task: 't4', arm: 'L0', attempts: [{ id: 'd0', cost: 1 }], seal: { business: 'failure' } }
  ]);
  const facts = buildFacts(ds, spec());
  const { blocks, gaps, closed } = pairCells(facts, ['L0', 'L1']);
  assert.equal(closed, false);
  assert.deepEqual(gaps.map(g => `${g.pair_key.split('/')[3]} ${g.arm ?? '-'} ${g.code}`).sort(), ['t2 L1 not_sealed', 't3 - initial_state_drift', 't4 L1 not_planned']);
  assert.deepEqual(blocks.map(b => [b.task_id, b.complete, b.comparable]), [['t1', true, true], ['t2', false, false], ['t3', true, false], ['t4', false, false]]);
  const [success] = contrastRows(facts, spec(), { table: '2', contrasts: ['L1-L0'], metrics: ['business_success'], costs: false });
  assert.deepEqual([success.blocks, success.comparable_blocks, success.closed, success.formal, success.gaps], [4, 1, false, false, 3]);
  const dup = { ...facts, cells: [...facts.cells, { ...facts.cells[0] }] } as FactSet;
  assert.ok(pairCells(dup, ['L0', 'L1']).gaps.some(g => g.code === 'duplicated'));
});

test('S3 acceptance vector: 2×2 interaction Y(L1) − Y(L1d) − Y(L1c) + Y(L0) by hand; swapping arms flips the sign', () => {
  // business success per block (L1, L1d, L1c, L0): (1,1,0,0) -> 0; (1,0,0,0) -> 1; (0,1,1,1) -> -1; (1,1,1,0) -> -1; mean -0.25.
  const pattern: Record<string, number[]> = { t1: [1, 1, 0, 0], t2: [1, 0, 0, 0], t3: [0, 1, 1, 1], t4: [1, 1, 1, 0] };
  const arms = ['L1', 'L1d', 'L1c', 'L0'];
  const cells: SynCell[] = Object.entries(pattern).flatMap(([task, ys]) => ys.map((y, i) => ({ task, arm: arms[i], attempts: [{ id: `${task}-${arms[i]}`, cost: 1, requests: [10, 12, 11, 15][i] }], seal: { business: y ? 'success' as const : 'failure' as const } })));
  const interaction: Contrast = { id: 'x2', kind: 'interaction_2x2', both: 'L1', first: 'L1d', second: 'L1c', none: 'L0' };
  // Review r8 §2.3: a registered family can no longer be empty; the pair 'd' is its one member.
  const s = spec({ contrasts: [interaction, { id: 'd', kind: 'pair', treatment: 'L1', control: 'L0' }], family: family([['d', 'm']]) });
  const facts = buildFacts(dataset(cells), s);
  const rows = contrastRows(facts, s, { table: '3', contrasts: ['x2'], metrics: ['business_success', 'requests'], costs: false });
  assert.equal(rows.find(r => r.metric === 'business_success')!.estimate, -0.25);
  assert.equal(rows.find(r => r.metric === 'requests')!.estimate, 2, 'requests 10 − 12 − 11 + 15 = 2 in every block');
  assert.equal(rows[0].p, null, 'no permutation test is defined for the interaction at the randomisation unit');
  const fwd = contrastRows(facts, s, { table: '3', contrasts: ['d'], metrics: ['business_success'], costs: false })[0];
  const revSpec = spec({ contrasts: [{ id: 'd', kind: 'pair', treatment: 'L0', control: 'L1' }], family: family([['d', 'm']]) });
  const rev = contrastRows(buildFacts(dataset(cells), revSpec), revSpec, { table: '3', contrasts: ['d'], metrics: ['business_success'], costs: false })[0];
  assert.equal(fwd.estimate, 0.5, 'L1 − L0 per block: 1, 1, -1, 1 -> 0.5');
  assert.equal(rev.estimate, -0.5);
  assert.deepEqual(rev.interval, [-fwd.interval![1], -fwd.interval![0]], 'same draws, opposite sign');
  // Group-total ratio (not a mean of cell ratios): requests L1 / L0 = 40 / 60.
  const { blocks } = pairCells(facts, ['L1', 'L0']);
  assert.deepEqual(totalRatio(blocks, 'L1', 'L0', TABLE3_METRICS.requests), { treatment: 40, control: 60, ratio: 40 / 60 });
  const t3 = table3(facts, s);
  assert.deepEqual(t3.map(r => [r.arm, r.requests, r.timed_attempts, r.untimed_attempts]), [['L0', 60, 4, 0], ['L1', 40, 4, 0], ['L1c', 44, 4, 0], ['L1d', 48, 4, 0]]);
});

test('S2 cost contrast: ratio of unit costs from group totals, Holm over the family, no saving rate without a quality margin', () => {
  // L1 costs 1 per cell, L0 costs 2; both succeed on t1-t3 and fail on t4 -> (4/3) / (8/3) = 0.5, success difference 0.
  const cells: SynCell[] = ['t1', 't2', 't3', 't4'].flatMap((task, i) => [
    { task, arm: 'L1', attempts: [{ id: `${task}-1`, cost: 1 }], seal: { business: i < 3 ? 'success' as const : 'failure' as const } },
    { task, arm: 'L0', attempts: [{ id: `${task}-0`, cost: 2 }], seal: { business: i < 3 ? 'success' as const : 'failure' as const } }
  ]);
  const facts = buildFacts(dataset(cells), spec());
  const rows = contrastRows(facts, spec(), { table: '2', contrasts: ['L1-L0'], metrics: ['business_success'], costs: true });
  const row = rows.find(r => r.metric === 'cost_per_business_success_ratio')!;
  assert.equal(row.estimate, 0.5);
  // Review r8 §2.3: the test is on the per-block cost difference, its own row; the ratio row carries no p. Four equal
  // differences of −1e9 are now the exact binomial law (2/16), the same value enumeration gave.
  const diff = rows.find(r => r.metric === 'cost_per_block_diff_nano')!;
  assert.equal(row.p, null, 'the ratio row has no permutation test');
  assert.equal(diff.p_method, 'exact-binomial', 'four blocks of −1 unit cost each');
  assert.equal(diff.p, 2 / 16, 'all four differences −1e9: only the all-same patterns reach |sum| = 4e9');
  assert.equal(diff.estimate, -1e9, 'mean per-block difference 1 − 2 = −1 unit');
  assert.equal(diff.holm_family, true);
  assert.equal(diff.p_holm, 2 / 16, 'a family of one');
  assert.equal(row.saving_rate, null);
  assert.match(row.saving_note!, /no quality margin declared/);
  const margin = spec({ quality_margin: 0.05 });
  const withGate = contrastRows(buildFacts(dataset(cells), margin), margin, { table: '2', contrasts: ['L1-L0'], metrics: [], costs: true })[0];
  assert.equal(withGate.saving_rate, 0.5, '1 − 0.5 once the success difference interval clears −0.05');
  assert.deepEqual(validateSpec(spec({ family: family([['nope', 'm']]) })), ['family names unknown contrast nope']);
  assert.equal(bindAnalysis(spec(), 'root').root_sha256, 'root');
});

test('S4 acceptance vector: nested prefixes k = 1, 2, 5, 10, sources paid once, first observed crossover at k = 10', () => {
  // Sources 3 × 1 = 3. L2 redo: no build, 10 orders × 2. Prompt memory: build 1, 10 × 2. L3: build 4 + validation 1,
  // orders 1-2 fall back (2 each), 3-10 reuse (0.5 each). Cumulative L3: k=1 3+5+2 = 10 vs 5; k=2 12 vs 7;
  // k=5 3+5+4+1.5 = 13.5 vs 13; k=10 3+5+4+4 = 16 vs 23 -> first crossover k = 10 (equal successes).
  const n = (x: number) => String(BigInt(Math.round(x * 1e9)));
  const orders = (cost: (i: number) => number, reused: (i: number) => boolean) => Array.from({ length: 10 }, (_, i) => ({ order: i, key: `k${i}`, cost_nano: n(cost(i)), success: true, reused: reused(i), fallback: !reused(i) }));
  const family: FamilyInput = {
    family: 'f1', model: 'm', rep: 0, currency: 'USD',
    sources: [1, 1, 1].map((c, i) => ({ source: `s${i}`, cost_nano: n(c), success: true })),
    arms: {
      L2_redo: { build: { cost_nano: '0', ok: true }, validation: null, orders: orders(() => 2, () => false) },
      prompt_memory: { build: { cost_nano: n(1), ok: true }, validation: null, orders: orders(() => 2, () => false) },
      L3: { build: { cost_nano: n(4), ok: true }, validation: { cost_nano: n(1), ok: true }, orders: orders(i => (i < 2 ? 2 : 0.5), i => i >= 2) }
    }
  };
  const out = table4([family]);
  const cum = (arm: string, k: number) => out.rows.find(r => r.arm === arm && r.k === k)!.cumulative_nano;
  assert.deepEqual([1, 2, 5, 10].map(k => cum('L3', k)), [n(10), n(12), n(13.5), n(16)]);
  assert.deepEqual([1, 2, 5, 10].map(k => cum('L2_redo', k)), [n(5), n(7), n(13), n(23)]);
  assert.equal(out.rows.find(r => r.arm === 'L3' && r.k === 10)!.warm_marginal_nano, n(8), 'warm library: no sources, no build');
  assert.equal(out.rows.find(r => r.arm === 'L3' && r.k === 10)!.reused_successes, 8);
  assert.deepEqual(out.crossover, [{ model: 'm', currency: 'USD', k: 10, note: `first observed at k=10: L3 16.000000000 <= L2 redo 23.000000000 with 10 >= 10 successes` }]);
  assert.deepEqual(out.actual, [{ family: 'f1', model: 'm', rep: 0, currency: 'USD', actual_nano: n(3 + 20 + 21 + 13), sources_counted: 1 }], 'sources once: 57, not 3 × 3 + 54');
  // Input order does not matter: prefixes follow the business key order.
  const shuffled = structuredClone(family); shuffled.arms.L3.orders.reverse();
  assert.deepEqual(table4([shuffled]).rows, out.rows);
  // A failed build, zero successes, an unknown cost: rows stay, nothing is claimed.
  const failed = structuredClone(family);
  failed.arms.L3.build.ok = false; failed.arms.L3.orders.forEach(o => { o.success = false; }); failed.arms.L3.orders[7].cost_nano = null;
  const f = table4([failed]);
  assert.equal(f.rows.length, 12, '3 arms × 4 prefixes, every row kept');
  assert.equal(f.rows.find(r => r.arm === 'L3' && r.k === 1)!.build_ok, false);
  assert.equal(f.rows.find(r => r.arm === 'L3' && r.k === 10)!.cumulative_nano, null);
  assert.deepEqual(f.crossover.map(c => c.k), [null]);
  assert.equal(f.actual[0].actual_nano, null, 'an unknown cost leaves the actual ledger open');
});

test('tables from a real self-test run: formal, independent re-check passes; a changed CSV value or Markdown is caught', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-abl-tables-'));
  const root = join(import.meta.dirname, '..');
  writePlan(join(dir, 'run'), { study: 's', release: 'fixture-1', benchmark: 'fixture', tasks: [{ id: 'order-lookup' }, { id: 'contact-edit' }], arms: ['L0', 'L1'], reps: 2, models: ['scripted'], seed: 'tables' });
  writeFileSync(join(dir, 'run.json'), JSON.stringify({ executor: 'sim', adapter: 'fixture', providers: { scripted: { kind: 'scripted' } }, prices: join(root, 'prices', 'scripted-test.json') }));
  await runWorker(join(dir, 'run'), loadRunConfig(join(dir, 'run.json')), { worker: 0, workers: 1 });
  const s = draftSpec({
    cohort: 'fixture-self-test', prices: readFileSync(join(root, 'prices', 'scripted-test.json')), currencies: ['XTS'], model_routes: { scripted: 'scripted' },
    expected: { study: 's', release: 'fixture-1', benchmark: 'fixture', tasks: [{ id: 'order-lookup' }, { id: 'contact-edit' }], arms: ['L0', 'L1'], reps: 2, models: ['scripted'] },
    clusters: { 'order-lookup': { cluster: 'c-order', stratum: 'fixture' }, 'contact-edit': { cluster: 'c-contact', stratum: 'fixture' } }, cluster_key: 'task_type', cluster_source: { kind: 'declared', note: 'fixture tasks' },
    contrasts: [{ id: 'L1-L0', kind: 'pair', treatment: 'L1', control: 'L0' }], family: { id: 'fixture', kind: 'declared', currency: 'XTS', members: [{ contrast: 'L1-L0', model: 'scripted' }] },
    bootstrap_seed: 'b-seed', B: 200, permutation_seed: 'p-seed', P: 200
  });
  const out = join(dir, 'tables');
  // Review r8 §2.2: the registration digest comes from outside and must match.
  const { index, published } = tablesFromRun(join(dir, 'run'), s, out, [], { expectedSha: analysisSha(s) });
  assert.ok(published, 'the run verified and was published');
  assert.equal(index.formal, true, JSON.stringify(index.reasons));
  assert.match(index.labels.join(' '), /SYNTHETIC USAGE/);
  const summary = summarizeRun(join(dir, 'run'));
  const t2 = readFileSync(join(out, '2.csv'), 'utf8').trim().split('\n');
  assert.equal(t2.length, 3, 'header + one row per arm');
  for (const g of summary.groups) {
    const line = t2.find(l => l.includes(`,${g.arm},XTS,`))!;
    assert.ok(line.includes(`,${g.planned},${g.started},${g.sealed},`), `table 2 counts for ${g.arm} agree with the summary`);
    const nanoText = (g.cost.known_by_currency.XTS ?? '0.000000000').replace('.', '').replace(/^0+(?=\d)/, '');
    assert.ok(line.includes(`,${nanoText},`), `table 2 cost for ${g.arm} agrees with the summary (${nanoText})`);
  }
  assert.deepEqual(JSON.parse(readFileSync(join(out, 'analysis.binding.json'), 'utf8')).root_sha256, index.root_sha256);
  const ok = recheckTables(published!, out, s, analysisSha(s));
  assert.deepEqual(ok.problems, []);
  // 13 tables now: the registered family, two diagnostic and two sensitivity tables were added (review r8 §2.2, §2.3,
  // §3.2); the main contrast and the family member are recomputed by the re-check itself.
  assert.ok(ok.checked.cells === 8 && ok.checked.table2_rows === 2 && ok.checked.markdown === 13 && ok.checked.contrasts === 1 && ok.checked.family === 1, JSON.stringify(ok.checked));
  // Change one value in table 2 (keeping the CSV well-formed): the digest and the recount both object.
  const csvPath = join(out, '2.csv'), csv = readFileSync(csvPath, 'utf8');
  writeFileSync(csvPath, csv.replace(/,XTS,4,4,4,/, ',XTS,4,4,3,'));
  const bad = recheckTables(published!, out, s);
  assert.ok(bad.problems.some(p => /2.csv: bytes differ/.test(p)) && bad.problems.some(p => /n_sealed 3, rows say 4/.test(p)) && bad.problems.some(p => /2.md is not the rendering/.test(p)), bad.problems.join('\n'));
  writeFileSync(csvPath, csv);
  const mdPath = join(out, '3.md');
  writeFileSync(mdPath, readFileSync(mdPath, 'utf8').replace('| L0 |', '| L0* |'));
  assert.ok(recheckTables(published!, out, s).problems.some(p => /3.md/.test(p)));
});
