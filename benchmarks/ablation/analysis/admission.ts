import type { AttemptEnded, CellSealed } from '../attempts.js';
import { cellKey } from '../plan.js';
import { GAP_STATES } from '../costs.js';
import type { VerdictRow } from '../types.js';
import type { VerifiedDataset } from '../verifyLedger.js';
import { clusterSourceProblems, expectedBlocks, validateSpec, type AnalysisSpec } from './spec.js';

/**
 * Admission (review r8 §2.2 row 3; r6 §7.2): one predicate for "may a formal figure come from this", at three levels.
 * - run: the dataset verified as publishable, every billing event has a known cost, no cell sealed on an integrity or
 *   infrastructure verdict, no integrity fault washed out by a later verdict, every cleanup confirmed, a frozen price
 *   table, synthetic and real requests not mixed. summarize.ts's gate, the fact layer (facts.formal), the tables'
 *   index and (independently re-derived) analysis/recheck.ts all answer with this; before, the summary said
 *   diagnostic while the index and the re-check said formal for the same ledger.
 * - registration: the run is the one the registration describes (protocol, price basis, currency, routes, plan inside
 *   the expected blocks × arms, clusters for every planned task).
 * - block and metric: pairing.ts (comparable blocks) and tables.ts (a cost metric also needs every cell's amount in the
 *   reporting currency).
 */

export interface Admission { formal: boolean; reasons: string[] }

/** Run level. The reason texts are the summary's (summarize.ts shows them). */
export function runAdmission(ds: VerifiedDataset): Admission {
  const reasons: string[] = [];
  if (ds.mode !== 'publishable') reasons.push('the dataset was verified in recoverable mode only');
  if (!ds.ok) reasons.push(`verify-ledger (publishable) found ${ds.problems.length} problem(s), e.g. ${ds.problems[0]}`);
  const planned = new Set((ds.plan?.cells ?? []).map(c => c.key));
  const verdicts = new Map<string, VerdictRow>(ds.shards.flatMap(s => s.verdicts.map(v => [v.verdict_id, v] as const)));
  const seals = ds.shards.flatMap(s => s.attempts).filter((r): r is CellSealed => r.type === 'cell_sealed');
  const firstSeal = new Map<string, CellSealed>();
  for (const r of seals) if (planned.has(r.cell) && !firstSeal.has(r.cell)) firstSeal.set(r.cell, r);
  const notAboutTheModel = [...firstSeal.values()].filter(r => { const v = verdicts.get(r.verdict_id); return Boolean(v?.integrity || v?.infrastructure); }).length;
  if (notAboutTheModel) reasons.push(`${notAboutTheModel} cell(s) sealed on evidence that did not hold together or on an infrastructure failure`);
  // Review r7 §2.2: a fault of any verdict counts, not only of the verdict a cell was sealed on, and so does a cleanup
  // that could not be confirmed.
  const sealedOn = new Set(seals.map(r => r.verdict_id));
  const washed = [...verdicts.values()].filter(v => v.integrity && !sealedOn.has(v.verdict_id)).length;
  if (washed) reasons.push(`${washed} verdict(s) on evidence that did not hold together, on attempts the cells were not sealed on`);
  const dirty = ds.shards.flatMap(s => s.attempts).filter(r => r.type === 'attempt_ended' && (r as AttemptEnded).cleanup?.clean === false).length;
  if (dirty) reasons.push(`${dirty} attempt(s) whose browser cleanup could not be confirmed`);
  if (!ds.table) reasons.push('no frozen price table: the dataset has no valid frozen price table');
  const gaps = ds.billing.events.filter(event => GAP_STATES.includes(event.state));
  if (gaps.length) reasons.push(`${gaps.length} billing event(s) without a known cost (${[...new Set(gaps.map(e => e.state))].join(', ')})`);
  if (new Set(ds.billing.transmissions.map(f => f.synthetic)).size > 1) reasons.push('synthetic and real requests in one run');
  return { formal: reasons.length === 0, reasons };
}

type ModelEntry = { model: string; provider: string; options?: Record<string, unknown> };
/** The route a verified run record names for a plan model: provider kind, provider model, field mapping (when any). */
export function runRoute(ds: VerifiedDataset, model: string): string | null {
  const entry = ((ds.run?.invariant?.models ?? []) as ModelEntry[]).find(m => m.model === model);
  if (!entry) return null;
  return [entry.provider, entry.options?.provider_model, entry.options?.mapping].filter(x => typeof x === 'string' && x.length).join(':');
}

/** Registration level: the run against the registration (nothing here looks at outcomes or costs). */
export function registrationAdmission(ds: VerifiedDataset, spec: AnalysisSpec, options: { rawManifest?: () => Buffer } = {}): Admission {
  const own = validateSpec(spec);
  const reasons = own.map(p => `registration: ${p}`);
  if (own.length) return { formal: false, reasons };
  reasons.push(...clusterSourceProblems(spec, options.rawManifest).map(p => `registration: ${p}`));
  const run = ds.run;
  if (!run) { reasons.push('no run record: protocol, price basis and routes cannot be checked'); return { formal: false, reasons }; }
  if (run.protocol.id !== spec.protocol.id || run.protocol.sha256 !== spec.protocol.sha256) reasons.push(`protocol: the run is ${run.protocol.id} ${run.protocol.sha256.slice(0, 12)}, the registration ${spec.protocol.id} ${spec.protocol.sha256.slice(0, 12)}`);
  const priced = run.invariant.price_table as { version?: string; sha256?: string } | undefined;
  if (priced?.version !== spec.price_basis.table_version || priced?.sha256 !== spec.price_basis.table_sha256) reasons.push(`price basis: the run froze table ${priced?.version} ${priced?.sha256?.slice(0, 12)}, the registration names ${spec.price_basis.table_version} ${spec.price_basis.table_sha256.slice(0, 12)}`);
  const cells = ds.plan?.cells ?? [];
  const models = [...new Set(cells.map(c => c.coords.model))].sort();
  const tableCurrencies = new Set(models.map(m => ds.table?.models[m]?.currency ?? `(no price for ${m})`));
  const declared = new Set(spec.currencies);
  if (tableCurrencies.size !== declared.size || [...tableCurrencies].some(c => !declared.has(c))) reasons.push(`currency: the frozen table prices the planned models in ${[...tableCurrencies].join(', ')}, the registration reports ${spec.currencies.join(', ')} (no conversion is made)`);
  for (const model of models) {
    const got = runRoute(ds, model), want = spec.model_routes[model];
    if (got !== want) reasons.push(`route of ${model}: the run record says ${got ?? 'none'}, the registration ${want ?? 'none'}`);
  }
  const expected = new Set(expectedBlocks(spec.expected).flatMap(b => spec.expected.arms.map(arm => cellKey({ ...b, arm }))));
  const outside = cells.filter(c => !expected.has(cellKey(c.coords)));
  if (outside.length) reasons.push(`${outside.length} planned cell(s) are not in the registered blocks × arms, e.g. ${outside[0].key}`);
  return { formal: reasons.length === 0, reasons };
}
