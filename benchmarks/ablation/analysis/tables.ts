import { canonicalSha256 } from '../canonical.js';
import { cellKey } from '../plan.js';
import { formatNano } from '../prices.js';
import type { ArmId } from '../types.js';
import { cellCost, pairKey, type CellFact, type FactSet } from './facts.js';
import { pairCells, type Block } from './pairing.js';
import { CONFIRMATORY_DRAWS, contrastArms, expectedBlocks, isTable3Contrast, type AnalysisSpec, type Contrast } from './spec.js';
import { bootstrapOn, drawTable, holm, pairedPermutation, wilson, type BootstrapResult, type DrawTable, type PermutationResult } from './stats.js';

/**
 * Tables 2-4 (review r6 §7.3; review r8 §2). Every table row carries its numerator and denominator as counts or integer
 * amounts, the display value apart, and the digest of the cell keys it was computed from (source index).
 * - Table 2 asks: what does one successful task cost, per site combination (and overall from totals), model, arm and
 *   reporting currency? Rows come from the expected cells of the scope (a whole arm or model nobody ran is a row with
 *   n_planned 0, not an absent row). Unit costs only from a formal, closed, gap-free group whose every cell has an
 *   amount in that currency; zero successes give the spending and "no finite unit cost".
 * - Paired contrasts: for a pair, two cost rows that answer different questions (review r8 §2.3): the per-block cost
 *   difference (mean, whole-cluster interval, sign-flip permutation p, Holm inside the registered family) and the ratio
 *   of cost per business success (estimate, interval, undefined share, quality judgement; no p: the permutation tests
 *   the per-block difference, not the ratio). A comparison that is not formal or not closed has every inference field
 *   empty in the main table; its comparable subset goes to the diagnostic table with the excluded blocks named.
 * - Every interval of one analysis reads the same draw table (stats.drawTable): models, arms, metrics and the quality
 *   gate (which reuses the business_success draws of the same comparison) see the same resampled clusters.
 * - Table 3 asks: where does the work go, and what do the mechanism contrasts, the two single openings and the 2×2
 *   interaction change? Ratios of group totals, never averages of per-cell ratios. Untimed attempts leave the time
 *   totals empty, never 0.
 * - Table 4 asks: when does a frozen library pay for its shared sources? Nested prefixes k = 1, 2, 5, 10 of one ordered
 *   sequence of new keys; three independent sources paid once in the actual ledger and carried in full by every
 *   counterfactual arm; the first observed crossover only, never on an input with gaps.
 */

const halfUp = (num: bigint, den: bigint) => (2n * num + den) / (2n * den);
export const sourceIndex = (cells: CellFact[]) => ({ source_cells: cells.length, source_cells_sha256: canonicalSha256(cells.map(c => c.key).sort()) });
const ALL_SITES = '*';
const sitesOf = (c: CellFact) => c.stratum ?? 'unclustered';

function group<T>(items: T[], key: (t: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of items) out.set(key(item), [...(out.get(key(item)) ?? []), item]);
  return new Map([...out].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** The scope of one analysis: a batch's own blocks, or every block the registration expects (cross-batch). */
export type Scope = 'batch' | 'registration';
export interface ExpectedCell { key: string; pair_key: string; benchmark: string; task_id: string; model: string; arm: string; stratum: string }

/** The cells that should be there: blocks of the scope × every registered arm. */
export function expectedCells(facts: FactSet, spec: AnalysisSpec, scope: Scope): ExpectedCell[] {
  const blocks = scope === 'registration'
    ? expectedBlocks(spec.expected)
    : [...new Map(facts.cells.map(c => [c.pair_key, { study: c.study, release: c.release, benchmark: c.benchmark, task_id: c.task_id, seed_position: c.seed_position, rep: c.rep, model: c.model }])).values()];
  return blocks.flatMap(b => spec.expected.arms.map(arm => ({ key: cellKey({ ...b, arm }), pair_key: pairKey(b), benchmark: b.benchmark, task_id: b.task_id, model: b.model, arm, stratum: spec.clusters?.[b.task_id]?.stratum ?? 'unclustered' })));
}

/** One draw table per analysis: the registered clusters of the blocks in scope (review r8 §2.3). */
export function drawsFor(facts: FactSet, spec: AnalysisSpec, scope: Scope = 'batch'): DrawTable {
  const tasks = new Set(expectedCells(facts, spec, scope).map(c => c.task_id));
  const clusters = [...tasks].map(t => spec.clusters?.[t]).filter((c): c is { cluster: string; stratum: string } => Boolean(c)).map(c => ({ id: c.cluster, stratum: c.stratum }));
  return drawTable(clusters, { B: spec.B, seed: spec.bootstrap_seed, label: 'clusters' });
}

// ---------------------------------------------------------------------------------------------------------------
// Table 2

export interface Table2Row {
  table: '2'; cohort: string; benchmark: string; sites: string; model: string; route: string; arm: string; currency: string;
  n_planned: number; n_started: number; n_sealed: number; n_verifiable: number; not_judgeable: number;
  s_business: number; s_strict: number; protocol_completed: number; conflicts: number; official_scored: number;
  attempts: number; quarantined: number;
  cost_total_nano: string | null; cost_sealed_nano: string | null; cost_sunk_nano: string | null; cost_gaps: number;
  business_per_planned: number | null; business_per_started: number | null; business_wilson95: [number, number] | null;
  /** Review r8 §2.1 item 3: the denominators are named (verifiable among sealed, started, planned). */
  verifiable_per_sealed: number | null; verifiable_per_started: number | null; verifiable_per_planned: number | null;
  cost_per_started: string | null; cost_per_business_success: string | null; cost_per_strict_success: string | null;
  unit_cost_note: string | null;
  /** Cells the scope expects in this group (blocks × this arm); n_planned below it is a whole arm or model missing. */
  n_expected: number;
  /** Started cells without an amount in this currency (priced in another one): the cost columns are then empty. */
  cost_missing_cells: number;
  /** Official score among the cells it scored (review r8 §2.1 item 3: coverage is not the score). */
  official_success: number; official_per_scored: number | null;
  formal: boolean;
  source_cells: number; source_cells_sha256: string;
}

export function table2(facts: FactSet, spec: AnalysisSpec, scope: Scope = 'batch'): Table2Row[] {
  const rows: Table2Row[] = [];
  const expected = expectedCells(facts, spec, scope), byKey = new Map(facts.cells.map(c => [c.key, c]));
  const strata = new Set(Object.values(spec.clusters ?? {}).map(c => c.stratum));
  const keyOf = (e: ExpectedCell, sites: string) => [e.benchmark, sites, e.model, e.arm].join('\0');
  const groups = new Map<string, ExpectedCell[]>();
  for (const e of expected) {
    for (const sites of strata.size > 1 ? [e.stratum, ALL_SITES] : [e.stratum]) groups.set(keyOf(e, sites), [...(groups.get(keyOf(e, sites)) ?? []), e]);
  }
  for (const [key, members] of [...groups].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const [benchmark, sites, model, arm] = key.split('\0');
    const cells = members.map(e => byKey.get(e.key)).filter((c): c is CellFact => Boolean(c));
    const sealed = cells.filter(c => c.sealed), started = cells.filter(c => c.started);
    const sB = sealed.filter(c => c.business === 'success').length, sS = sealed.filter(c => c.strict).length;
    const gaps = cells.reduce((n, c) => n + c.cost_gaps, 0);
    const notClosed = members.length - sealed.length, aboutHarness = sealed.filter(c => c.integrity || c.infrastructure).length;
    const routes = [...new Set(cells.map(c => c.route ?? 'unknown'))];
    const scored = sealed.filter(c => c.official !== null);
    for (const currency of spec.currencies) {
      const amounts = started.map(c => ({ c, amount: cellCost(c, currency) }));
      const missing = amounts.filter(a => a.amount === null).length;
      const sum = (xs: typeof amounts) => xs.reduce((s, a) => s + (a.amount ?? 0n), 0n);
      const costSealed = sum(amounts.filter(a => a.c.sealed)), costSunk = sum(amounts.filter(a => !a.c.sealed)), total = costSealed + costSunk;
      const withheld = !facts.formal ? `diagnostic: ${facts.reasons.join('; ')}`
        : missing ? `${missing} started cell(s) have no amount in ${currency} (priced in ${[...new Set(amounts.filter(a => a.amount === null).flatMap(a => a.c.cost_currencies))].join(', ')}; no conversion)`
        : notClosed ? `${notClosed} expected cell(s) not sealed: the group is not closed`
        : gaps ? `${gaps} billing event(s) without a known cost: known subtotal only`
        : aboutHarness ? `${aboutHarness} cell(s) sealed on an integrity or infrastructure verdict`
        : cells.find(c => c.replay_gap)?.replay_gap ?? null;
      const unit = (s: number) => withheld ? null : s > 0 ? formatNano(halfUp(total, BigInt(s))) : null;
      const money = (v: bigint) => (missing ? null : v.toString());
      rows.push({
        table: '2', cohort: spec.cohort, benchmark, sites, model, route: routes.join('|'), arm, currency,
        n_planned: cells.length, n_started: started.length, n_sealed: sealed.length, n_verifiable: sealed.filter(c => c.verifiable).length,
        not_judgeable: sealed.filter(c => c.business === 'not_judgeable').length,
        s_business: sB, s_strict: sS, protocol_completed: sealed.filter(c => c.protocol === 'completed').length,
        conflicts: sealed.filter(c => c.verifiable && (c.business === 'success') !== (c.protocol === 'completed')).length,
        official_scored: scored.length,
        attempts: cells.reduce((n, c) => n + c.attempts.length, 0), quarantined: cells.reduce((n, c) => n + c.quarantined, 0),
        cost_total_nano: money(total), cost_sealed_nano: money(costSealed), cost_sunk_nano: money(costSunk), cost_gaps: gaps,
        business_per_planned: cells.length ? sB / cells.length : null, business_per_started: started.length ? sB / started.length : null,
        business_wilson95: wilson(sB, started.length)?.wilson95 ?? null,
        verifiable_per_sealed: sealed.length ? sealed.filter(c => c.verifiable).length / sealed.length : null,
        verifiable_per_started: started.length ? sealed.filter(c => c.verifiable).length / started.length : null,
        verifiable_per_planned: cells.length ? sealed.filter(c => c.verifiable).length / cells.length : null,
        cost_per_started: withheld || !started.length ? null : formatNano(halfUp(total, BigInt(started.length))),
        cost_per_business_success: unit(sB), cost_per_strict_success: unit(sS),
        unit_cost_note: withheld ?? (sB === 0 ? `spent ${formatNano(total)} ${currency}, 0 / ${started.length}, no finite unit cost` : sS === 0 ? `no strict success (${sB} business success(es) without a completed done): no finite strict unit cost` : null),
        n_expected: members.length, cost_missing_cells: missing,
        official_success: scored.reduce((n, c) => n + (c.official as number), 0), official_per_scored: scored.length ? scored.reduce((n, c) => n + (c.official as number), 0) / scored.length : null,
        formal: withheld === null,
        ...sourceIndex(cells)
      });
    }
  }
  return rows;
}

// ---------------------------------------------------------------------------------------------------------------
// Paired contrasts (tables 2 and 3)

export interface ContrastRow {
  table: '2' | '3'; cohort: string; contrast: string; kind: Contrast['kind']; benchmark: string; model: string; metric: string; currency: string | null;
  blocks: number; comparable_blocks: number; closed: boolean;
  treatment_total: string | null; control_total: string | null;
  estimate: number | null; interval: [number, number] | null; undefined_share: number | null; conditional: boolean;
  p: number | null; p_method: PermutationResult['method'] | null; p_fraction: string | null; p_holm: number | null; holm_family: boolean;
  quality_gate: 'passed' | 'not_passed' | 'no_margin' | null;
  saving_rate: number | null; saving_note: string | null;
  gaps: number; formal: boolean; withheld: string | null;
  source_cells: number; source_cells_sha256: string;
}

/** The comparable subset of a comparison that is not formal (review r8 §2.2 row 4): descriptive only, excluded blocks named. */
export interface DiagnosticRow {
  table: '2-diagnostic' | '3-diagnostic'; cohort: string; contrast: string; benchmark: string; model: string; metric: string; currency: string | null;
  why: string; blocks: number; comparable_blocks: number; excluded_blocks: number; excluded_sha256: string; excluded_first: string;
  treatment_total: string | null; control_total: string | null; estimate: number | null; interval: [number, number] | null; undefined_share: number | null;
}

const success = (c: CellFact) => (c.business === 'success' ? 1 : 0);

/** Metrics of table 3 contrasts: per cell value (null when not observed). */
export const TABLE3_METRICS: Record<string, (c: CellFact) => number | null> = {
  requests: c => c.counts.requests, turns: c => c.counts.turns, tool_calls: c => c.counts.tool_calls, refused_calls: c => c.counts.refused_calls,
  atomic_dispatched: c => c.counts.atomic_dispatched, waits: c => c.counts.waits,
  wall_ms: c => (c.time.untimed_attempts ? null : c.time.wall_ms), model_ms: c => (c.time.untimed_attempts ? null : c.time.model_ms),
  dom_attributes_all: c => (c.dom.observed ? c.dom.attributes_all : null), business_success: success
};

/** Weights of the arms in the contrast: pair (+1, -1); 2×2 interaction Y(both) − Y(first) − Y(second) + Y(none). */
function weights(c: Contrast): Record<string, number> {
  return c.kind === 'pair' ? { [c.treatment]: 1, [c.control]: -1 } : { [c.both]: 1, [c.first]: -1, [c.second]: -1, [c.none]: 1 };
}

/** Per-block weighted total of a metric (null when a cell has no value). */
function blockValue(b: Block, w: Record<string, number>, metric: (c: CellFact) => number | null): number | null {
  let v = 0;
  for (const [arm, k] of Object.entries(w)) { const x = metric(b.cells[arm]); if (x === null) return null; v += k * x; }
  return v;
}

const meanOf = (vs: Array<number | null>) => (vs.length && vs.every(v => v !== null) ? (vs as number[]).reduce((a, b) => a + b, 0) / vs.length : null);
const NO_INFERENCE = { estimate: null, interval: null, undefined_share: null, conditional: false, p: null, p_method: null, p_fraction: null, p_holm: null, holm_family: false, quality_gate: null, saving_rate: null, saving_note: null } as const;
const fraction = (r: PermutationResult) => (r.p_fraction ? `${r.p_fraction.hits}/${r.p_fraction.patterns}` : r.method === 'monte-carlo+1' ? `(${r.hits}+1)/(${r.P}+1)` : null);

export interface ContrastOptions { table: '2' | '3'; contrasts: string[]; metrics: string[]; costs: boolean; scope?: Scope; draws?: DrawTable; /** false: rows outside the registered family (sensitivity analyses) */ family?: boolean }

/** Main rows and the diagnostic rows of the comparisons that are not formal. */
export function contrastTables(facts: FactSet, spec: AnalysisSpec, options: ContrastOptions): { rows: ContrastRow[]; diagnostic: DiagnosticRow[] } {
  const rows: ContrastRow[] = [], diagnostic: DiagnosticRow[] = [], table = options.table, scope = options.scope ?? 'batch';
  const draws = options.draws ?? drawsFor(facts, spec, scope);
  const expected = expectedCells(facts, spec, scope);
  const clusterOf = (task: string) => spec.clusters?.[task];
  const benchmark = spec.expected.benchmark;
  const models = scope === 'registration' ? spec.expected.models : [...new Set(facts.cells.map(c => c.model))].sort();
  for (const contrast of spec.contrasts.filter(c => options.contrasts.includes(c.id))) {
    const arms = contrastArms(contrast), w = weights(contrast);
    for (const model of models) {
      const cells = facts.cells.filter(c => arms.includes(c.arm as ArmId) && c.model === model);
      const keys = [...new Set(expected.filter(e => e.model === model).map(e => e.pair_key))];
      const { blocks, gaps, closed } = pairCells({ ...facts, cells }, arms, { expected: keys, clusterOf });
      const usable = blocks.filter(b => b.comparable), excluded = blocks.filter(b => !b.comparable).map(b => b.pair_key).sort();
      const used = usable.flatMap(b => Object.values(b.cells));
      const byCluster = group(usable, b => b.cluster ?? '');
      const itemsOf = (id: string) => byCluster.get(id) ?? [];
      const structural = !facts.formal ? `diagnostic: ${facts.reasons.length} run or registration reason(s)` : !closed ? `not closed: ${blocks.length - usable.length} of ${blocks.length} block(s) not comparable${gaps.some(g => g.code === 'cost_gap') ? ', cost gaps' : ''}` : null;
      const base = { table, cohort: spec.cohort, contrast: contrast.id, kind: contrast.kind, benchmark, model, blocks: blocks.length, comparable_blocks: usable.length, closed, gaps: gaps.length, ...sourceIndex(used) };
      const diag = (metric: string, currency: string | null, why: string, totals: [string, string] | null, boot: BootstrapResult): DiagnosticRow => ({
        table: `${table}-diagnostic`, cohort: spec.cohort, contrast: contrast.id, benchmark, model, metric, currency, why, blocks: blocks.length, comparable_blocks: usable.length,
        excluded_blocks: excluded.length, excluded_sha256: canonicalSha256(excluded), excluded_first: excluded.slice(0, 3).join(' '),
        treatment_total: totals?.[0] ?? null, control_total: totals?.[1] ?? null, estimate: boot.estimate, interval: boot.interval, undefined_share: boot.undefined_share
      });
      // The success difference: one set of draws for the business_success row and the quality gate (review r8 §2.3).
      const successBoot = bootstrapOn(draws, itemsOf, bs => meanOf(bs.map(b => blockValue(b, w, success))));
      for (const metric of options.metrics) {
        const f = TABLE3_METRICS[metric];
        const boot = metric === 'business_success' ? successBoot : bootstrapOn(draws, itemsOf, bs => meanOf(bs.map(b => blockValue(b, w, f))));
        const values = usable.map(b => blockValue(b, w, f));
        const totals: [string, string] | null = contrast.kind === 'pair' ? [contrast.treatment, contrast.control].map(arm => String(usable.reduce((s, b) => s + (f(b.cells[arm]) ?? 0), 0))) as [string, string] : null;
        const withheld = structural ?? (values.some(v => v === null) ? 'a block has no value of this metric' : null);
        if (withheld) {
          rows.push({ ...base, metric, currency: null, treatment_total: null, control_total: null, ...NO_INFERENCE, formal: false, withheld });
          if (usable.length) diagnostic.push(diag(metric, null, withheld, totals, boot));
          continue;
        }
        // A permutation test only for a pair at the randomisation unit; the 2×2 interaction gets its interval only.
        const perm = contrast.kind === 'pair' && values.every(v => Number.isInteger(v)) ? pairedPermutation(values, { P: spec.P, seed: spec.permutation_seed, label: `${contrast.id}/${benchmark}/${model}/${metric}` }) : null;
        rows.push({ ...base, metric, currency: null, treatment_total: totals?.[0] ?? null, control_total: totals?.[1] ?? null, estimate: boot.estimate, interval: boot.interval, undefined_share: boot.undefined_share, conditional: boot.conditional, p: perm?.p ?? null, p_method: perm?.method ?? null, p_fraction: perm ? fraction(perm) : null, p_holm: null, holm_family: false, quality_gate: null, saving_rate: null, saving_note: null, formal: true, withheld: null });
      }
      if (contrast.kind !== 'pair' || !options.costs) continue;
      for (const currency of spec.currencies) {
        const out = costRows({ usable, contrast, spec, currency, draws, itemsOf, successBoot, label: `${contrast.id}/${benchmark}/${model}` });
        const withheld = structural ?? out.missing;
        for (const r of out.rows) {
          if (withheld) {
            rows.push({ ...base, metric: r.metric, currency, treatment_total: null, control_total: null, ...NO_INFERENCE, formal: false, withheld });
            if (usable.length && !out.missing) diagnostic.push(diag(r.metric, currency, withheld, [r.treatment_total, r.control_total], r.boot));
          } else rows.push({ ...base, metric: r.metric, currency, treatment_total: r.treatment_total, control_total: r.control_total, estimate: r.boot.estimate, interval: r.boot.interval, undefined_share: r.boot.undefined_share, conditional: r.boot.conditional, p: r.perm?.p ?? null, p_method: r.perm?.method ?? null, p_fraction: r.perm ? fraction(r.perm) : null, p_holm: null, holm_family: false, quality_gate: r.gate, saving_rate: r.saving_rate, saving_note: r.saving_note, formal: true, withheld: null });
        }
      }
    }
  }
  if (table === '2' && options.family !== false) applyFamily(rows, spec);
  return { rows, diagnostic };
}

/** Main rows only (see contrastTables). */
export function contrastRows(facts: FactSet, spec: AnalysisSpec, options: ContrastOptions): ContrastRow[] {
  return contrastTables(facts, spec, options).rows;
}

/**
 * Two cost rows of one pair in one currency (review r8 §2.3): the ratio of cost per business success first, then the
 * per-block cost difference with its permutation test. The quality gate reads the success-difference draws the table
 * reports (successBoot), so the gate and the business_success row cannot disagree near the threshold.
 */
function costRows(x: { usable: Block[]; contrast: Extract<Contrast, { kind: 'pair' }>; spec: AnalysisSpec; currency: string; draws: DrawTable; itemsOf: (id: string) => Block[]; successBoot: BootstrapResult; label: string }) {
  const { usable, contrast: c, spec, currency } = x;
  const cost = (b: Block, arm: string) => cellCost(b.cells[arm], currency);
  const missing = usable.some(b => cost(b, c.treatment) === null || cost(b, c.control) === null) ? `a cell has no amount in ${currency} (priced in another currency; no conversion)` : null;
  const known = (b: Block, arm: string) => cost(b, arm) ?? 0n;
  const totals = [c.treatment, c.control].map(arm => usable.reduce((s, b) => s + known(b, arm), 0n).toString()) as [string, string];
  const ratio = (bs: Block[]) => {
    const [ct, cc] = [c.treatment, c.control].map(arm => bs.reduce((s, b) => s + known(b, arm), 0n));
    const [st, sc] = [c.treatment, c.control].map(arm => bs.reduce((s, b) => s + success(b.cells[arm]), 0));
    if (!st || !sc || cc === 0n) return null;
    return (Number(ct) / st) / (Number(cc) / sc);
  };
  const ratioBoot = bootstrapOn(x.draws, x.itemsOf, ratio);
  const diffs = usable.map(b => known(b, c.treatment) - known(b, c.control));
  const diffBoot = bootstrapOn(x.draws, x.itemsOf, bs => (bs.length ? bs.reduce((s, b) => s + Number(known(b, c.treatment) - known(b, c.control)), 0) / bs.length : null));
  const perm = missing ? null : pairedPermutation(diffs, { P: spec.P, seed: spec.permutation_seed, label: `${x.label}/cost/${currency}` });
  const gate: 'passed' | 'not_passed' | 'no_margin' = spec.quality_margin === null ? 'no_margin' : x.successBoot.interval !== null && x.successBoot.interval[0] >= -spec.quality_margin ? 'passed' : 'not_passed';
  const est = ratioBoot.estimate;
  const saving_note = gate === 'no_margin' ? 'no quality margin declared: quality difference and costs reported side by side, no saving claimed'
    : gate === 'not_passed' ? 'quality gate not passed: no saving claimed' : est === null ? 'a unit cost is not finite: no saving rate' : null;
  return {
    missing,
    rows: [
      { metric: 'cost_per_business_success_ratio', treatment_total: totals[0], control_total: totals[1], boot: ratioBoot, perm: null, gate, saving_rate: saving_note === null && est !== null ? 1 - est : null, saving_note },
      { metric: 'cost_per_block_diff_nano', treatment_total: totals[0], control_total: totals[1], boot: diffBoot, perm, gate: null, saving_rate: null, saving_note: null }
    ]
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The registered test family

export interface FamilyRow {
  table: '2-family'; cohort: string; family: string; contrast: string; model: string; currency: string; benchmark: string;
  status: 'tested' | 'placeholder'; reason: string | null; p: number | null; p_holm: number | null; reject: boolean;
  family_size: number; confirmatory: boolean; note: string;
}

/**
 * Holm over the registered family, left-joined (review r8 §2.3): every member is a row; a member without a formal
 * per-block cost difference in the family currency is a placeholder with p empty, counted as 1, so the family never
 * shrinks to the comparisons a batch happened to contain (one model missing used to halve the correction).
 */
export function familyRows(rows: ContrastRow[], spec: AnalysisSpec, coverage: { complete: boolean; why: string | null }): FamilyRow[] {
  const f = spec.family, benchmark = spec.expected.benchmark;
  const members = (f?.members ?? []).map(m => {
    const row = rows.find(r => r.table === '2' && r.metric === 'cost_per_block_diff_nano' && r.contrast === m.contrast && r.model === m.model && r.currency === f.currency && r.benchmark === benchmark);
    const reason = !row ? 'no row: the comparison is not in this analysis' : !row.formal ? row.withheld : row.p === null ? 'no test' : null;
    return { m, row, reason };
  });
  const adjusted = holm(members.map((x, i) => ({ id: String(i), p: x.reason === null ? x.row!.p : null })), spec.alpha);
  const confirmatory = coverage.complete && members.every(x => x.reason === null) && spec.B >= CONFIRMATORY_DRAWS && spec.P >= CONFIRMATORY_DRAWS;
  const note = confirmatory ? 'confirmatory: every registered member tested on the whole registered plan'
    : `no confirmatory conclusion: ${[!coverage.complete ? coverage.why ?? 'the registered plan is not complete' : null, members.some(x => x.reason !== null) ? `${members.filter(x => x.reason !== null).length} of ${members.length} member(s) are placeholders` : null, spec.B < CONFIRMATORY_DRAWS || spec.P < CONFIRMATORY_DRAWS ? `B=${spec.B}, P=${spec.P} below ${CONFIRMATORY_DRAWS}` : null].filter(Boolean).join('; ')}`;
  return members.map((x, i) => ({
    table: '2-family', cohort: spec.cohort, family: f.id, contrast: x.m.contrast, model: x.m.model, currency: f.currency, benchmark,
    status: x.reason === null ? 'tested' : 'placeholder', reason: x.reason, p: x.reason === null ? x.row!.p : null, p_holm: adjusted[i].p_holm, reject: adjusted[i].reject,
    family_size: members.length, confirmatory, note
  }));
}

function applyFamily(rows: ContrastRow[], spec: AnalysisSpec): void {
  const fam = familyRows(rows, spec, { complete: false, why: null });
  for (const x of fam) {
    if (x.status !== 'tested') continue;
    const row = rows.find(r => r.metric === 'cost_per_block_diff_nano' && r.contrast === x.contrast && r.model === x.model && r.currency === x.currency)!;
    row.p_holm = x.p_holm; row.holm_family = true;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Table 3 per-arm workload

export interface Table3Row {
  table: '3'; cohort: string; benchmark: string; sites: string; model: string; arm: string;
  cells_sealed: number; attempts: number; timed_attempts: number; untimed_attempts: number;
  requests: number; turns: number; tool_calls: number; refused_calls: number;
  atomic_reserved: number; atomic_withdrawn: number; atomic_dispatched: number; atomic_confirmed: number; atomic_failed: number; atomic_unknown: number; atomic_tail_not_dispatched: number; waits: number;
  /** Empty when any attempt of the group is untimed (review r8 §2.4 table 3: a missing time was added as 0). */
  wall_ms: number | null; model_ms: number | null; backoff_ms: number | null; tool_ms: number | null; other_ms: number | null; setup_ms: number;
  /** Wall time of the timed attempts only, labelled as a subtotal. */
  wall_ms_timed_subtotal: number;
  dom_observed: number; dom_attributes_all: number; dom_attributes_ref: number; dom_nodes_added: number; dom_nodes_removed: number; dom_frames_uncovered: number; dom_frames_partial: number;
  snapshot_observed: number; snapshot_eligible: number; snapshot_asked: number; snapshot_hit: number; read_observed: number; read_eligible: number; read_asked: number; read_hit: number;
  fallbacks: string; not_comparable_observations: number;
  source_cells: number; source_cells_sha256: string;
}

export function table3(facts: FactSet, spec: AnalysisSpec): Table3Row[] {
  return [...group(facts.cells.filter(c => c.started), c => [c.benchmark, sitesOf(c), c.model, c.arm].join('\0')).values()].map(cells => {
    const s = (f: (c: CellFact) => number) => cells.reduce((n, c) => n + f(c), 0);
    const untimed = s(c => c.time.untimed_attempts), timed = (f: (c: CellFact) => number) => (untimed ? null : s(f));
    const fallbacks: Record<string, number> = {};
    for (const c of cells) for (const o of [c.observations.snapshot, c.observations.read]) for (const [k, v] of Object.entries(o.fallback)) fallbacks[k] = (fallbacks[k] ?? 0) + v;
    return {
      table: '3', cohort: spec.cohort, benchmark: cells[0].benchmark, sites: sitesOf(cells[0]), model: cells[0].model, arm: cells[0].arm,
      cells_sealed: cells.filter(c => c.sealed).length, attempts: s(c => c.attempts.length), timed_attempts: s(c => c.time.timed_attempts), untimed_attempts: s(c => c.time.untimed_attempts),
      requests: s(c => c.counts.requests), turns: s(c => c.counts.turns), tool_calls: s(c => c.counts.tool_calls), refused_calls: s(c => c.counts.refused_calls),
      atomic_reserved: s(c => c.counts.atomic_reserved), atomic_withdrawn: s(c => c.counts.atomic_withdrawn), atomic_tail_not_dispatched: s(c => c.counts.atomic_tail_not_dispatched),
      atomic_dispatched: s(c => c.counts.atomic_dispatched), atomic_confirmed: s(c => c.counts.atomic_confirmed), atomic_failed: s(c => c.counts.atomic_failed), atomic_unknown: s(c => c.counts.atomic_unknown), waits: s(c => c.counts.waits),
      wall_ms: timed(c => c.time.wall_ms), model_ms: timed(c => c.time.model_ms), backoff_ms: timed(c => c.time.backoff_ms), tool_ms: timed(c => c.time.tool_ms), other_ms: timed(c => c.time.other_ms), setup_ms: s(c => c.time.setup_ms),
      wall_ms_timed_subtotal: s(c => c.time.wall_ms),
      dom_observed: s(c => c.dom.observed), dom_attributes_all: s(c => c.dom.attributes_all), dom_attributes_ref: s(c => c.dom.attributes_ref), dom_nodes_added: s(c => c.dom.nodes_added), dom_nodes_removed: s(c => c.dom.nodes_removed), dom_frames_uncovered: s(c => c.dom.frames_uncovered), dom_frames_partial: s(c => c.dom.frames_partial),
      snapshot_observed: s(c => c.observations.snapshot.observed), snapshot_eligible: s(c => c.observations.snapshot.eligible), snapshot_asked: s(c => c.observations.snapshot.asked), snapshot_hit: s(c => c.observations.snapshot.hit),
      read_observed: s(c => c.observations.read.observed), read_eligible: s(c => c.observations.read.eligible), read_asked: s(c => c.observations.read.asked), read_hit: s(c => c.observations.read.hit),
      fallbacks: Object.entries(fallbacks).sort().map(([k, v]) => `${k}=${v}`).join(';'), not_comparable_observations: s(c => c.not_comparable_observations),
      ...sourceIndex(cells)
    };
  });
}

/** Group-total ratio of a table 3 metric between two arms over the comparable blocks (never a mean of cell ratios). */
export function totalRatio(blocks: Block[], treatment: string, control: string, metric: (c: CellFact) => number | null): { treatment: number; control: number; ratio: number | null } | null {
  let t = 0, c = 0;
  for (const b of blocks.filter(x => x.comparable)) {
    const x = metric(b.cells[treatment]), y = metric(b.cells[control]);
    if (x === null || y === null) return null;
    t += x; c += y;
  }
  return { treatment: t, control: c, ratio: c === 0 ? null : t / c };
}

// ---------------------------------------------------------------------------------------------------------------
// Table 4: shared-source accounting with nested prefixes

export const TABLE4_ARMS = ['L2_redo', 'prompt_memory', 'L3'] as const;
export type Table4Arm = typeof TABLE4_ARMS[number];
export const PREFIXES = [1, 2, 5, 10] as const;

/** One (family, model, rep): three shared sources made with L2, then per counterfactual arm its own build and the ordered new keys. */
export interface FamilyInput {
  family: string; model: string; rep: number; currency: string;
  sources: Array<{ source: string; cost_nano: string | null; success: boolean }>;
  arms: Record<Table4Arm, {
    /** Induction / saving / indexing (0 for L2_redo) and the one validation slot (not a user order). */
    build: { cost_nano: string | null; ok: boolean };
    validation: { cost_nano: string | null; ok: boolean } | null;
    orders: Array<{ order: number; key: string; cost_nano: string | null; success: boolean; reused: boolean; fallback: boolean }>;
  }>;
}

export interface Table4Row {
  table: '4'; family: string; model: string; rep: number; arm: Table4Arm; k: number; currency: string;
  sources_nano: string | null; build_nano: string | null; prefix_nano: string | null;
  /** Warm-library marginal: the first k orders only (no sources, no build). */
  warm_marginal_nano: string | null;
  /** Counterfactual cumulative: all three sources + this arm's build and validation + the first k orders. */
  cumulative_nano: string | null;
  successes: number; opportunities: number; reused: number; reused_successes: number; fallbacks: number;
  build_ok: boolean; sources_ok: number; gaps: string[];
}

/**
 * What table 4 needs before a crossover can be named (review r8 §2.4 table 4: one source, ten orders with one key and a
 * failed validation still reported k=2 without a gap). Per (family, model, rep): one input row; three distinct
 * sources, each a business success; per arm ten orders with distinct keys, the same key sequence in every arm; L3 with
 * a build and a validation that both passed. "Not collected" (missing) and "tried and failed" are named apart.
 */
function familyInputGaps(f: FamilyInput, duplicate: boolean): { all: string[]; arm: Record<Table4Arm, string[]> } {
  const all: string[] = [];
  if (duplicate) all.push('this (family, model, rep) is given more than once');
  const ids = new Set(f.sources.map(s => s.source));
  if (f.sources.length !== 3 || ids.size !== 3) all.push(`sources: ${ids.size} distinct of ${f.sources.length} given, three independent ones required`);
  const failed = f.sources.filter(s => !s.success).length;
  if (failed) all.push(`sources: ${failed} tried and failed (fewer than three accepted: library build failed, orders fall back)`);
  const keysOf = (arm: Table4Arm) => [...f.arms[arm].orders].sort((x, y) => x.order - y.order).map(o => o.key);
  const reference = keysOf('L2_redo');
  const arm = Object.fromEntries(TABLE4_ARMS.map(a => {
    const g: string[] = [], keys = keysOf(a);
    if (keys.length !== PREFIXES.at(-1)) g.push(`${a}: ${keys.length} orders collected, ${PREFIXES.at(-1)} required`);
    if (new Set(keys).size !== keys.length) g.push(`${a}: ${keys.length - new Set(keys).size} repeated business key(s): not new keys`);
    if (keys.join('\0') !== reference.join('\0')) g.push(`${a}: not the same key sequence as L2_redo`);
    if (!f.arms[a].build.ok) g.push(`${a}: build tried and failed`);
    if (a === 'L3' && !f.arms[a].validation) g.push('L3: no validation slot collected');
    else if (f.arms[a].validation && !f.arms[a].validation!.ok) g.push(`${a}: validation on a new value tried and failed`);
    return [a, g];
  })) as Record<Table4Arm, string[]>;
  return { all, arm };
}

const nano = (v: string | null) => (v === null ? null : BigInt(v));
const add = (...vs: Array<bigint | null>) => (vs.some(v => v === null) ? null : vs.reduce<bigint>((a, b) => a + (b as bigint), 0n));

export function table4(families: FamilyInput[]): { rows: Table4Row[]; actual: Array<{ family: string; model: string; rep: number; currency: string; actual_nano: string | null; sources_counted: number }>; crossover: Array<{ model: string; currency: string; k: number | null; note: string }> } {
  const rows: Table4Row[] = [], actual: Array<{ family: string; model: string; rep: number; currency: string; actual_nano: string | null; sources_counted: number }> = [];
  const seen = new Map<string, number>();
  for (const f of families) seen.set(`${f.family}\0${f.model}\0${f.rep}`, (seen.get(`${f.family}\0${f.model}\0${f.rep}`) ?? 0) + 1);
  for (const f of [...families].sort((a, b) => (a.family + a.model + a.rep < b.family + b.model + b.rep ? -1 : 1))) {
    const checks = familyInputGaps(f, (seen.get(`${f.family}\0${f.model}\0${f.rep}`) ?? 0) > 1);
    const sources = add(...f.sources.map(s => nano(s.cost_nano)));
    let paid: bigint | null = sources;
    for (const arm of TABLE4_ARMS) {
      const a = f.arms[arm], orders = [...a.orders].sort((x, y) => x.order - y.order);
      const build = add(nano(a.build.cost_nano), a.validation ? nano(a.validation.cost_nano) : 0n);
      paid = add(paid, build, ...orders.map(o => nano(o.cost_nano)));
      for (const k of PREFIXES) {
        const prefix = orders.slice(0, k), prefixCost = add(...prefix.map(o => nano(o.cost_nano)));
        const gaps = [...checks.all, ...checks.arm[arm], ...(sources === null ? ['a source cost is unknown'] : []), ...(build === null ? ['a build or validation cost is unknown'] : []), ...(prefixCost === null ? ['an order cost is unknown'] : []), ...(prefix.length < k ? [`only ${prefix.length} orders`] : [])];
        rows.push({
          table: '4', family: f.family, model: f.model, rep: f.rep, arm, k, currency: f.currency,
          sources_nano: sources?.toString() ?? null, build_nano: build?.toString() ?? null, prefix_nano: prefixCost?.toString() ?? null,
          warm_marginal_nano: prefixCost?.toString() ?? null, cumulative_nano: add(sources, build, prefixCost)?.toString() ?? null,
          successes: prefix.filter(o => o.success).length, opportunities: prefix.length, reused: prefix.filter(o => o.reused).length,
          // Review r8 §2.4: a success that needed the fallback is not a reuse success.
          reused_successes: prefix.filter(o => o.reused && o.success && !o.fallback).length, fallbacks: prefix.filter(o => o.fallback).length,
          build_ok: a.build.ok && (a.validation?.ok ?? true), sources_ok: f.sources.filter(s => s.success).length, gaps
        });
      }
    }
    // The actual ledger: the three sources once, every arm's own build, validation and orders.
    actual.push({ family: f.family, model: f.model, rep: f.rep, currency: f.currency, actual_nano: paid?.toString() ?? null, sources_counted: 1 });
  }
  const crossover: Array<{ model: string; currency: string; k: number | null; note: string }> = [];
  for (const [key, rs] of group(rows, r => `${r.model}\0${r.currency}`)) {
    const [model, currency] = key.split('\0');
    let found: number | null = null, note = 'not observed at k = 1, 2, 5, 10 (no interpolation)';
    for (const k of PREFIXES) {
      const at = (arm: Table4Arm) => rs.filter(r => r.arm === arm && r.k === k);
      const total = (arm: Table4Arm) => at(arm).some(r => r.cumulative_nano === null || r.gaps.length) ? null : at(arm).reduce((s, r) => s + BigInt(r.cumulative_nano!), 0n);
      const ok = (arm: Table4Arm) => at(arm).reduce((s, r) => s + r.successes, 0);
      const [l3, redo] = [total('L3'), total('L2_redo')];
      if (l3 === null || redo === null) { note = `k=${k}: a cost is unknown or the input has gaps (${[...new Set([...at('L3'), ...at('L2_redo')].flatMap(r => r.gaps))].slice(0, 3).join('; ')}); nothing is claimed from here on`; break; }
      // Zero against zero is not a crossover (review r8 §2.4): the redo arm must have succeeded at least once.
      if (ok('L2_redo') > 0 && ok('L3') >= ok('L2_redo') && l3 <= redo) { found = k; note = `first observed at k=${k}: L3 ${formatNano(l3)} <= L2 redo ${formatNano(redo)} with ${ok('L3')} >= ${ok('L2_redo')} successes`; break; }
    }
    crossover.push({ model, currency, k: found, note });
  }
  return { rows, actual, crossover };
}
