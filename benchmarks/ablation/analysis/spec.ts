import { readFileSync } from 'node:fs';
import { canonicalSha256, sha256 } from '../canonical.js';
import { validatePlanConfig } from '../plan.js';
import { PROTOCOL_ID, PROTOCOL_SHA256 } from '../protocol.js';
import type { ArmId } from '../types.js';
import { loadPinnedManifest, RAW_MANIFEST_SHA256 } from '../webarena/pin.js';
import { parseRawManifest, siteKey, templateClusterId } from '../webarena/rawManifest.js';
import { RNG_VERSION } from './stats.js';

/**
 * The analysis registration (review r6 §7.2 S1; r3b common item 5; review r8 §2, §7 item 1). Question: which
 * protocol, price basis, currency, expected blocks and arms, routes, clusters, contrasts, test family, seeds and
 * policies were fixed before any result was seen? Invariants:
 * - One object. Every table, the index, the binding and the independent re-check are computed from it and a verified
 *   dataset only. Its digest (canonical JSON, SHA-256) is given from outside (the external read-only registry): the
 *   tables refuse a registration whose digest is not that value, and an output directory is made once.
 * - It is complete or nothing formal comes out: a missing or different item (protocol, price basis, reporting
 *   currency, a route, a planned task without a cluster, a WebArena cluster map that is not the pinned manifest's
 *   template text and site combination one for one, a family that is not the frozen ten comparisons) leaves the rows
 *   in place, labelled diagnostic, with every inference field empty. Nothing falls back (no per-block cluster, no
 *   default currency amount of 0, no family rebuilt from the rows that happened to appear).
 * - `expected` is the whole frozen plan (all batches): blocks × arms are left-joined from it, so a missing arm, model
 *   or block is a visible gap, never a smaller denominator.
 */

export const ANALYSIS_SCHEMA = 'wm-ablation-analysis/2' as const;
/** Version of the table code the registration was written for; another version is not this analysis. */
export const TABLES_VERSION = 'wm-ablation-tables/2' as const;
/** Review r8 §2.3: 10,000 cluster draws and permutations (r3b item 5) before a family conclusion is confirmatory. */
export const CONFIRMATORY_DRAWS = 10_000;

export type Contrast =
  | { id: string; kind: 'pair'; treatment: ArmId; control: ArmId }
  | { id: string; kind: 'interaction_2x2'; both: ArmId; first: ArmId; second: ArmId; none: ArmId };

export interface FamilyMember { contrast: string; model: string }
/** The whole frozen plan's coordinates (a plan config without its randomisation seed). */
export interface ExpectedPlan { study: string; release: string; benchmark: string; tasks: Array<{ id: string; seeds?: number }>; arms: ArmId[]; reps: number; models: string[] }

export interface AnalysisSpec {
  schema: typeof ANALYSIS_SCHEMA;
  cohort: string;
  primary_outcome: 'business';
  /** The experiment protocol the runs must have been made under (protocol.ts). */
  protocol: { id: string; sha256: string };
  /** Which account the costs are: the ledger's time-of-day reference, priced from this frozen table (bytes digest). */
  price_basis: { account: 'ledger_time_of_day_reference'; table_version: string; table_sha256: string };
  /** Reporting currencies: equal to the price table's currency of every planned model; never converted. */
  currencies: string[];
  expected: ExpectedPlan;
  /** Plan model id -> route, compared with the route the verified run record names (not taken from here). */
  model_routes: Record<string, string>;
  /** Task id -> resampling cluster and stratum, for every expected task. */
  clusters: Record<string, { cluster: string; stratum: string }>;
  cluster_key: 'template_text' | 'task_type' | 'family';
  /** WebArena: the map must be the pinned manifest's (template text, site combination) one for one. */
  cluster_source: { kind: 'webarena-pinned-manifest'; manifest_sha256: string } | { kind: 'declared'; note: string };
  contrasts: Contrast[];
  /**
   * The Holm family: the per-block cost difference of these (contrast, model) pairs in one currency. 'webarena-main'
   * is exactly every expected model × MAIN_PAIRS (2 × 5 = 10); it never shrinks to what a batch happened to contain.
   */
  family: { id: string; kind: 'webarena-main' | 'declared'; currency: string; members: FamilyMember[] };
  /**
   * Sensitivity analyses declared before results (review r8 §3.2: the same batch without the tasks whose official
   * reference cannot be met on the copy, e.g. #66 reference_host_mismatch). Each repeats table 2 and the main
   * contrasts without `exclude_tasks`, labelled with its id; the primary rows stay, and none of it is in the family.
   */
  sensitivity: Array<{ id: string; exclude_tasks: string[]; reason: string }>;
  weights: 'instance';
  bootstrap_seed: string;
  B: number;
  permutation_seed: string;
  P: number;
  alpha: number;
  quality_margin: number | null;
  invalid_policy: 'not_judgeable_kept_in_denominator';
  missing_policy: 'gap_row_no_formal_estimate';
  rng: typeof RNG_VERSION;
  versions: { tables: typeof TABLES_VERSION };
}

/** The pre-declared WebArena main family (r3b item 5): L0−R, L1−L0, D−L1, L2−D, L3−L2 for each model. */
export const MAIN_PAIRS: ReadonlyArray<[ArmId, ArmId]> = [['L0', 'R'], ['L1', 'L0'], ['D', 'L1'], ['L2', 'D'], ['L3', 'L2']];
/** Table 3 mechanism contrasts (review r6 §7.3 S3). */
export const MECHANISM_PAIRS: ReadonlyArray<[ArmId, ArmId]> = [['D', 'L1'], ['L2s', 'D'], ['L2', 'L2s'], ['L2', 'D']];
/** Table 3 single openings of the 2×2 (review r8 §2.4: they were specified and not rendered). */
export const SINGLE_OPENING_PAIRS: ReadonlyArray<[ArmId, ArmId]> = [['L1d', 'L0'], ['L1c', 'L0']];

const isPairOf = (c: Contrast, pairs: ReadonlyArray<[ArmId, ArmId]>) => c.kind === 'pair' && pairs.some(([t, k]) => t === c.treatment && k === c.control);
export const isMainContrast = (c: Contrast) => isPairOf(c, MAIN_PAIRS);
export const isTable3Contrast = (c: Contrast) => c.kind === 'interaction_2x2' || isPairOf(c, MECHANISM_PAIRS) || isPairOf(c, SINGLE_OPENING_PAIRS);
export const contrastArms = (c: Contrast): ArmId[] => (c.kind === 'pair' ? [c.treatment, c.control] : [c.both, c.first, c.second, c.none]);

const KEYS: Array<keyof AnalysisSpec> = ['schema', 'cohort', 'primary_outcome', 'protocol', 'price_basis', 'currencies', 'expected', 'model_routes', 'clusters', 'cluster_key', 'cluster_source', 'contrasts', 'family', 'sensitivity', 'weights', 'bootstrap_seed', 'B', 'permutation_seed', 'P', 'alpha', 'quality_margin', 'invalid_policy', 'missing_policy', 'rng', 'versions'];
const str = (v: unknown) => typeof v === 'string' && v.length > 0;

/** Problems of the registration on its own (no data looked at). Empty: it is complete and consistent. */
export function validateSpec(spec: AnalysisSpec): string[] {
  const p: string[] = [];
  for (const k of Object.keys(spec)) if (!KEYS.includes(k as keyof AnalysisSpec)) p.push(`unknown key ${k}`);
  for (const k of KEYS) if (!(k in spec)) p.push(`missing ${k}`);
  if (p.length) return p;
  if (spec.schema !== ANALYSIS_SCHEMA) p.push('schema');
  if (spec.versions?.tables !== TABLES_VERSION) p.push(`versions.tables must be ${TABLES_VERSION}`);
  if (spec.primary_outcome !== 'business') p.push('primary_outcome must be business (strict and official are reported beside it)');
  if (spec.rng !== RNG_VERSION) p.push(`rng must be ${RNG_VERSION}`);
  if (!Number.isInteger(spec.B) || spec.B < 1) p.push('B');
  if (!Number.isInteger(spec.P) || spec.P < 1) p.push('P');
  if (!(spec.alpha > 0 && spec.alpha < 1)) p.push('alpha');
  if (!str(spec.bootstrap_seed) || !str(spec.permutation_seed)) p.push('seeds must be fixed strings');
  if (spec.quality_margin !== null && !(spec.quality_margin >= 0 && spec.quality_margin < 1)) p.push('quality_margin');
  if (!str(spec.protocol?.id) || !/^[0-9a-f]{64}$/.test(spec.protocol?.sha256 ?? '')) p.push('protocol (id and sha256)');
  if (spec.price_basis?.account !== 'ledger_time_of_day_reference' || !str(spec.price_basis?.table_version) || !/^[0-9a-f]{64}$/.test(spec.price_basis?.table_sha256 ?? '')) p.push('price_basis (account ledger_time_of_day_reference, table version and sha256)');
  if (!Array.isArray(spec.currencies) || !spec.currencies.length || new Set(spec.currencies).size !== spec.currencies.length || spec.currencies.some(c => !/^[A-Z]{3}$/.test(c))) p.push('currencies (unique ISO codes)');
  const e = spec.expected;
  const planProblems = validatePlanConfig({ ...e, seed: 'registration' });
  for (const x of planProblems) p.push(`expected: ${x}`);
  if (planProblems.length) return p;
  for (const model of e.models) if (!str(spec.model_routes[model])) p.push(`model ${model} has no registered route`);
  for (const model of Object.keys(spec.model_routes)) if (!e.models.includes(model)) p.push(`route for ${model}, which is not an expected model`);
  // Clusters: every expected task, one stratum per cluster, nothing else.
  for (const t of e.tasks) if (!str(spec.clusters[t.id]?.cluster) || !str(spec.clusters[t.id]?.stratum)) p.push(`task ${t.id} has no cluster (no fallback to one cluster per block)`);
  for (const id of Object.keys(spec.clusters)) if (!e.tasks.some(t => t.id === id)) p.push(`cluster for task ${id}, which is not expected`);
  const strataOf = new Map<string, Set<string>>();
  for (const c of Object.values(spec.clusters)) strataOf.set(c.cluster, (strataOf.get(c.cluster) ?? new Set()).add(c.stratum));
  for (const [cluster, strata] of strataOf) if (strata.size > 1) p.push(`cluster ${cluster} spans strata ${[...strata].join(', ')}`);
  if (e.benchmark === 'webarena' && (spec.cluster_source?.kind !== 'webarena-pinned-manifest' || spec.cluster_key !== 'template_text')) p.push('WebArena clusters must come from the pinned manifest (template text, site combination)');
  // Contrasts.
  const ids = spec.contrasts.map(c => c.id);
  if (new Set(ids).size !== ids.length) p.push('contrast ids are not unique');
  for (const c of spec.contrasts) for (const arm of contrastArms(c)) if (!e.arms.includes(arm)) p.push(`contrast ${c.id} uses arm ${arm}, which is not expected`);
  // Family: explicit, unique, pair contrasts at the randomisation unit, the main one exactly models × MAIN_PAIRS.
  const f = spec.family;
  if (!str(f?.id) || !Array.isArray(f?.members) || !f.members.length) p.push('family: an id and at least one member');
  else {
    if (!spec.currencies.includes(f.currency)) p.push(`family currency ${f.currency} is not a reporting currency`);
    const keys = f.members.map(m => `${m.contrast}\0${m.model}`);
    if (new Set(keys).size !== keys.length) p.push('family members are not unique');
    for (const m of f.members) {
      const c = spec.contrasts.find(x => x.id === m.contrast);
      if (!c) p.push(`family names unknown contrast ${m.contrast}`);
      else if (c.kind !== 'pair') p.push(`${m.contrast}: only pair contrasts have a permutation test at the randomisation unit`);
      if (!e.models.includes(m.model)) p.push(`family names model ${m.model}, which is not expected`);
    }
    if (f.kind === 'webarena-main') {
      const want = e.models.flatMap(model => MAIN_PAIRS.map(([t, k]) => `${spec.contrasts.find(c => c.kind === 'pair' && c.treatment === t && c.control === k)?.id ?? `${t}-${k} (not registered)`}\0${model}`)).sort();
      if (keys.length !== want.length || [...keys].sort().some((k, i) => k !== want[i])) p.push(`family webarena-main must be exactly ${e.models.length} model(s) × ${MAIN_PAIRS.length} main pairs (${want.length} members), has ${keys.length}`);
    }
  }
  if (!Array.isArray(spec.sensitivity)) p.push('sensitivity must be a list (empty when none)');
  else {
    const sids = spec.sensitivity.map(x => x?.id);
    if (new Set(sids).size !== sids.length || sids.some(x => !str(x) || x === 'primary')) p.push('sensitivity ids must be unique non-empty names other than "primary"');
    for (const x of spec.sensitivity) {
      if (!Array.isArray(x.exclude_tasks) || !x.exclude_tasks.length || !str(x.reason)) p.push(`sensitivity ${x.id}: exclude_tasks (non-empty) and reason`);
      else for (const t of x.exclude_tasks) if (!e.tasks.some(et => et.id === t)) p.push(`sensitivity ${x.id} excludes task ${t}, which is not expected`);
    }
  }
  return p;
}

/**
 * The cluster map against its source. WebArena: every expected task's cluster is the SHA-256 template id of its raw
 * intent template and its stratum the sorted site combination, read from the pinned test.raw.json (review r8 §2.2: an
 * empty map silently fell back to one cluster per block).
 */
export function clusterSourceProblems(spec: AnalysisSpec, rawManifest?: () => Buffer): string[] {
  if (spec.cluster_source?.kind !== 'webarena-pinned-manifest') return [];
  if (spec.cluster_source.manifest_sha256 !== RAW_MANIFEST_SHA256) return [`cluster source names manifest ${spec.cluster_source.manifest_sha256.slice(0, 12)}, the pinned one is ${RAW_MANIFEST_SHA256.slice(0, 12)}`];
  let tasks;
  try { tasks = parseRawManifest((rawManifest ?? loadPinnedManifest)()); } catch (err) { return [`the cluster map cannot be checked against the pinned manifest: ${(err as Error).message.slice(0, 160)}`]; }
  const byId = new Map(tasks.map(t => [String(t.task_id), t]));
  const p: string[] = [];
  for (const t of spec.expected.tasks) {
    const raw = byId.get(t.id), got = spec.clusters[t.id];
    if (!raw) { p.push(`task ${t.id} is not in the pinned manifest`); continue; }
    const want = { cluster: templateClusterId(raw.intent_template), stratum: siteKey(raw.sites) };
    if (got?.cluster !== want.cluster || got?.stratum !== want.stratum) p.push(`task ${t.id}: registered cluster ${got?.cluster}/${got?.stratum}, the pinned manifest gives ${want.cluster}/${want.stratum}`);
  }
  return p;
}

/** The WebArena cluster map of the given task ids, from the pinned manifest bytes (for writing a registration). */
export function webarenaClusterMap(rawBytes: Buffer, taskIds: string[]): Record<string, { cluster: string; stratum: string }> {
  const byId = new Map(parseRawManifest(rawBytes).map(t => [String(t.task_id), t]));
  return Object.fromEntries(taskIds.map(id => { const t = byId.get(id); if (!t) throw new Error(`task ${id} is not in the manifest`); return [id, { cluster: templateClusterId(t.intent_template), stratum: siteKey(t.sites) }]; }));
}

export const analysisSha = (spec: AnalysisSpec) => canonicalSha256(spec);

/**
 * Reads a registration and checks it is the one recorded outside (its canonical digest equals `expectedSha`). Review
 * r8 §2.2: a binding written beside the tables says what was used, not what was fixed before; the digest must come from
 * the registry the batch was planned with.
 */
export function loadSpec(path: string, expectedSha: string): AnalysisSpec {
  if (!/^[0-9a-f]{64}$/.test(expectedSha ?? '')) throw new Error('the registration digest (64 hex digits, from the external registry) is required');
  const spec = JSON.parse(readFileSync(path, 'utf8')) as AnalysisSpec;
  const got = analysisSha(spec);
  if (got !== expectedSha) throw new Error(`registration ${path} has digest ${got}, the registry says ${expectedSha}: refused`);
  return spec;
}

/** A registration from what is known before the run (plan coordinates, price table bytes, routes, clusters, contrasts). */
export function draftSpec(input: Omit<AnalysisSpec, 'schema' | 'primary_outcome' | 'protocol' | 'price_basis' | 'weights' | 'invalid_policy' | 'missing_policy' | 'rng' | 'versions' | 'alpha' | 'quality_margin' | 'sensitivity'> & { prices: Buffer; alpha?: number; quality_margin?: number | null; sensitivity?: AnalysisSpec['sensitivity'] }): AnalysisSpec {
  const { prices, alpha, quality_margin, sensitivity, ...rest } = input;
  const table = JSON.parse(prices.toString('utf8')) as { version: string };
  return {
    schema: ANALYSIS_SCHEMA, primary_outcome: 'business', protocol: { id: PROTOCOL_ID, sha256: PROTOCOL_SHA256 },
    price_basis: { account: 'ledger_time_of_day_reference', table_version: table.version, table_sha256: sha256(prices) },
    weights: 'instance', invalid_policy: 'not_judgeable_kept_in_denominator', missing_policy: 'gap_row_no_formal_estimate', rng: RNG_VERSION, versions: { tables: TABLES_VERSION },
    alpha: alpha ?? 0.05, quality_margin: quality_margin ?? null, sensitivity: sensitivity ?? [], ...rest
  };
}

/** The registration and facts of one sensitivity analysis: the excluded tasks gone from the expected plan and the cells. */
export function withoutTasks(spec: AnalysisSpec, exclude: readonly string[]): AnalysisSpec {
  return { ...spec, expected: { ...spec.expected, tasks: spec.expected.tasks.filter(t => !exclude.includes(t.id)) }, clusters: Object.fromEntries(Object.entries(spec.clusters).filter(([t]) => !exclude.includes(t))) };
}

/** Expected blocks (pair keys without arm) of the registration: every task × seed position × rep × model. */
export interface ExpectedBlock { study: string; release: string; benchmark: string; task_id: string; seed_position: number; rep: number; model: string }
export function expectedBlocks(e: ExpectedPlan): ExpectedBlock[] {
  const out: ExpectedBlock[] = [];
  for (const t of e.tasks) for (let s = 0; s < (t.seeds ?? 1); s++) for (let rep = 0; rep < e.reps; rep++) for (const model of e.models) out.push({ study: e.study, release: e.release, benchmark: e.benchmark, task_id: t.id, seed_position: s, rep, model });
  return out;
}

/** analysis.binding.json: the registration digest bound to the verified dataset root(s) it was applied to. */
export function bindAnalysis(spec: AnalysisSpec, rootSha256: string): { schema: 'wm-ablation-analysis-binding/2'; analysis_sha256: string; root_sha256: string; problems: string[] } {
  return { schema: 'wm-ablation-analysis-binding/2', analysis_sha256: analysisSha(spec), root_sha256: rootSha256, problems: validateSpec(spec) };
}
