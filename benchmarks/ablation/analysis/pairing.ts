import { pairKey, PAIR_FIELDS, type CellFact, type FactSet } from './facts.js';

/**
 * Pairing (review r6 §7.2; review r8 §2.1 item 2). Question: which cells can be compared arm against arm? Invariants:
 * - The pairing key is study, release, benchmark, task, seed position, rep, model; arms are columns.
 * - Left join from the expected blocks × arms (the registration's frozen plan, restricted to the scope: a batch's own
 *   blocks, or every registered block across batches): a block nobody ran, an arm no plan has, a cell planned twice,
 *   unsealed, sealed on an integrity or infrastructure verdict, with a cost gap, a reachability gap, no cluster, a
 *   missing or different initial-state witness, a missing or unexpected reported model, all become gap rows; nothing is
 *   dropped by an inner join. Not judgeable stays in the block (not a success) and is listed as a gap.
 * - Review r8 §2.1: the initial state and the reported model are checked per cell, not only "more than one distinct
 *   value" (none, some missing, or all equal but not the frozen witness were all comparable before).
 * - A block is `complete` when every arm has exactly one sealed cell, and `comparable` when it is complete and nothing
 *   says the arms started from different states, ran other models, or lack the cluster the resampling needs. A
 *   contrast with any incomplete or not comparable block is not closed (no formal estimate).
 */

export type GapCode = 'not_in_scope' | 'not_planned' | 'missing_dependency' | 'not_started' | 'not_sealed' | 'duplicated' | 'not_judgeable' | 'integrity' | 'infrastructure'
  | 'initial_state_drift' | 'initial_state_unwitnessed' | 'initial_state_mismatch' | 'model_drift' | 'model_unreported' | 'model_unexpected' | 'no_cluster' | 'cost_gap' | 'reachability_gap' | 'replay_gap';
export interface Gap { pair_key: string; arm: string | null; code: GapCode; detail: string }
export interface Block { pair_key: string; task_id: string; model: string; cluster: string | null; stratum: string | null; cells: Record<string, CellFact>; complete: boolean; comparable: boolean; gaps: GapCode[] }

/** Codes that make a block not comparable (the others are reported and decided per metric: cost gaps, not judgeable). */
export const NOT_COMPARABLE: readonly GapCode[] = ['not_in_scope', 'initial_state_drift', 'initial_state_unwitnessed', 'initial_state_mismatch', 'model_drift', 'model_unreported', 'model_unexpected', 'no_cluster', 'integrity', 'infrastructure', 'reachability_gap', 'duplicated', 'replay_gap'];

const parsePairKey = (key: string) => Object.fromEntries(key.split('/').map((v, i) => [PAIR_FIELDS[i], decodeURIComponent(v)])) as Record<(typeof PAIR_FIELDS)[number], string>;

/**
 * Pairs the cells of `arms`. `expected` (pair keys) are the blocks that must be there: a block without any cell is a
 * gap per arm (`not_in_scope`), not a missing row. `clusterOf` gives a missing block its cluster (from the registration).
 */
export function pairCells(facts: FactSet, arms: readonly string[], options: { expected?: readonly string[]; clusterOf?: (taskId: string) => { cluster: string; stratum: string } | undefined } = {}): { blocks: Block[]; gaps: Gap[]; closed: boolean } {
  const byKey = new Map<string, CellFact[]>();
  for (const key of options.expected ?? []) byKey.set(key, []);
  for (const cell of facts.cells) if (arms.includes(cell.arm)) byKey.set(cell.pair_key, [...(byKey.get(cell.pair_key) ?? []), cell]);
  const blocks: Block[] = [], gaps: Gap[] = [];
  for (const [key, cells] of [...byKey].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const add = (arm: string | null, code: GapCode, detail: string) => { gaps.push({ pair_key: key, arm, code, detail }); return code; };
    const codes: GapCode[] = [], picked: Record<string, CellFact> = {};
    if (!cells.length) {
      for (const arm of arms) codes.push(add(arm, 'not_in_scope', 'an expected block of the registration: no batch planned it'));
      const k = parsePairKey(key), where = options.clusterOf?.(k.task_id);
      blocks.push({ pair_key: key, task_id: k.task_id, model: k.model, cluster: where?.cluster ?? null, stratum: where?.stratum ?? null, cells: {}, complete: false, comparable: false, gaps: codes });
      continue;
    }
    for (const arm of arms) {
      const of = cells.filter(c => c.arm === arm);
      if (!of.length) { codes.push(add(arm, 'not_planned', 'no plan cell for this arm')); continue; }
      if (of.length > 1) { codes.push(add(arm, 'duplicated', `${of.length} cells`)); continue; }
      const c = of[0];
      if (!c.started && c.missing_dependency) codes.push(add(arm, 'missing_dependency', c.missing_dependency));
      else if (!c.started) codes.push(add(arm, 'not_started', 'planned, no attempt'));
      else if (!c.sealed) codes.push(add(arm, 'not_sealed', `${c.attempts.length} attempt(s), not sealed (known cost is sunk)`));
      else picked[arm] = c;
      if (c.sealed && c.business === 'not_judgeable') codes.push(add(arm, 'not_judgeable', 'kept in the denominator, not a success'));
      if (c.integrity) codes.push(add(arm, 'integrity', 'sealed on evidence that did not hold together'));
      if (c.infrastructure) codes.push(add(arm, 'infrastructure', 'sealed on a harness or environment failure'));
      if (c.replay_gap) codes.push(add(arm, 'replay_gap', c.replay_gap));
      if (c.cost_gaps) codes.push(add(arm, 'cost_gap', `${c.cost_gaps} billing event(s) without a known cost`));
      if (c.not_comparable_observations) codes.push(add(arm, 'reachability_gap', `${c.not_comparable_observations} observation(s) not comparable`));
      if (c.sealed && !c.initial_sha256.length) codes.push(add(arm, 'initial_state_unwitnessed', 'sealed without an initial-state witness'));
      if (c.sealed && c.expected_initial_sha256 !== null && c.initial_sha256.some(x => x !== c.expected_initial_sha256)) codes.push(add(arm, 'initial_state_mismatch', `witness ${c.initial_sha256.join(',').slice(0, 24)} is not the frozen ${c.expected_initial_sha256.slice(0, 12)}`));
      if (c.sealed && c.counts.turns > 0 && !c.models_reported.length) codes.push(add(arm, 'model_unreported', `${c.counts.turns} reply turn(s), no reported model`));
      if (c.models_unexpected.length) codes.push(add(arm, 'model_unexpected', `reported ${c.models_unexpected.join(', ')}`));
    }
    const sealed = Object.values(picked);
    const initial = new Set(sealed.flatMap(c => c.initial_sha256));
    if (initial.size > 1) codes.push(add(null, 'initial_state_drift', `${initial.size} different initial states`));
    const models = new Set(sealed.flatMap(c => c.models_reported));
    if (models.size > 1) codes.push(add(null, 'model_drift', `reported models ${[...models].join(', ')}`));
    const first = cells[0];
    if (first.cluster === null) codes.push(add(null, 'no_cluster', `task ${first.task_id} has no registered cluster`));
    const complete = arms.every(a => picked[a]);
    blocks.push({ pair_key: key, task_id: first.task_id, model: first.model, cluster: first.cluster, stratum: first.stratum, cells: picked, complete, comparable: complete && !codes.some(c => NOT_COMPARABLE.includes(c)), gaps: codes });
  }
  return { blocks, gaps, closed: blocks.length > 0 && blocks.every(b => b.comparable) && !gaps.some(g => g.code === 'cost_gap') };
}

export { pairKey };
