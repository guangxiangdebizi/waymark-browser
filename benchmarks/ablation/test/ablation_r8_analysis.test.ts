import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { tablesFromRun } from '../analysis/cli.js';
import { crossBatchFacts, tablesFromBatches } from '../analysis/crossBatch.js';
import { buildFacts } from '../analysis/facts.js';
import { recheckTables } from '../analysis/recheck.js';
import { parseCsv, renderTables } from '../analysis/render.js';
import { analysisSha, clusterSourceProblems, draftSpec, MAIN_PAIRS, validateSpec, webarenaClusterMap, type AnalysisSpec, type Contrast } from '../analysis/spec.js';
import { bootstrapOn, drawTable, holm, pairedPermutation } from '../analysis/stats.js';
import { contrastTables, drawsFor, table2, table4, type FamilyInput } from '../analysis/tables.js';
import { sha256 } from '../canonical.js';
import { loadRunConfig } from '../config.js';
import { loadPublished, publishSnapshot } from '../dataset.js';
import { freezeLibrary } from '../library.js';
import { writePlan } from '../plan.js';
import { PROTOCOL_ID, PROTOCOL_SHA256 } from '../protocol.js';
import { runWorker } from '../session.js';
import { summarizeDataset } from '../summarize.js';
import type { ArmId } from '../types.js';
import { verifySnapshot, type VerifiedDataset } from '../verifyLedger.js';
import { loadPinnedManifest } from '../webarena/pin.js';

/**
 * Review r8 §2 (admission and the statistical object) and §7 item 1 (cross-batch analyser). Every measured case of
 * §2.2 and every hand-computed vector of §2.4 is one test here; the expected values are derived in the comments, not
 * taken from a run. The datasets are SYNTHETIC verified datasets (only what the fact layer reads) unless a test says it
 * runs the fixture. What 89b20f1 said on each case is in the commit message of the change that made the test pass.
 */

const U = 1_000_000_000n;
const ROOT = join(import.meta.dirname, '..');

interface Att { cost?: number | 'unknown'; currency?: string; quarantined?: boolean; collide?: boolean; initial?: string | null; reported?: string | null; requests?: number }
interface Cell { task: string; arm: ArmId; model?: string; rep?: number; attempts?: Att[]; business?: 'success' | 'failure' | 'not_judgeable' | null; cost?: number; currency?: string; collide?: boolean; requests?: number; initial?: string | null; reported?: string | null }

const pricesFor = (models: string[], currency = 'USD') => Buffer.from(JSON.stringify({ schema: 'wm-ablation-prices/1', version: `syn-${currency}`, models: Object.fromEntries(models.map(m => [m, { provider: 'openai-chat', currency, dimensions: [], rates: { default: { input_plain: 1, output: 1 } } }])) }));

/** A SYNTHETIC verified dataset; the run record names `currency` prices and routes openai-chat:<model>. */
function dataset(cells: Cell[], opts: { currency?: string; ok?: boolean; witnesses?: Record<string, string>; root?: string; models?: string[]; library?: object | null } = {}): VerifiedDataset {
  const models = opts.models ?? [...new Set(cells.map(c => c.model ?? 'm'))], currency = opts.currency ?? 'USD', prices = pricesFor(models, currency);
  const attempts: unknown[] = [], verdicts: unknown[] = [], transmissions: unknown[] = [], events: unknown[] = [], records = new Map<string, unknown>(), requests: unknown[] = [];
  let n = 0;
  const planCells = cells.map((c, i) => {
    const model = c.model ?? 'm', rep = c.rep ?? 0;
    const coords = { study: 's', release: 'r', benchmark: 'synthetic', task_id: c.task, seed_position: 0, rep, model, arm: c.arm };
    const key = ['s', 'r', 'synthetic', c.task, 0, rep, model, c.arm].join('/');
    const list: Att[] = c.attempts ?? (c.business === undefined && c.cost === undefined ? [] : [{ cost: c.cost ?? 0, currency: c.currency, collide: c.collide, requests: c.requests, initial: c.initial, reported: c.reported }]);
    for (const a of list) {
      const id = `a${n++}-${opts.root ?? ''}`;
      attempts.push({ type: 'attempt_started', attempt_id: id, cell: key });
      if (a.quarantined) attempts.push({ type: 'attempt_quarantined', attempt_id: id, cell: key });
      else attempts.push({ type: 'attempt_ended', attempt_id: id, cell: key, outcome: 'done', setup_ms: 0, counts: {}, timings: { wall_ms: 10, model_wait_ms: 5, backoff_ms: 0, tool_ms: 2 } });
      records.set(id, { env: a.initial === null ? null : { witness: { initial_sha256: a.initial ?? 'init' } } });
      const k = Math.max(1, a.requests ?? 1), cur = a.currency ?? currency;
      for (let r = 0; r < k; r++) {
        const rid = `${id}-r${r}`, unknown = a.cost === 'unknown', price = r === 0 && typeof a.cost === 'number' ? BigInt(Math.round(a.cost * 1e9)) : 0n;
        const event = a.collide ? `e-${id}` : `e-${rid}`;
        transmissions.push({ request_id: rid, shard: 'w0', attempt_id: id, cell: key, turn: r + 1, provider: 'openai-chat', synthetic: false, completed: !unknown, replied: !unknown, usage: 'valid', state: unknown ? 'unknown' : 'priced', cost: unknown ? null : price, currency: unknown ? null : cur, rate_key: 'x', event, mismatch: null });
        if (!a.collide) events.push({ event, members: [rid], attempts: [id], state: unknown ? 'unknown' : 'priced', cost: unknown ? null : price, currency: unknown ? null : cur, allocated: { attempt_id: id, cell: key }, note: null });
        if (a.reported !== null) requests.push({ phase: 'completed', request_id: rid, attempt_id: id, model_reported: a.reported ?? model });
      }
      if (a.collide) events.push({ event: `e-${id}`, members: Array.from({ length: k }, (_, r) => `${id}-r${r}`), attempts: [id], state: 'attribution_pending', cost: null, currency: null, allocated: { attempt_id: id, cell: key }, note: 'two transmissions, one billing identity' });
    }
    if (c.business && list.length) {
      const last = `a${n - 1}-${opts.root ?? ''}`, strict = c.business === 'success';
      attempts.push({ type: 'cell_sealed', cell: key, attempt_id: last, verdict_id: `v-${last}`, index_sha256: `i-${last}`, success: strict, verifiable: c.business !== 'not_judgeable', business: c.business, protocol: strict ? 'completed' : 'not_completed' });
      verdicts.push({ verdict_id: `v-${last}`, official: null, integrity: false, infrastructure: false, conflict: null });
    }
    return { key, order: i, block: `${c.task}/0/${rep}/${model}`, coords };
  });
  return {
    schema: 'wm-ablation-dataset/1', ok: opts.ok ?? true, mode: 'publishable', problems: [], warnings: [], counts: {}, root_sha256: opts.root ?? 'synthetic-root', files: [],
    run: { protocol: { id: PROTOCOL_ID, sha256: PROTOCOL_SHA256 }, invariant: { library: opts.library === undefined ? { validity: 'held-out-transfer', learned_on: [] } : opts.library, price_table: { version: `syn-${currency}`, sha256: sha256(prices) }, models: models.map(model => ({ model, provider: 'openai-chat', options: { provider_model: model } })), witnesses: Object.entries(opts.witnesses ?? {}).map(([task_id, initial_sha256]) => ({ task_id, position: 0, task_version: 'v', initial_sha256 })) } },
    plan: { file: {} as never, cells: planCells }, table: JSON.parse(prices.toString('utf8')), controls: [],
    shards: [{ name: 'w0', worker: 0, attempts, requests, actions: [], observations: [], resources: [], verdicts, manifests: [], records, dependencies: new Map() }], billing: { transmissions, events }
  } as unknown as VerifiedDataset;
}

const pair = (t: ArmId, c: ArmId): Contrast => ({ id: `${t}-${c}`, kind: 'pair', treatment: t, control: c });
/** A registration for the synthetic benchmark; clusters one per task unless given. */
function registration(o: { tasks: string[]; arms: ArmId[]; models?: string[]; reps?: number; currency?: string; contrasts?: Contrast[]; clusters?: AnalysisSpec['clusters']; family?: Array<[string, string]>; B?: number; P?: number; margin?: number | null; patch?: Partial<AnalysisSpec> }): AnalysisSpec {
  const models = o.models ?? ['m'], currency = o.currency ?? 'USD', contrasts = o.contrasts ?? [pair(o.arms[0], o.arms[1])];
  return {
    ...draftSpec({
      cohort: 'r8', prices: pricesFor(models, currency), currencies: [currency], model_routes: Object.fromEntries(models.map(m => [m, `openai-chat:${m}`])),
      expected: { study: 's', release: 'r', benchmark: 'synthetic', tasks: o.tasks.map(id => ({ id })), arms: o.arms, reps: o.reps ?? 1, models },
      clusters: o.clusters ?? Object.fromEntries(o.tasks.map(t => [t, { cluster: `c-${t}`, stratum: 'st' }])), cluster_key: 'template_text', cluster_source: { kind: 'declared', note: 'synthetic' },
      contrasts, family: { id: 'fam', kind: 'declared', currency, members: (o.family ?? models.map(m => [contrasts[0].id, m] as [string, string])).map(([contrast, model]) => ({ contrast, model })) },
      bootstrap_seed: 'r8', B: o.B ?? 400, permutation_seed: 'r8-p', P: o.P ?? 400, quality_margin: o.margin ?? null
    }),
    ...o.patch
  };
}

// ---------------------------------------------------------------------------------------------------------------
// §2.2: four measured cases that changed conclusions

test('review r8 §2.2 row 1: an empty cluster map under template_text gives no formal estimate and never one cluster per block', () => {
  // One task, two reps, L1 costs 1 and L0 costs 2, both succeed. With the map empty, 89b20f1 used pair_key as the
  // cluster (each rep its own "template") and printed formal rows with p.
  const cells: Cell[] = [0, 1].flatMap(rep => [{ task: 't1', arm: 'L1' as ArmId, rep, cost: 1, business: 'success' as const }, { task: 't1', arm: 'L0' as ArmId, rep, cost: 2, business: 'success' as const }]);
  const spec = registration({ tasks: ['t1'], arms: ['L1', 'L0'], reps: 2, clusters: {} });
  assert.deepEqual(validateSpec(spec), ['task t1 has no cluster (no fallback to one cluster per block)']);
  const facts = buildFacts(dataset(cells), spec);
  assert.equal(facts.formal, false);
  assert.ok(facts.reasons.some(r => /no cluster/.test(r)));
  const { rows } = contrastTables(facts, spec, { table: '2', contrasts: ['L1-L0'], metrics: ['business_success'], costs: true });
  for (const r of rows) assert.deepEqual([r.formal, r.estimate, r.interval, r.p, r.p_holm, r.saving_rate], [false, null, null, null, null, null], r.metric);
  // The draw table has no cluster at all: nothing is resampled per block.
  assert.equal(drawsFor(facts, spec).clusters.length, 0);
});

test('review r8 §2.2 row 2: an XTS ledger read as USD, a mislabelled route, an empty family and B=5 give no 0-USD unit cost', () => {
  // The ledger prices 3 XTS for one successful cell. The analyser is told USD. 89b20f1: USD total 0, unit cost
  // 0.000000000, formal, re-check ok.
  const ds = dataset([{ task: 't1', arm: 'L0', cost: 3, business: 'success' }, { task: 't1', arm: 'L1', cost: 3, business: 'success' }], { currency: 'XTS' });
  const wrong = registration({ tasks: ['t1'], arms: ['L1', 'L0'], currency: 'USD', B: 5, patch: { model_routes: { m: 'some-other-route' } } });
  const empty = { ...wrong, family: { ...wrong.family, members: [] } };
  const facts = buildFacts(ds, empty);
  assert.equal(facts.formal, false);
  const why = facts.reasons.join('\n');
  assert.match(why, /family: an id and at least one member/);
  // With a non-empty family, the run is checked against the registration: price basis, currency and route all differ.
  const f2 = buildFacts(ds, wrong);
  assert.match(f2.reasons.join('\n'), /price basis/);
  assert.match(f2.reasons.join('\n'), /currency: the frozen table prices the planned models in XTS, the registration reports USD/);
  assert.match(f2.reasons.join('\n'), /route of m: the run record says openai-chat:m, the registration some-other-route/);
  const [row] = table2(f2, wrong);
  assert.deepEqual([row.currency, row.cost_total_nano, row.cost_per_business_success, row.cost_missing_cells, row.formal], ['USD', null, null, 1, false], 'priced in XTS: missing in USD, never 0');
  // One cell priced in another currency than the rest is missing too (the rows still show the other cells' counts).
  const mixed = dataset([{ task: 't1', arm: 'L0', cost: 3, business: 'success' }, { task: 't2', arm: 'L0', cost: 4, currency: 'XTS', business: 'success' }]);
  const spec = registration({ tasks: ['t1', 't2'], arms: ['L0', 'L1'] });
  const [m] = table2(buildFacts(mixed, spec), spec).filter(r => r.arm === 'L0');
  assert.deepEqual([m.n_started, m.cost_missing_cells, m.cost_total_nano, m.cost_per_business_success], [2, 1, null, null]);
  // A zero is legal only with a proof: a planned cell that sent nothing is 0, recorded as such.
  const none = buildFacts(dataset([{ task: 't1', arm: 'L0', attempts: [], business: null }]), spec).cells[0];
  assert.equal(none.zero_proof, 'no_request');
});

test('review r8 §2.2 row 3: a same-attempt duplicate billing event is not formal in the summary, the facts and the index alike', () => {
  // Two transmissions of one attempt carry one billing identity: attribution_pending. 89b20f1: summary formal=false,
  // facts (and the index built from them) formal=true.
  const ds = dataset([{ task: 't1', arm: 'L0', cost: 1, requests: 2, collide: true, business: 'success' }, { task: 't1', arm: 'L1', cost: 1, business: 'success' }]);
  const spec = registration({ tasks: ['t1'], arms: ['L1', 'L0'] });
  const summary = summarizeDataset(ds), facts = buildFacts(ds, spec);
  assert.equal(summary.gate.formal, false);
  assert.equal(facts.formal, false);
  for (const reason of summary.gate.reasons) assert.ok(facts.reasons.includes(reason), `the fact layer gives the summary's reason: ${reason}`);
  const out = join(mkdtempSync(join(tmpdir(), 'wm-r8-dup-')), 'tables');
  const index = renderTables(facts, spec, out);
  assert.equal(index.formal, false);
  assert.match(index.labels.join(' '), /DIAGNOSTIC ONLY/);
});

test('review r8 §2.2 row 4: an unclosed comparison prints no saving rate, p or Holm; its comparable subset is a diagnostic row', () => {
  // Block t1: L2 costs 1, D costs 2, both succeed (complete). Block t2: only L2 (D never planned). Margin 0.
  // 89b20f1: formal=false, closed=false, and still saving_rate 0.5, p 1, Holm 1.
  const ds = dataset([{ task: 't1', arm: 'L2', cost: 1, business: 'success' }, { task: 't1', arm: 'D', cost: 2, business: 'success' }, { task: 't2', arm: 'L2', cost: 1, business: 'success' }]);
  const spec = registration({ tasks: ['t1', 't2'], arms: ['L2', 'D'], margin: 0 });
  const facts = buildFacts(ds, spec);
  assert.equal(facts.formal, true, facts.reasons.join('; '));
  const { rows, diagnostic } = contrastTables(facts, spec, { table: '2', contrasts: ['L2-D'], metrics: ['business_success'], costs: true });
  for (const r of rows) {
    assert.deepEqual([r.closed, r.formal, r.estimate, r.p, r.p_holm, r.saving_rate, r.quality_gate], [false, false, null, null, null, null, null], r.metric);
    assert.match(r.withheld!, /not closed: 1 of 2 block\(s\) not comparable/);
  }
  // The diagnostic subset: 1 comparable block of 2, the excluded block named; ratio (1/1)/(2/1) = 0.5, no p.
  const ratio = diagnostic.find(d => d.metric === 'cost_per_business_success_ratio')!;
  assert.deepEqual([ratio.blocks, ratio.comparable_blocks, ratio.excluded_blocks, ratio.estimate], [2, 1, 1, 0.5]);
  assert.match(ratio.excluded_first, /t2/);
  assert.equal('p' in ratio, false);
});

// ---------------------------------------------------------------------------------------------------------------
// §2.4: hand-computed vectors

test('review r8 §2.4 table 2: 6 planned, 5 started, 4 sealed, 3 verifiable; S = 2; known 21 of which 4 sunk; no unit cost', () => {
  // a fails (2); b quarantined (3) then succeeds (5); c succeeds (4); d not judgeable (3); e started, not sealed (4);
  // f planned, not started. Planned 6, started 5, sealed 4 (a b c d), verifiable 3 (a b c), S = 2 (b c).
  // S/planned = 2/6 = 1/3; S/started = 2/5 = 0.4; verifiable/sealed = 3/4; /started = 3/5; /planned = 3/6.
  // Cost: sealed 2 + (3+5) + 4 + 3 = 17, sunk 4, total 21; the group is not closed (e, f): no unit cost.
  const ds = dataset([
    { task: 't1', arm: 'L0', cost: 2, business: 'failure' },
    { task: 't2', arm: 'L0', attempts: [{ cost: 3, quarantined: true }, { cost: 5 }], business: 'success' },
    { task: 't3', arm: 'L0', cost: 4, business: 'success' },
    { task: 't4', arm: 'L0', cost: 3, business: 'not_judgeable' },
    { task: 't5', arm: 'L0', attempts: [{ cost: 4 }], business: null },
    { task: 't6', arm: 'L0', attempts: [], business: null }
  ]);
  const spec = registration({ tasks: ['t1', 't2', 't3', 't4', 't5', 't6'], arms: ['L0', 'L1'] });
  const [r] = table2(buildFacts(ds, spec), spec).filter(x => x.arm === 'L0');
  assert.deepEqual([r.n_expected, r.n_planned, r.n_started, r.n_sealed, r.n_verifiable, r.s_business], [6, 6, 5, 4, 3, 2]);
  assert.deepEqual([r.business_per_planned, r.business_per_started, r.verifiable_per_sealed, r.verifiable_per_started, r.verifiable_per_planned], [1 / 3, 0.4, 0.75, 0.6, 0.5]);
  assert.deepEqual([r.cost_total_nano, r.cost_sealed_nano, r.cost_sunk_nano], [String(21n * U), String(17n * U), String(4n * U)]);
  assert.equal(r.cost_per_business_success, null);
  assert.match(r.unit_cost_note!, /2 expected cell\(s\) not sealed/);
  // The L1 arm was registered and never planned: a visible row with n_planned 0, not a missing row.
  const [l1] = table2(buildFacts(ds, spec), spec).filter(x => x.arm === 'L1');
  assert.deepEqual([l1.n_expected, l1.n_planned, l1.cost_per_business_success], [6, 0, null]);
});

/**
 * Two clusters in one stratum. A holds two blocks: treatment (cost, success) (2,1), (4,1); control (4,1), (4,0).
 * B holds one block: treatment (6,0), control (2,1). Both arms succeed 2 of 3, cost 12 vs 10, C/S 6 vs 5, ratio 1.2.
 * Draws: AA -> treatment 12/4, control 16/2 -> 3/8 = 0.375, success difference (2-1+... ) = (1-1 + 1-0)*2/4 = 0.5;
 * AB or BA -> the sample itself: 1.2 and 0; BB -> treatment has no success: undefined, difference (0-1)*2/2 = -1.
 * P(AA) = P(BB) = 1/4, P(AB or BA) = 1/2.
 */
function abDataset(reverse = false): { ds: VerifiedDataset; spec: AnalysisSpec } {
  const cells: Cell[] = [
    { task: 'a1', arm: 'L1', cost: 2, business: 'success' }, { task: 'a1', arm: 'L0', cost: 4, business: 'success' },
    { task: 'a2', arm: 'L1', cost: 4, business: 'success' }, { task: 'a2', arm: 'L0', cost: 4, business: 'failure' },
    { task: 'b1', arm: 'L1', cost: 6, business: 'failure' }, { task: 'b1', arm: 'L0', cost: 2, business: 'success' }
  ];
  const clusters = { a1: { cluster: 'A', stratum: 's' }, a2: { cluster: 'A', stratum: 's' }, b1: { cluster: 'B', stratum: 's' } };
  return { ds: dataset(reverse ? [...cells].reverse() : cells), spec: registration({ tasks: ['a1', 'a2', 'b1'], arms: ['L1', 'L0'], clusters, B: 10_000, P: 10_000 }) };
}

test('review r8 §2.4 two-cluster bootstrap: per-draw values 0.375 / 1.2 / undefined, success difference 0.5 / 0 / -1, order-free', () => {
  const { ds, spec } = abDataset();
  const facts = buildFacts(ds, spec);
  assert.equal(facts.formal, true, facts.reasons.join('; '));
  const draws = drawsFor(facts, spec);
  assert.deepEqual(draws.clusters.map(c => c.id), ['A', 'B']);
  const { rows } = contrastTables(facts, spec, { table: '2', contrasts: ['L1-L0'], metrics: ['business_success'], costs: true, draws });
  const ratio = rows.find(r => r.metric === 'cost_per_business_success_ratio')!, succ = rows.find(r => r.metric === 'business_success')!;
  assert.ok(Math.abs(ratio.estimate! - 1.2) < 1e-12);
  assert.equal(succ.estimate, 0);
  // Count the draws by how often A is drawn: 2 -> AA, 1 -> mixed, 0 -> BB; the undefined draws are exactly the BB ones.
  let aa = 0, mix = 0, bb = 0;
  for (let b = 0; b < draws.B; b++) { const a = draws.counts[b * 2]; if (a === 2) aa++; else if (a === 1) mix++; else bb++; }
  assert.equal(aa + mix + bb, 10_000);
  assert.equal(ratio.undefined_share, bb / 10_000);
  for (const [share, p] of [[aa, 0.25], [mix, 0.5], [bb, 0.25]] as const) assert.ok(Math.abs(share / 10_000 - p) < 0.02, `${share} draws, expected share ${p}`);
  assert.deepEqual([ratio.conditional, ratio.interval], [true, [0.375, 1.2]]);
  assert.deepEqual(succ.interval, [-1, 0.5]);
  // Per draw: the statistic of each draw is the one derived above.
  const byCluster = new Map<string, number[]>([['A', [0, 1]], ['B', [2]]]);
  const per = bootstrapOn(draws, id => byCluster.get(id)!, items => items.length);
  for (let b = 0; b < 50; b++) assert.equal(per.draws[b], 2 * draws.counts[b * 2] + draws.counts[b * 2 + 1], 'cluster A brings its two blocks each time it is drawn');
  // The reviewer's counts 2,482 / 5,064 / 2,454 (undefined 24.54%) come back from the same generator with seed r8 and
  // the per-statistic label 89b20f1 used for a ratio row, here found as "L2-D/webarena/m/ratio/XTS" (a search over
  // plausible labels; two other labels give the mirrored 2,454 / 5,064 / 2,482). The tables now draw once per
  // analysis (label "clusters"), so their counts differ while the per-draw values above stay the same.
  const old = drawTable([{ id: 'A', stratum: 's' }, { id: 'B', stratum: 's' }], { B: 10_000, seed: 'r8', label: 'L2-D/webarena/m/ratio/XTS' });
  const tally = [0, 0, 0];
  for (let b = 0; b < old.B; b++) tally[2 - old.counts[b * 2]]++;
  assert.deepEqual(tally, [2482, 5064, 2454]);
  // Input order does not matter.
  const rev = abDataset(true), revFacts = buildFacts(rev.ds, rev.spec);
  const revRows = contrastTables(revFacts, rev.spec, { table: '2', contrasts: ['L1-L0'], metrics: ['business_success'], costs: true }).rows;
  assert.deepEqual(revRows.map(r => [r.metric, r.estimate, r.interval, r.undefined_share]), rows.map(r => [r.metric, r.estimate, r.interval, r.undefined_share]));
  // Removing the cluster map, the initial-state witnesses or the reported models leaves no formal row (89b20f1 stayed
  // formal and resampled three per-block clusters: undefined 7.57%, interval [0.27778, 5.25]).
  const cellsNoWitness = buildFacts(dataset([{ task: 'a1', arm: 'L1', cost: 2, business: 'success', initial: null }, { task: 'a1', arm: 'L0', cost: 4, business: 'success' }]), registration({ tasks: ['a1'], arms: ['L1', 'L0'] }));
  assert.equal(contrastTables(cellsNoWitness, registration({ tasks: ['a1'], arms: ['L1', 'L0'] }), { table: '2', contrasts: ['L1-L0'], metrics: ['business_success'], costs: false }).rows[0].formal, false, 'no initial-state witness: not comparable');
  const noModel = buildFacts(dataset([{ task: 'a1', arm: 'L1', cost: 2, business: 'success', reported: null }, { task: 'a1', arm: 'L0', cost: 4, business: 'success' }]), registration({ tasks: ['a1'], arms: ['L1', 'L0'] }));
  assert.equal(contrastTables(noModel, registration({ tasks: ['a1'], arms: ['L1', 'L0'] }), { table: '2', contrasts: ['L1-L0'], metrics: ['business_success'], costs: false }).rows[0].formal, false, 'reply turns without a reported model: not comparable');
  const otherModel = buildFacts(dataset([{ task: 'a1', arm: 'L1', cost: 2, business: 'success', reported: 'another-model' }, { task: 'a1', arm: 'L0', cost: 4, business: 'success', reported: 'another-model' }]), registration({ tasks: ['a1'], arms: ['L1', 'L0'] }));
  assert.ok(otherModel.cells.every(c => c.models_unexpected.includes('another-model')), 'all equal but not the planned model');
  const wrongWitness = buildFacts(dataset([{ task: 'a1', arm: 'L1', cost: 2, business: 'success', initial: 'x' }, { task: 'a1', arm: 'L0', cost: 4, business: 'success', initial: 'x' }], { witnesses: { a1: 'frozen' } }), registration({ tasks: ['a1'], arms: ['L1', 'L0'] }));
  assert.equal(contrastTables(wrongWitness, registration({ tasks: ['a1'], arms: ['L1', 'L0'] }), { table: '2', contrasts: ['L1-L0'], metrics: ['business_success'], costs: false }).rows[0].formal, false, 'both arms agree, both differ from the frozen witness');
});

test('review r8 §2.4 permutation vectors: 2/8, 4/8, 2/2^17 and 2^-60 exactly (no Monte Carlo, no rounding to 0)', () => {
  // [1,1,1,0]: m = 3 non-zero ±1, |T| = 3 only for all-equal signs: 2 of 8 -> 0.25.
  const a = pairedPermutation([1, 1, 1, 0], { P: 10_000, seed: 's', label: 'l' });
  assert.deepEqual([a.p, a.method, a.p_fraction], [0.25, 'exact-binomial', { hits: '2', patterns: '8' }]);
  // [2,3,-1]: sums 6, 4, 0, -2, 2, 0, -4, -6; |s| >= 4 in 4 of 8 -> 0.5.
  const b = pairedPermutation([2, 3, -1], { P: 10_000, seed: 's', label: 'l' });
  assert.deepEqual([b.p, b.method], [0.5, 'exact-enumeration']);
  // 17 differences of 2: every magnitude equal, T = 2(2K - 17): only K = 0 or 17 reach |T| = 34 -> 2 / 2^17.
  const c = pairedPermutation(Array(17).fill(2), { P: 10_000, seed: 's', label: 'l' });
  assert.deepEqual([c.p, c.method, c.p_fraction], [2 / 2 ** 17, 'exact-binomial', { hits: '2', patterns: String(2 ** 17) }]);
  // 61 ones: 2 / 2^61 = 2^-60 = 8.673617379884035e-19 (89b20f1 printed 0 after truncating at 1e-18).
  const d = pairedPermutation(Array(61).fill(1), { P: 10_000, seed: 's', label: 'l' });
  assert.equal(d.p, 2 ** -60);
  assert.ok(Math.abs(d.p! - 8.673617379884035e-19) < 1e-30);
  // Monte Carlo keeps its hits and its standard error.
  const mc = pairedPermutation(Array.from({ length: 20 }, (_, i) => i + 1), { P: 999, seed: 's', label: 'l' });
  assert.equal(mc.method, 'monte-carlo+1');
  assert.equal(mc.p, (mc.hits! + 1) / 1000);
  assert.ok(mc.mc_se! > 0);
});

test('review r8 §2.4 Holm: two models × 9 blocks, arms cost 1..6: each p = 2/512, ten-member Holm 0.0390625, also with one model missing', () => {
  // Arms R, L0, L1, D, L2, L3 cost 1..6 in every block: each main difference is +1 unit in all 9 blocks -> binomial
  // m = 9, only all-equal signs reach |T| = 9: p = 2/512 = 0.00390625. Ten equal p: Holm 10 × p = 0.0390625 for all.
  const arms: ArmId[] = ['R', 'L0', 'L1', 'D', 'L2', 'L3'], tasks = Array.from({ length: 9 }, (_, i) => `t${i}`);
  const contrasts = MAIN_PAIRS.map(([t, c]) => pair(t, c));
  const spec = registration({ tasks, arms, models: ['m1', 'm2'], contrasts, family: ['m1', 'm2'].flatMap(m => contrasts.map(c => [c.id, m] as [string, string])), B: 200, P: 200 });
  const cells = (models: string[]) => models.flatMap(model => tasks.flatMap(task => arms.map((arm, i) => ({ task, arm, model, cost: i + 1, business: 'success' as const }))));
  for (const models of [['m1', 'm2'], ['m1']]) {
    const facts = buildFacts(dataset(cells(models), { models: ['m1', 'm2'] }), spec);
    assert.equal(facts.formal, true, facts.reasons.join('; '));
    const out = join(mkdtempSync(join(tmpdir(), 'wm-r8-holm-')), 'tables');
    renderTables(facts, spec, out);
    const [h, ...fam] = parseCsv(readFileSync(join(out, '2-family.csv'), 'utf8'));
    const col = (n: string) => h.indexOf(n);
    assert.equal(fam.length, 10, 'the family never shrinks');
    for (const r of fam) {
      if (models.includes(r[col('model')])) assert.deepEqual([r[col('status')], Number(r[col('p')]), Number(r[col('p_holm')])], ['tested', 2 / 512, 0.0390625], r.join(','));
      else assert.deepEqual([r[col('status')], r[col('p')], r[col('p_holm')]], ['placeholder', '', ''], 'a missing model is a placeholder counted as p = 1');
      assert.equal(r[col('confirmatory')], 'false', 'B, P below 10,000 and a partial plan: no confirmatory conclusion');
    }
  }
  // The helper itself: five p of 2/512 and five placeholders -> the five tested stay at 10 × 2/512.
  assert.deepEqual(holm([...Array(5).fill(2 / 512), ...Array(5).fill(null)].map((p, i) => ({ id: String(i), p })), 0.05).slice(0, 5).map(x => x.p_holm), Array(5).fill(0.0390625));
  // 'webarena-main' must be exactly models × the five main pairs.
  const main = { ...spec, family: { ...spec.family, kind: 'webarena-main' as const, members: spec.family.members.slice(0, 5) } };
  assert.ok(validateSpec(main).some(p => /exactly 2 model\(s\) × 5 main pairs \(10 members\), has 5/.test(p)));
});

test('issue #147: figures of the replay arm count only with a library that transfers; the other arms of the run keep theirs', () => {
  const arms: ArmId[] = ['D', 'L2', 'L3'], tasks = ['t1', 't2', 't3'], contrasts = [pair('L2', 'D'), pair('L3', 'L2')];
  const spec = registration({ tasks, arms, contrasts, family: contrasts.map(c => [c.id, 'm']), B: 200, P: 200 });
  const cells = tasks.flatMap(task => arms.map((arm, i) => ({ task, arm, cost: 3 - i, business: 'success' as const })));
  const read = (library: object | null) => {
    const facts = buildFacts(dataset(cells, { library }), spec), out = join(mkdtempSync(join(tmpdir(), 'wm-r8-replay-')), 'tables');
    assert.equal(facts.formal, true, 'the run itself is formal either way');
    renderTables(facts, spec, out);
    const rows = (name: string) => { const [h, ...body] = parseCsv(readFileSync(join(out, name), 'utf8')); return body.map(r => Object.fromEntries(h.map((k, i) => [k, r[i]]))); };
    const unit = rows('2.csv').map(r => [r.arm, r.cost_per_business_success !== '', r.unit_cost_note]), diff = rows('2-contrasts.csv').filter(r => r.metric === 'cost_per_block_diff_nano').map(r => [r.contrast, r.formal, r.p !== '']);
    return { unit: Object.fromEntries(unit.map(([arm, ...x]) => [arm as string, x])), diff: Object.fromEntries(diff.map(([id, ...x]) => [id as string, x])) };
  };
  const shown = read({ validity: 'held-out-transfer', learned_on: ['synthetic-site/t1'] });
  assert.deepEqual([shown.unit.L3[0], shown.diff['L3-L2']], [true, ['true', true]]);
  for (const [library, why] of [[{ validity: 'connectivity-only', learned_on: [] }, /never shown to transfer/], [null, /does not say/], [{ validity: 'held-out-transfer', learned_on: ['synthetic/t2'] }, /this very task|benchmark it is measured on/]] as const) {
    const got = read(library);
    assert.match(String(got.unit.L3[1]), why);
    assert.deepEqual([got.unit.L3[0], got.diff['L3-L2']], [false, ['false', false]], 'no unit cost, no test');
    assert.deepEqual([got.unit.L2[0], got.diff['L2-D']], [true, ['true', true]]);
  }
});

test('review r8 §2.4 table 3: interaction 7−6−8+10 = 3, single openings −4 and −2, and the four mechanism differences are rendered', () => {
  // Requests per arm in one block: L1 7, L1d 6, L1c 8, L0 10, D 5, L2s 4, L2 2.
  // Interaction L1 − L1d − L1c + L0 = 3; L1d − L0 = −4; L1c − L0 = −2; D − L1 = −2; L2s − D = −1; L2 − L2s = −2; L2 − D = −3.
  const req: Partial<Record<ArmId, number>> = { L1: 7, L1d: 6, L1c: 8, L0: 10, D: 5, L2s: 4, L2: 2 };
  const arms = Object.keys(req) as ArmId[];
  const contrasts: Contrast[] = [{ id: 'x2', kind: 'interaction_2x2', both: 'L1', first: 'L1d', second: 'L1c', none: 'L0' }, pair('L1d', 'L0'), pair('L1c', 'L0'), pair('D', 'L1'), pair('L2s', 'D'), pair('L2', 'L2s'), pair('L2', 'D')];
  const spec = registration({ tasks: ['t1'], arms, contrasts, family: [['D-L1', 'm']] });
  const facts = buildFacts(dataset(arms.map(arm => ({ task: 't1', arm, cost: 1, requests: req[arm], business: 'success' as const }))), spec);
  const out = join(mkdtempSync(join(tmpdir(), 'wm-r8-t3-')), 'tables');
  renderTables(facts, spec, out);
  const [h, ...rows] = parseCsv(readFileSync(join(out, '3-contrasts.csv'), 'utf8'));
  const est = (id: string) => Number(rows.find(r => r[h.indexOf('contrast')] === id && r[h.indexOf('metric')] === 'requests')![h.indexOf('estimate')]);
  assert.deepEqual(['x2', 'L1d-L0', 'L1c-L0', 'D-L1', 'L2s-D', 'L2-L2s', 'L2-D'].map(est), [3, -4, -2, -2, -1, -2, -3]);
});

test('review r8 §2.4 table 4: actual 124, k rows by hand, crossover k = 2; one source, one key and a failed validation give gaps and no claim', () => {
  // Sources 1 + 2 + 3 = 6. Builds (with validation): L2 redo 0, memory 2, L3 6 (5 + 1). Per order 5, 4, 2; ten orders, all
  // succeed. Actual: 6 + (0 + 50) + (2 + 40) + (6 + 20) = 124. Cumulative 6 + build + k × order:
  // redo 11, 16, 31, 56; memory 12, 16, 28, 48; L3 14, 16, 22, 32. First k with L3 <= redo and successes >= : k = 2.
  const n = (x: number) => String(BigInt(x) * U);
  const orders = (c: number, key = (i: number) => `k${i}`) => Array.from({ length: 10 }, (_, i) => ({ order: i, key: key(i), cost_nano: n(c), success: true, reused: c === 2, fallback: false }));
  const fam: FamilyInput = {
    family: 'f1', model: 'm', rep: 0, currency: 'USD', sources: [1, 2, 3].map((c, i) => ({ source: `s${i}`, cost_nano: n(c), success: true })),
    arms: { L2_redo: { build: { cost_nano: '0', ok: true }, validation: null, orders: orders(5) }, prompt_memory: { build: { cost_nano: n(2), ok: true }, validation: null, orders: orders(4) }, L3: { build: { cost_nano: n(5), ok: true }, validation: { cost_nano: n(1), ok: true }, orders: orders(2) } }
  };
  const reversed = structuredClone(fam);
  for (const a of Object.values(reversed.arms)) a.orders.reverse();
  const t = table4([reversed]);
  assert.equal(t.actual[0].actual_nano, n(124));
  const cum = (arm: string) => [1, 2, 5, 10].map(k => t.rows.find(r => r.arm === arm && r.k === k)!.cumulative_nano);
  assert.deepEqual(cum('L2_redo'), [11, 16, 31, 56].map(n));
  assert.deepEqual(cum('prompt_memory'), [12, 16, 28, 48].map(n));
  assert.deepEqual(cum('L3'), [14, 16, 22, 32].map(n));
  assert.equal(t.crossover[0].k, 2);
  assert.ok(t.rows.every(r => !r.gaps.length));
  // Degenerate input (89b20f1: no gaps, k = 2): one source, the ten L3 orders on one key, validation failed.
  const bad = structuredClone(fam);
  bad.sources = [bad.sources[0]];
  bad.arms.L3.orders = orders(2, () => 'same');
  bad.arms.L3.validation = { cost_nano: n(1), ok: false };
  const d = table4([bad]);
  const l3 = d.rows.find(r => r.arm === 'L3' && r.k === 2)!;
  assert.ok(l3.gaps.some(g => /1 distinct of 1 given, three independent ones required/.test(g)), l3.gaps.join('; '));
  assert.ok(l3.gaps.some(g => /repeated business key/.test(g)));
  assert.ok(l3.gaps.some(g => /validation on a new value tried and failed/.test(g)));
  assert.equal(d.crossover[0].k, null);
  // Zero against zero is not a crossover.
  const zero = structuredClone(fam);
  for (const a of Object.values(zero.arms)) a.orders.forEach(o => { o.success = false; });
  assert.equal(table4([zero]).crossover[0].k, null);
  // A (family, model, rep) given twice is a gap.
  assert.ok(table4([fam, fam]).rows.every(r => r.gaps.some(g => /given more than once/.test(g))));
});

// ---------------------------------------------------------------------------------------------------------------
// Registration, binding, cross-batch, re-check

test('review r8 §2.2: the registration digest comes from outside; an output directory is written once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-r8-bind-'));
  writePlan(join(dir, 'run'), { study: 's', release: 'fixture-1', benchmark: 'fixture', tasks: [{ id: 'order-lookup' }], arms: ['L0', 'L1'], reps: 1, models: ['scripted'], seed: 'r8-bind' });
  writeFileSync(join(dir, 'run.json'), JSON.stringify({ executor: 'sim', adapter: 'fixture', providers: { scripted: { kind: 'scripted' } }, prices: join(ROOT, 'prices', 'scripted-test.json') }));
  await runWorker(join(dir, 'run'), loadRunConfig(join(dir, 'run.json')), { worker: 0, workers: 1 });
  const s = fixtureSpec(['order-lookup']);
  assert.throws(() => tablesFromRun(join(dir, 'run'), s, join(dir, 'x'), [], { expectedSha: '0'.repeat(64) }), /is not the registered/);
  const { index, published } = tablesFromRun(join(dir, 'run'), s, join(dir, 't'), [], { expectedSha: analysisSha(s) });
  assert.equal(index.formal, true, index.reasons.join('; '));
  assert.equal(index.confirmatory, false);
  assert.throws(() => tablesFromRun(join(dir, 'run'), s, join(dir, 't'), [], { expectedSha: analysisSha(s) }), /written once/);
  const binding = JSON.parse(readFileSync(join(dir, 't', 'analysis.binding.json'), 'utf8'));
  assert.deepEqual([binding.analysis_sha256, binding.root_sha256], [analysisSha(s), index.root_sha256]);
  // The re-check takes the registration from the caller: a different registration (another currency list) is caught,
  // and an index that says formal against rows that do not is caught (review r8 §2.2 row 3: the index cannot vouch).
  const ok = recheckTables(published!, join(dir, 't'), s, analysisSha(s));
  assert.deepEqual(ok.problems, []);
  assert.ok(ok.checked.contrasts >= 1 && ok.checked.family === 1, JSON.stringify(ok.checked));
  const other = { ...s, currencies: ['USD'], family: { ...s.family, currency: 'USD' } };
  const swapped = recheckTables(published!, join(dir, 't'), other);
  assert.ok(swapped.problems.some(p => /made under registration/.test(p)) && swapped.problems.some(p => /table 2 rows are not the registered set/.test(p)), swapped.problems.join('\n'));
  // The same snapshot with a duplicate billing identity inside one attempt: the recount makes it pending, so a copy of
  // these tables that claims formal is refused by the re-check.
  const snap = loadPublished(published!, index.root_sha256);
  const reqPath = [...snap.files.keys()].find(p => p.endsWith('requests.jsonl'))!;
  const lines = snap.files.get(reqPath)!.toString('utf8').trim().split('\n').map(l => JSON.parse(l));
  const done = lines.filter(r => r.phase === 'completed');
  const twin = done.find(r => r.attempt_id === done[0].attempt_id && r.request_id !== done[0].request_id);
  assert.ok(twin, 'the first attempt has two replies');
  twin.response_id = done[0].response_id;
  snap.files.set(reqPath, Buffer.from(lines.map(r => JSON.stringify(r)).join('\n') + '\n'));
  const forged = publishSnapshot(join(dir, 'forged'), snap);
  const ds2 = verifySnapshot(loadPublished(forged.dir, forged.root_sha256), 'publishable');
  const facts2 = buildFacts(ds2, s);
  assert.equal(facts2.formal, false);
  assert.equal(summarizeDataset(ds2).gate.formal, false);
  const t2 = join(dir, 't2');
  const index2 = renderTables(facts2, s, t2);
  assert.equal(index2.formal, false);
  const consistent = recheckTables(forged.dir, t2, s);
  assert.ok(consistent.admission.some(a => /billing event\(s\) without a known cost/.test(a)), consistent.admission.join('\n'));
  assert.ok(!consistent.problems.some(p => /the index says formal/.test(p)), consistent.problems.join('\n'));
  const indexPath = join(t2, 'index.json');
  writeFileSync(indexPath, readFileSync(indexPath, 'utf8').replace('"formal": false', '"formal": true'));
  assert.ok(recheckTables(forged.dir, t2, s).problems.some(p => /the index says formal=true, the rows and the registration say false/.test(p)));
});

function fixtureSpec(tasks: string[], patch: Partial<AnalysisSpec> = {}): AnalysisSpec {
  return {
    ...draftSpec({
      cohort: 'r8-fixture', prices: readFileSync(join(ROOT, 'prices', 'scripted-test.json')), currencies: ['XTS'], model_routes: { scripted: 'scripted' },
      expected: { study: 's', release: 'fixture-1', benchmark: 'fixture', tasks: tasks.map(id => ({ id })), arms: ['L0', 'L1'], reps: 1, models: ['scripted'] },
      clusters: Object.fromEntries(tasks.map(t => [t, { cluster: `c-${t}`, stratum: 'fixture' }])), cluster_key: 'task_type', cluster_source: { kind: 'declared', note: 'fixture tasks' },
      contrasts: [pair('L1', 'L0')], family: { id: 'fixture', kind: 'declared', currency: 'XTS', members: [{ contrast: 'L1-L0', model: 'scripted' }] },
      bootstrap_seed: 'b', B: 200, permutation_seed: 'p', P: 200
    }),
    ...patch
  };
}

test('issue #147: the independent re-check refuses figures of a replay arm whose library the run record does not call proven', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-r8-replay-'));
  const library = freezeLibrary([{ name: 'task-x', family: null, description: 'Do x', inputs: [], steps: [{ kind: 'click', role: 'button', name: 'Go' }], sources: [], validity: 'connectivity-only', transfer: [] }], join(dir, 'library.json'));
  writePlan(join(dir, 'run'), { study: 's', release: 'fixture-1', benchmark: 'fixture', tasks: [{ id: 'order-lookup' }], arms: ['L2', 'L3'], reps: 1, models: ['scripted'], seed: 'r8-replay' });
  writeFileSync(join(dir, 'run.json'), JSON.stringify({ executor: 'sim', adapter: 'fixture', providers: { scripted: { kind: 'scripted' } }, prices: join(ROOT, 'prices', 'scripted-test.json'), library: library.path }));
  await runWorker(join(dir, 'run'), loadRunConfig(join(dir, 'run.json')), { worker: 0, workers: 1 });
  const base = fixtureSpec(['order-lookup']), s = { ...base, expected: { ...base.expected, arms: ['L2', 'L3'] as ArmId[] }, contrasts: [pair('L3', 'L2')], family: { ...base.family, members: [{ contrast: 'L3-L2', model: 'scripted' }] } };
  const { index, published } = tablesFromRun(join(dir, 'run'), s, join(dir, 't'));
  assert.equal(index.formal, true, index.reasons.join('; '));
  assert.match(readFileSync(join(dir, 't', '2.csv'), 'utf8'), /never shown to transfer/);
  assert.deepEqual(recheckTables(published!, join(dir, 't'), s).problems, []);
  // Tables made as if the library were proven, from the same rows: the re-check reads the run record itself.
  const ds = verifySnapshot(loadPublished(published!, index.root_sha256), 'publishable');
  const lie = { ...ds, run: { ...ds.run!, invariant: { ...ds.run!.invariant, library: { ...(ds.run!.invariant.library as object), validity: 'held-out-transfer' } } } } as VerifiedDataset;
  renderTables(buildFacts(lie, s), s, join(dir, 'lie'));
  const { problems } = recheckTables(published!, join(dir, 'lie'), s);
  assert.ok(problems.some(p => /table 2 scripted\/L3.*rows say none/.test(p)) && problems.some(p => /its replay arm stands on a library not shown to transfer/.test(p)), problems.join('\n'));
});

test('review r8 §7 item 1: the cross-batch analyser left-joins the registered blocks × arms, refuses a key in two batches, shares one draw table', async () => {
  // Synthetic: the registration expects t1, t2, t3 × L1, L0; batch A ran t1, batch B ran t2; t3 is a visible gap.
  const spec = registration({ tasks: ['t1', 't2', 't3'], arms: ['L1', 'L0'] });
  const a = dataset([{ task: 't1', arm: 'L1', cost: 1, business: 'success' }, { task: 't1', arm: 'L0', cost: 2, business: 'success' }], { root: 'a'.repeat(64) });
  const b = dataset([{ task: 't2', arm: 'L1', cost: 1, business: 'success' }, { task: 't2', arm: 'L0', cost: 2, business: 'failure' }], { root: 'b'.repeat(64) });
  const facts = crossBatchFacts([a, b], spec);
  assert.equal(facts.formal, true, facts.reasons.join('; '));
  assert.deepEqual(facts.roots, ['a'.repeat(64), 'b'.repeat(64)]);
  const out = join(mkdtempSync(join(tmpdir(), 'wm-r8-cross-')), 'tables');
  const index = renderTables(facts, spec, out, [], { scope: 'registration' });
  assert.deepEqual(index.coverage, { registered_cells: 6, cells_in_scope: 6, cells_present: 4, complete: false });
  const [h, ...t2rows] = parseCsv(readFileSync(join(out, '2.csv'), 'utf8'));
  assert.deepEqual(t2rows.map(r => [r[h.indexOf('arm')], r[h.indexOf('n_expected')], r[h.indexOf('n_planned')]]), [['L0', '3', '2'], ['L1', '3', '2']]);
  const gaps = readFileSync(join(out, 'gaps.csv'), 'utf8');
  assert.match(gaps, /t3.*not_in_scope/);
  // One draw table over the three registered clusters, whatever the batches held.
  assert.deepEqual(drawsFor(facts, spec, 'registration').clusters.map(c => c.id), ['c-t1', 'c-t2', 'c-t3']);
  // A coordinate key in two batches is refused.
  const again = dataset([{ task: 't1', arm: 'L1', cost: 9, business: 'success' }], { root: 'c'.repeat(64) });
  assert.throws(() => crossBatchFacts([a, again], spec), /planned in batch a{12} and batch c{12}/);
  // A batch that is not formal makes the whole analysis diagnostic.
  const bad = dataset([{ task: 't3', arm: 'L1', cost: 1, business: 'success', collide: true, requests: 2 }, { task: 't3', arm: 'L0', cost: 1, business: 'success' }], { root: 'd'.repeat(64) });
  assert.equal(crossBatchFacts([a, b, bad], spec).formal, false);

  // Real: two fixture batches (self-test executor), published, read back under their roots.
  const dir = mkdtempSync(join(tmpdir(), 'wm-r8-cross-run-'));
  const runs: Array<{ dir: string; root: string }> = [];
  for (const task of ['order-lookup', 'contact-edit']) {
    writePlan(join(dir, task), { study: 's', release: 'fixture-1', benchmark: 'fixture', tasks: [{ id: task }], arms: ['L0', 'L1'], reps: 1, models: ['scripted'], seed: `r8-${task}` });
    writeFileSync(join(dir, `${task}.json`), JSON.stringify({ executor: 'sim', adapter: 'fixture', providers: { scripted: { kind: 'scripted' } }, prices: join(ROOT, 'prices', 'scripted-test.json') }));
    await runWorker(join(dir, task), loadRunConfig(join(dir, `${task}.json`)), { worker: 0, workers: 1 });
    const { index: own, published } = tablesFromRun(join(dir, task), fixtureSpec(['order-lookup', 'contact-edit']), join(dir, `${task}-tables`));
    assert.equal(own.formal, true, own.reasons.join('; '));
    runs.push({ dir: published!, root: own.root_sha256 });
  }
  const fs = fixtureSpec(['order-lookup', 'contact-edit']);
  const both = tablesFromBatches(runs, fs, join(dir, 'all'), [], { expectedSha: analysisSha(fs) });
  assert.equal(both.index.formal, true, both.index.reasons.join('; '));
  assert.deepEqual([both.index.coverage.complete, both.index.confirmatory], [true, false], 'complete, but B = P = 200: no confirmatory conclusion');
  assert.throws(() => tablesFromBatches([runs[0], runs[0]], fs, join(dir, 'twice')), /same batch is given twice|planned in batch/);
});

test('review r8 §3.2: a registered sensitivity analysis repeats table 2 and the main contrasts without the excluded tasks, outside the family', () => {
  // t1 and t2 × L1, L0; the sensitivity analysis drops t2 (stand-in for #66 reference_host_mismatch).
  const spec = registration({ tasks: ['t1', 't2'], arms: ['L1', 'L0'], patch: { sensitivity: [{ id: 'without-t2', exclude_tasks: ['t2'], reason: 'reference_host_mismatch' }] } });
  assert.deepEqual(validateSpec(spec), []);
  assert.ok(validateSpec({ ...spec, sensitivity: [{ id: 'x', exclude_tasks: ['t9'], reason: 'r' }] }).some(p => /excludes task t9, which is not expected/.test(p)));
  const ds = dataset(['t1', 't2'].flatMap(task => [{ task, arm: 'L1' as ArmId, cost: 1, business: 'success' as const }, { task, arm: 'L0' as ArmId, cost: 2, business: 'success' as const }]));
  const out = join(mkdtempSync(join(tmpdir(), 'wm-r8-sens-')), 'tables');
  renderTables(buildFacts(ds, spec), spec, out);
  const [h2, ...primary] = parseCsv(readFileSync(join(out, '2.csv'), 'utf8'));
  const [hs, ...sens] = parseCsv(readFileSync(join(out, '2-sensitivity.csv'), 'utf8'));
  assert.deepEqual(primary.map(r => r[h2.indexOf('n_planned')]), ['2', '2'], 'primary rows keep both tasks');
  assert.deepEqual(sens.map(r => [r[hs.indexOf('sensitivity')], r[hs.indexOf('n_planned')], r[hs.indexOf('reason')]]), [['without-t2', '1', 'reference_host_mismatch'], ['without-t2', '1', 'reference_host_mismatch']]);
  const [hc, ...sc] = parseCsv(readFileSync(join(out, '2-sensitivity-contrasts.csv'), 'utf8'));
  assert.ok(sc.length > 0 && sc.every(r => r[hc.indexOf('holm_family')] === 'false' && r[hc.indexOf('p_holm')] === ''), 'outside the family');
  const [hf, ...fam] = parseCsv(readFileSync(join(out, '2-family.csv'), 'utf8'));
  assert.equal(fam.length, 1);
  assert.equal(fam[0][hf.indexOf('status')], 'tested');
});

test('review r8 §2.2 row 1: WebArena clusters are the pinned manifest\'s template text and site combination, one for one', t => {
  let raw: Buffer;
  try { raw = loadPinnedManifest(); } catch { t.skip('pinned test.raw.json not cached'); return; }
  const tasks = ['27', '399', '595'], clusters = webarenaClusterMap(raw, tasks);
  const spec = draftSpec({
    cohort: 'wa', prices: pricesFor(['flash']), currencies: ['USD'], model_routes: { flash: 'gateway:deepseek-flash' },
    expected: { study: 's', release: 'r', benchmark: 'webarena', tasks: tasks.map(id => ({ id })), arms: ['R', 'L0', 'L1', 'D', 'L2', 'L3'], reps: 3, models: ['flash'] },
    clusters, cluster_key: 'template_text', cluster_source: { kind: 'webarena-pinned-manifest', manifest_sha256: sha256(raw) },
    contrasts: MAIN_PAIRS.map(([a, b]) => pair(a, b)), family: { id: 'main', kind: 'webarena-main', currency: 'USD', members: MAIN_PAIRS.map(([a, b]) => ({ contrast: `${a}-${b}`, model: 'flash' })) },
    bootstrap_seed: 'b', B: 10_000, permutation_seed: 'p', P: 10_000
  });
  assert.deepEqual(validateSpec(spec), []);
  assert.deepEqual(clusterSourceProblems(spec, () => raw), []);
  assert.ok(Object.values(clusters).every(c => c.stratum === 'reddit' && /^tpl-[0-9a-f]{16}$/.test(c.cluster)));
  const swapped = { ...spec, clusters: { ...clusters, '27': clusters['399'] } };
  assert.ok(clusterSourceProblems(swapped, () => raw).some(p => /task 27: registered cluster/.test(p)));
  assert.ok(validateSpec({ ...spec, cluster_source: { kind: 'declared', note: 'x' } }).some(p => /pinned manifest/.test(p)));
  // One draw-table column per template text, whatever the number of tasks in it.
  assert.equal(drawTable(Object.values(clusters).map(c => ({ id: c.cluster, stratum: c.stratum })), { B: 10, seed: 'x', label: 'y' }).clusters.length, new Set(Object.values(clusters).map(c => c.cluster)).size);
});

test('review r8 §2.4 table 3: a reservation whose clock ran out before the dispatch is not a dispatched action', () => {
  // r8 §1 last DEADLINE case: dispatch row written, clock expired, the backend got 0 calls; 89b20f1 counted 1 dispatch
  // (and 1 failure). Rows: step 0 reserved and withdrawn (DEADLINE), step 1 recorded not dispatched (the tail);
  // a second call: step 0 dispatched and confirmed. Reserved 2, withdrawn 1, dispatched 1, confirmed 1, tail 1.
  const ds = dataset([{ task: 't1', arm: 'L0', cost: 1, business: 'failure' }]);
  const attempt = (ds.shards[0].attempts[0] as { attempt_id: string }).attempt_id, cell = ds.plan!.cells[0].key;
  const row = (x: Record<string, unknown>) => ({ type: 'atomic', attempt_id: attempt, cell, ...x });
  (ds.shards[0].actions as unknown[]).push(
    row({ action_id: 'c1', phase: 'dispatch', seq: 1, step: 0 }), row({ action_id: 'c1', phase: 'result', step: 0, action: 'not_dispatched', code: 'DEADLINE' }), row({ action_id: 'c1', phase: 'not_dispatched', step: 1, action: 'not_dispatched', code: 'DEADLINE' }),
    row({ action_id: 'c2', phase: 'dispatch', seq: 2, step: 0 }), row({ action_id: 'c2', phase: 'result', step: 0, action: 'ok' }));
  const c = buildFacts(ds, registration({ tasks: ['t1'], arms: ['L0', 'L1'] })).cells[0].counts;
  assert.deepEqual([c.atomic_reserved, c.atomic_withdrawn, c.atomic_dispatched, c.atomic_confirmed, c.atomic_failed, c.atomic_unknown, c.atomic_tail_not_dispatched], [2, 1, 1, 1, 0, 0, 1]);
});
