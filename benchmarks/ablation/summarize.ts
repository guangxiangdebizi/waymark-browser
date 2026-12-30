import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AttemptEnded } from './attempts.js';
import { runAdmission } from './analysis/admission.js';
import { armById } from './arms.js';
import type { LibraryRecord } from './library.js';
import { replayGap } from './replayAdmission.js';
import { GAP_STATES, type EventState } from './costs.js';
import { publishSnapshot, readSnapshot } from './dataset.js';
import { formatNano } from './prices.js';
import type { PlanCell, VerdictRow } from './types.js';
import { verifySnapshot, type VerifiedDataset } from './verifyLedger.js';

/**
 * Tables from one verified dataset only (review r6 §2.4): the summary never reads the run directory; it consumes the
 * VerifiedDataset that verify-ledger built from one snapshot, so a row appended after the check cannot reach a table.
 * Every figure is a count or a sum of rows inside committed attempt records: costs from billing events (costs.ts,
 * independently recounted), tool calls and atomic actions from action rows, outcomes from sealed cells. A cell counts
 * once (its sealed verdict); its cost is every attempt's cost, quarantined attempts included; costs of started but
 * unsealed cells are listed apart as sunk.
 *
 * Formal gate: unit costs are produced only when the dataset verifies as publishable, no billing event is a gap, sources
 * are not mixed, and no cell is sealed on a verdict whose evidence did not hold together (integrity) or on an
 * infrastructure failure (those stay in the denominator and the cost, apart from model failures). Otherwise the
 * summary is diagnostic: counts, known subtotals and gaps, never a unit cost. A group with a reachability gap (arm R)
 * gets no unit cost either. The gate is analysis/admission.runAdmission, the one predicate the fact layer, the tables'
 * index and (re-derived) the independent re-check answer with too (review r8 §2.2 row 3).
 */

export interface Rate { k: number; n: number; rate: number; wilson95: [number, number] }

export function wilson(k: number, n: number, z = 1.959963984540054): Rate | null {
  if (n === 0) return null;
  const p = k / n, z2 = z * z, denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom, half = (z * Math.sqrt(p * (1 - p) / n + z2 / (4 * n * n))) / denom;
  return { k, n, rate: p, wilson95: [Math.max(0, center - half), Math.min(1, center + half)] };
}

function emptyGroup(model: string, arm: string) {
  return {
    model, arm, planned: 0, started: 0, sealed: 0, pending: 0,
    /** Planned cells of tasks this environment cannot run (a site not deployed, no business rule): never started, never failures. */
    missing_dependency: 0, verifiable: 0, not_judgeable: 0,
    /** Why a replay arm has no formal figure (replayAdmission.ts); null otherwise. */
    replay_gap: null as string | null,
    business_success: 0, protocol_completed: 0, strict_success: 0, conflicts: 0,
    strict_rate: null as Rate | null, business_rate: null as Rate | null, strict_per_started: null as number | null, strict_per_planned: null as number | null,
    attempts: { total: 0, quarantined: 0, harness_error: 0 },
    /** Cells sealed on a verdict that is not about the model: evidence that did not hold together, an infrastructure failure. */
    sealed_integrity: 0, sealed_infrastructure: 0,
    cost: { known_by_currency: {} as Record<string, string>, sunk_by_currency: {} as Record<string, string>, states: {} as Partial<Record<EventState, number>>, gaps: 0 },
    unit_cost: { strict: {} as Record<string, string>, business: {} as Record<string, string>, withheld: null as string | null },
    requests: 0, turns: 0, tool_calls: 0, refused_calls: 0, micro_actions: 0,
    /** Review r6 §2.2: transmissions that carried usage / valid usage; billing events; events priced; events allocated to a cell. */
    coverage: { transmissions: 0, usage_received: 0, usage_valid: 0, events: 0, events_priced: 0, events_allocated: 0 },
    wall: { attempts_timed: 0, attempts_untimed: 0, wall_ms: 0, model_wait_ms: 0, backoff_ms: 0, tool_ms: 0, other_ms: 0 },
    dom: { attempts_observed: 0, attributes_all: 0, attributes_ref: 0, nodes_added: 0, nodes_removed: 0, frames_uncovered: 0, frames_partial: 0 },
    reachability: { observations: 0, not_comparable: 0 },
    /** Review r6 §1: per tool, observations, those that could have hit (eligible), what they would have been, and the fallbacks of asked-for ones. */
    opportunities: { snapshot: emptyOpportunities(), read: emptyOpportunities() },
    navigation_blocked: 0
  };
}

function emptyOpportunities() {
  return { observed: 0, eligible: 0, would_delta: 0, would_unchanged: 0, asked: 0, hit: 0, fallback: {} as Record<string, number> };
}
export type GroupSummary = ReturnType<typeof emptyGroup>;

/** Background controls (controls.jsonl, sealed): one row per (attempt, timeline, control kind, policy). */
export interface ControlSummary { attempt_id: string; cell: string; kind: string; comparable: boolean; reason: string | null; duration_ms: number; attributes_all: number; attributes_ref: number; nodes_added: number; nodes_removed: number; frames_uncovered: number }

function summarizeControls(rows: Array<Record<string, unknown>>): ControlSummary[] {
  return rows.map(row => ({ attempt_id: String(row.attempt_id), cell: String(row.cell ?? ''), kind: String(row.kind), comparable: row.comparable === true, reason: (row.not_comparable as string | null | undefined) ?? null, duration_ms: Number(row.duration_ms) || 0, attributes_all: Number(row.attributes_all) || 0, attributes_ref: Number(row.attributes_ref) || 0, nodes_added: Number(row.nodes_added) || 0, nodes_removed: Number(row.nodes_removed) || 0, frames_uncovered: (row.frames_uncovered as unknown[] | undefined)?.length ?? 0 }));
}

const addNano = (map: Map<string, bigint>, currency: string, nano: bigint) => map.set(currency, (map.get(currency) ?? 0n) + nano);
const fmt = (map: Map<string, bigint>) => Object.fromEntries([...map].map(([currency, total]) => [currency, formatNano(total)]));

/** The tables of one verified dataset (publishable mode); reads nothing else. */
export function summarizeDataset(ds: VerifiedDataset) {
  const cells = ds.plan?.cells ?? [];
  const rows = { attempts: ds.shards.flatMap(s => s.attempts), actions: ds.shards.flatMap(s => s.actions), observations: ds.shards.flatMap(s => s.observations), manifests: ds.shards.flatMap(s => s.manifests), requests: ds.shards.map(s => ({ shard: s.name, rows: s.requests })) };
  const verdicts = new Map<string, VerdictRow>(ds.shards.flatMap(s => s.verdicts.map(v => [v.verdict_id, v] as const)));
  const billing = ds.billing;
  const cellOf = new Map<string, PlanCell>(cells.map(cell => [cell.key, cell]));
  const groupKey = (cell: PlanCell) => `${cell.coords.model}\0${cell.coords.arm}`;
  const groups = new Map<string, GroupSummary>();
  for (const cell of cells) { const key = groupKey(cell); if (!groups.has(key)) groups.set(key, emptyGroup(cell.coords.model, cell.coords.arm)); groups.get(key)!.planned++; }
  const blocked = new Set(ds.shards.flatMap(s => [...s.dependencies.keys()]));
  for (const cell of cells) if (blocked.has(cell.coords.task_id)) groups.get(groupKey(cell))!.missing_dependency++;
  const attemptCell = new Map<string, string>(), startedCells = new Set<string>(), sealedCells = new Set<string>();
  const groupOfCell = (key: string) => { const cell = cellOf.get(key); return cell ? groups.get(groupKey(cell)) : undefined; };
  for (const row of rows.attempts) {
    const g = groupOfCell(row.cell);
    if (!g) continue;
    if (row.type === 'attempt_started') { attemptCell.set(row.attempt_id, row.cell); g.attempts.total++; if (!startedCells.has(row.cell)) { startedCells.add(row.cell); g.started++; } }
    if (row.type === 'attempt_quarantined') g.attempts.quarantined++;
    if (row.type === 'attempt_ended') addTimings(g, row);
    if (row.type === 'cell_sealed' && !sealedCells.has(row.cell)) {
      sealedCells.add(row.cell); g.sealed++;
      if (row.verifiable) g.verifiable++; else g.not_judgeable++;
      if (row.business === 'success') g.business_success++;
      if (row.protocol === 'completed') g.protocol_completed++;
      if (row.success) g.strict_success++;
      if (row.verifiable && (row.business === 'success') !== (row.protocol === 'completed')) g.conflicts++;
      const v = verdicts.get(row.verdict_id);
      if (v?.integrity) g.sealed_integrity++;
      if (v?.infrastructure) g.sealed_infrastructure++;
    }
  }
  const groupOf = (attemptId: string) => groupOfCell(attemptCell.get(attemptId) ?? '');
  const known = new Map<GroupSummary, Map<string, bigint>>(), sunk = new Map<GroupSummary, Map<string, bigint>>();
  const bucket = (m: Map<GroupSummary, Map<string, bigint>>, g: GroupSummary) => m.get(g) ?? m.set(g, new Map()).get(g)!;
  for (const fact of billing.transmissions) {
    const g = groupOf(fact.attempt_id);
    if (!g) continue;
    g.requests++; g.coverage.transmissions++;
    if (fact.replied) g.turns++;
    if (fact.usage !== 'none' && fact.usage !== 'missing') g.coverage.usage_received++;
    if (fact.usage === 'valid') g.coverage.usage_valid++;
  }
  for (const event of billing.events) {
    // An event whose members span attempts is counted (as a gap) in every group it touches, never allocated.
    for (const g of new Set(event.attempts.map(groupOf).filter((x): x is GroupSummary => Boolean(x)))) {
      g.coverage.events++;
      g.cost.states[event.state] = (g.cost.states[event.state] ?? 0) + 1;
      if (GAP_STATES.includes(event.state)) g.cost.gaps++;
      if (event.state === 'priced') g.coverage.events_priced++;
      if (event.allocated) g.coverage.events_allocated++;
      if (event.state === 'priced' && event.allocated && event.cost !== null) addNano(bucket(sealedCells.has(event.allocated.cell) ? known : sunk, g), event.currency!, event.cost);
    }
  }
  for (const row of rows.actions) {
    const g = groupOf(String(row.attempt_id));
    if (!g) continue;
    if (row.type === 'call') { g.tool_calls++; if (row.refused) g.refused_calls++; }
    if (row.type === 'atomic' && row.phase === 'dispatch') g.micro_actions++;
  }
  for (const row of rows.observations) {
    const g = groupOf(String(row.attempt_id));
    if (!g) continue;
    if (row.type === 'tool_observation' && row.reachability) { g.reachability.observations++; if (!(row.reachability as { comparable: boolean }).comparable) g.reachability.not_comparable++; }
    if (row.type === 'tool_observation' && (row.kind === 'snapshot' || row.kind === 'read') && typeof row.eligible === 'boolean') {
      const o = g.opportunities[row.kind], asked = Boolean((row.requested as Record<string, boolean>)[row.kind === 'snapshot' ? 'since' : 'ifNoneMatch']);
      o.observed++;
      if (row.eligible) o.eligible++;
      if (row.would_mode === 'delta') o.would_delta++;
      if (row.would_mode === 'unchanged') o.would_unchanged++;
      if (asked) { o.asked++; if (row.mode !== 'full') o.hit++; }
      if (typeof row.fallback_reason === 'string') o.fallback[row.fallback_reason] = (o.fallback[row.fallback_reason] ?? 0) + 1;
    }
    if (row.type === 'navigation_guard') g.navigation_blocked += Number(row.blocked) || 0;
    if (row.type !== 'dom') continue;
    g.dom.attempts_observed++;
    for (const key of ['attributes_all', 'attributes_ref', 'nodes_added', 'nodes_removed'] as const) g.dom[key] += Number(row[key]) || 0;
    g.dom.frames_uncovered += (row.frames_uncovered as unknown[] | undefined)?.length ?? 0;
    g.dom.frames_partial += (row.frames_partial as unknown[] | undefined)?.length ?? 0;
  }
  // Review r8 §2.2: one admission predicate for the summary, the fact layer and the tables' index.
  const gate = runAdmission(ds);
  for (const c of cells) { const gap = replayGap(ds.run?.invariant, c.coords); if (gap) groups.get(groupKey(c))!.replay_gap ??= gap; }
  for (const g of groups.values()) finish(g, known.get(g) ?? new Map(), sunk.get(g) ?? new Map(), gate.formal);
  return { source_root_sha256: ds.root_sha256, gate, ledger_problems: ds.problems, labels: [...runLabels(rows, cells), ...dependencyLabels(ds)], groups: [...groups.values()], controls: summarizeControls(ds.controls), manifests: rows.manifests.length };
}

/** The summary of a run directory: one snapshot, verified as publishable, then tabled. */
export function summarizeRun(runDir: string) {
  return summarizeDataset(verifySnapshot(readSnapshot(runDir), 'publishable'));
}

function finish(g: GroupSummary, known: Map<string, bigint>, sunk: Map<string, bigint>, formal: boolean): void {
  g.pending = g.started - g.sealed;
  g.strict_rate = wilson(g.strict_success, g.sealed);
  g.business_rate = wilson(g.business_success, g.sealed);
  g.strict_per_started = g.started ? g.strict_success / g.started : null;
  g.strict_per_planned = g.planned ? g.strict_success / g.planned : null;
  g.wall.other_ms = g.wall.wall_ms - g.wall.model_wait_ms - g.wall.backoff_ms - g.wall.tool_ms;
  g.cost.known_by_currency = fmt(known);
  g.cost.sunk_by_currency = fmt(sunk);
  g.unit_cost.withheld = !formal ? 'diagnostic summary (see gate)' : g.reachability.not_comparable ? `${g.reachability.not_comparable} observation(s) not comparable (reachability gap)` : g.replay_gap;
  if (g.unit_cost.withheld) return;
  for (const [currency, total] of known) {
    for (const [kind, successes] of [['strict', g.strict_success], ['business', g.business_success]] as const) {
      const n = BigInt(successes);
      // Rounded half up to the nano unit (1e-9 of the currency).
      g.unit_cost[kind][currency] = successes > 0 ? formatNano((2n * total + n) / (2n * n)) : `spent ${formatNano(total)} ${currency}, 0 / ${g.sealed}, no finite unit cost`;
    }
  }
}

function addTimings(g: GroupSummary, row: AttemptEnded): void {
  if (row.outcome === 'harness_error') g.attempts.harness_error++;
  if (!row.timings || row.counts === null) { g.wall.attempts_untimed++; return; }
  g.wall.attempts_timed++;
  g.wall.wall_ms += row.timings.wall_ms; g.wall.model_wait_ms += row.timings.model_wait_ms; g.wall.backoff_ms += row.timings.backoff_ms ?? 0; g.wall.tool_ms += row.timings.tool_ms;
}

/** What the planned tasks still miss, by reason, so a partial run is never read as a complete one. */
function dependencyLabels(ds: VerifiedDataset): string[] {
  const tasks = new Map(ds.shards.flatMap(s => [...s.dependencies])), by = new Map<string, number>();
  for (const row of tasks.values()) for (const reason of row.reasons) by.set(reason, (by.get(reason) ?? 0) + 1);
  if (!tasks.size) return [];
  const cells = (ds.plan?.cells ?? []).filter(c => tasks.has(c.coords.task_id)).length;
  return [`MISSING DEPENDENCY: ${tasks.size} planned task(s), ${cells} cell(s), did not run here and are not failures: ${[...by].sort((a, b) => b[1] - a[1]).map(([reason, n]) => `${reason} (${n})`).join('; ')}`];
}

/** What the figures of a replay arm stand on (issue #147). */
function replayLabel(library: Partial<LibraryRecord> | null | undefined): string {
  const scripts = Object.entries(library?.scripts ?? {}), passed = scripts.filter(([, v]) => v === 'held-out-transfer').map(([name]) => name);
  if (library?.validity === 'held-out-transfer') return `L3 HELD-OUT TRANSFER: every script offered (${passed.join(', ')}) was learned on other tasks and passed the verifier on values none of its sources had.`;
  if (library?.validity === 'no-scripts') return 'L3 WITHOUT SCRIPTS: the library offers none, so the arm shows what looking into it costs, not reuse.';
  return 'L3 CONNECTIVITY ONLY: the replay library holds a script that was never tried on held-out values; L3 figures show the replay path works, not that scripts transfer (issue #147).';
}

function runLabels(rows: { requests: Array<{ rows: Array<{ phase: string; synthetic?: boolean }> }>; manifests: Array<Record<string, unknown>> }, cells: PlanCell[]): string[] {
  const labels: string[] = [];
  if (rows.requests.some(s => s.rows.some(row => row.phase === 'sent' && row.synthetic))) labels.push('SYNTHETIC USAGE: requests from the scripted provider; usage numbers are request/reply bytes, not provider tokens.');
  if (rows.manifests.some(m => m.executor === 'sim')) labels.push('SELF-TEST EXECUTOR: no browser and no model actions (executor "sim").');
  if (rows.manifests.some(m => (m.price_table as { synthetic?: boolean } | undefined)?.synthetic)) labels.push('TEST PRICES: currency XTS, not a real price table.');
  if (rows.manifests.some(m => (m.settings as { sites?: { substitute_engine?: boolean } } | undefined)?.sites?.substitute_engine)) labels.push('SUBSTITUTE SITES: the site copies are the test sites of this repository, not the benchmark\'s images.');
  if (cells.some(cell => armById(cell.coords.arm).replay)) labels.push(replayLabel(rows.manifests.at(-1)?.library as Partial<LibraryRecord> | null | undefined));
  return labels;
}

const pct = (r: Rate | null) => r ? `${(100 * r.rate).toFixed(1)}% [${(100 * r.wilson95[0]).toFixed(1)}, ${(100 * r.wilson95[1]).toFixed(1)}]` : 'n/a';
const money = (m: Record<string, string>) => Object.entries(m).map(([c, v]) => v.startsWith('spent') ? v : `${v} ${c}`).join('; ') || '—';

export function summaryMarkdown(summary: ReturnType<typeof summarizeRun>): string {
  const head = ['# Ablation summary', '', `Source: dataset root ${summary.source_root_sha256}`, '', summary.gate.formal ? '> FORMAL: the ledger verifies as publishable and every request has a known cost.' : `> DIAGNOSTIC ONLY, no unit costs: ${summary.gate.reasons.join('; ')}`, ...summary.labels.map(label => `> ${label}`), ''];
  const G = summary.groups;
  const outcomes = ['| model | arm | planned | started | sealed | pending | not judgeable | business success | done completed | strict success | conflicts | strict (Wilson 95%) |', '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|',
    ...G.map(g => `| ${g.model} | ${g.arm} | ${g.planned} | ${g.started} | ${g.sealed} | ${g.pending} | ${g.not_judgeable} | ${g.business_success} | ${g.protocol_completed} | ${g.strict_success} | ${g.conflicts} | ${pct(g.strict_rate)} |`)];
  const costs = ['', '| model | arm | known cost (sealed cells) | sunk (unsealed cells) | requests without known cost | cost / strict success | cost / business success |', '|---|---|---|---|---:|---|---|',
    ...G.map(g => `| ${g.model} | ${g.arm} | ${money(g.cost.known_by_currency)} | ${money(g.cost.sunk_by_currency)} | ${g.cost.gaps} | ${g.unit_cost.withheld ? `withheld: ${g.unit_cost.withheld}` : money(g.unit_cost.strict)} | ${g.unit_cost.withheld ? 'withheld' : money(g.unit_cost.business)} |`)];
  const work = ['', '| model | arm | requests | reply turns | tool calls | refused calls | atomic actions | usage received / valid of transmissions; events priced / allocated of events | blocked requests | R not comparable |', '|---|---|---:|---:|---:|---:|---:|---|---:|---:|',
    ...G.map(g => `| ${g.model} | ${g.arm} | ${g.requests} | ${g.turns} | ${g.tool_calls} | ${g.refused_calls} | ${g.micro_actions} | ${g.coverage.usage_received} / ${g.coverage.usage_valid} of ${g.coverage.transmissions}; ${g.coverage.events_priced} / ${g.coverage.events_allocated} of ${g.coverage.events} | ${g.navigation_blocked} | ${g.reachability.not_comparable} |`)];
  const time = ['', '| model | arm | attempts timed (untimed) | wall ms | model ms | backoff ms | tool ms | other ms | DOM attrs (all) | DOM attrs (ref) | nodes added | nodes removed | frames not covered / partial |', '|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|',
    ...G.map(g => `| ${g.model} | ${g.arm} | ${g.wall.attempts_timed} (${g.wall.attempts_untimed}) | ${g.wall.wall_ms} | ${g.wall.model_wait_ms} | ${g.wall.backoff_ms} | ${g.wall.tool_ms} | ${g.wall.other_ms} | ${g.dom.attributes_all} | ${g.dom.attributes_ref} | ${g.dom.nodes_added} | ${g.dom.nodes_removed} | ${g.dom.frames_uncovered} / ${g.dom.frames_partial} |`)];
  const controls = summary.controls.length ? ['', 'Background controls are window totals per attempt timeline, not an attribution of the attempts\' changes to the engine; a control that does not match its attempt\'s timeline or end state is not comparable.', '', '| attempt | background control | comparable | ms | DOM attrs (all) | DOM attrs (ref) | nodes added | nodes removed | frames not covered |', '|---|---|---|---:|---:|---:|---:|---:|---:|',
    ...summary.controls.map(c => `| ${c.attempt_id.slice(0, 8)} | ${c.kind} | ${c.comparable ? 'yes' : `no: ${c.reason ?? ''}`} | ${c.duration_ms} | ${c.attributes_all} | ${c.attributes_ref} | ${c.nodes_added} | ${c.nodes_removed} | ${c.frames_uncovered} |`)] : [];
  return [...head, ...outcomes, ...costs, ...work, ...time, ...controls, ''].join('\n');
}

/**
 * Writes summary.json / summary.md from one snapshot; a formal summary's snapshot is published first
 * (published/<root>/), and the summary names that root, so the tables can be rebuilt from the immutable copy.
 */
export function writeSummary(runDir: string): ReturnType<typeof summarizeRun> & { published: string | null } {
  const snap = readSnapshot(runDir);
  const summary = summarizeDataset(verifySnapshot(snap, 'publishable'));
  const published = summary.gate.formal ? publishSnapshot(runDir, snap).dir : null;
  const out = { ...summary, published };
  writeFileSync(join(runDir, 'summary.json'), JSON.stringify(out, null, 2) + '\n');
  writeFileSync(join(runDir, 'summary.md'), summaryMarkdown(summary));
  return out;
}
