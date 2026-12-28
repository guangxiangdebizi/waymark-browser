import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalSha256 } from '../canonical.js';
import { createOnce } from '../claims.js';
import { loadPublished } from '../dataset.js';
import { verifySnapshot, type VerifiedDataset } from '../verifyLedger.js';
import { buildFacts, factsSha, type FactSet } from './facts.js';
import { claimOutDir, renderTables, type TablesIndex } from './render.js';
import { analysisSha, bindAnalysis, loadSpec, type AnalysisSpec } from './spec.js';
import type { FamilyInput } from './tables.js';

/**
 * The cross-batch analyser (review r8 §2.1 item 2, §2.3, §6.6, §7 item 1). Question: what do all batches of one
 * registered study say together? Invariants:
 * - Input: the registration (its digest from the external registry) and the published, immutable batch snapshots,
 *   each read back under the root the caller names (loadPublished) and verified again as publishable.
 * - A coordinate key (study, release, benchmark, task, seed position, rep, model, arm) may be in one batch only: a
 *   key planned in two batches is refused before anything is computed (no re-run of a cell can be pasted in later).
 * - The expected blocks × arms are the registration's whole frozen plan: a block, an arm or a model no batch ran is a
 *   visible gap and keeps the family and the comparisons open; a batch that is not formal makes the whole analysis
 *   diagnostic.
 * - One draw table over every registered cluster (scope "registration") feeds every model, arm, metric and the
 *   quality gate.
 *
 *   npx tsx benchmarks/ablation/analysis/crossBatch.ts --registration <analysis.json> --registration-sha <64 hex>
 *       --batch <published dir>@<root sha256> [--batch ...] --out <new dir> [--families <file.json>]
 */

/** The facts of several verified batches as one fact set; refuses a coordinate key planned in two batches. */
export function crossBatchFacts(datasets: VerifiedDataset[], spec: AnalysisSpec, options: { rawManifest?: () => Buffer } = {}): FactSet {
  if (!datasets.length) throw new Error('no batch');
  const owner = new Map<string, string>();
  for (const ds of datasets) {
    for (const cell of ds.plan?.cells ?? []) {
      const seen = owner.get(cell.key);
      if (seen !== undefined && seen !== ds.root_sha256) throw new Error(`cell ${cell.key} is planned in batch ${seen.slice(0, 12)} and batch ${ds.root_sha256.slice(0, 12)}: a coordinate key belongs to one batch only`);
      owner.set(cell.key, ds.root_sha256);
    }
  }
  const parts = datasets.map(ds => buildFacts(ds, spec, options));
  const roots = parts.map(p => p.root_sha256).sort();
  if (new Set(roots).size !== roots.length) throw new Error('the same batch is given twice');
  const reasons = parts.flatMap(p => p.reasons.map(r => `batch ${p.root_sha256.slice(0, 12)}: ${r}`));
  return {
    schema: 'wm-ablation-facts/2', root_sha256: canonicalSha256(roots), roots, analysis_sha256: analysisSha(spec), formal: reasons.length === 0, reasons,
    synthetic: parts.some(p => p.synthetic), cells: parts.flatMap(p => p.cells), attempts: parts.flatMap(p => p.attempts), requests: parts.flatMap(p => p.requests), allocations: parts.flatMap(p => p.allocations)
  };
}

/** Tables of several published batches under one registration (scope "registration"). */
export function tablesFromBatches(batches: Array<{ dir: string; root: string }>, spec: AnalysisSpec, outDir: string, families: FamilyInput[] = [], options: { expectedSha?: string } = {}): { index: TablesIndex; facts_sha256: string } {
  if (options.expectedSha !== undefined && analysisSha(spec) !== options.expectedSha) throw new Error(`registration digest ${analysisSha(spec)} is not the registered ${options.expectedSha}: refused`);
  const datasets = batches.map(b => verifySnapshot(loadPublished(b.dir, b.root), 'publishable'));
  for (const [i, ds] of datasets.entries()) if (ds.root_sha256 !== batches[i].root) throw new Error(`${batches[i].dir} verifies as another root`);
  const facts = crossBatchFacts(datasets, spec);
  claimOutDir(outDir);
  createOnce(join(outDir, 'analysis.binding.json'), JSON.stringify({ ...bindAnalysis(spec, facts.root_sha256), batches: facts.roots }, null, 2) + '\n');
  const index = renderTables(facts, spec, outDir, families, { scope: 'registration', claimed: true });
  return { index, facts_sha256: factsSha(facts) };
}

if (process.argv[1] && /crossBatch\.ts$/.test(process.argv[1])) {
  const arg = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : undefined; };
  const batches = process.argv.flatMap((a, i) => (a === '--batch' && process.argv[i + 1] ? [process.argv[i + 1]] : [])).map(x => { const at = x.lastIndexOf('@'); return { dir: x.slice(0, at), root: x.slice(at + 1) }; });
  const [specPath, sha, out] = [arg('registration'), arg('registration-sha'), arg('out')];
  if (!specPath || !sha || !out || !batches.length || batches.some(b => !/^[0-9a-f]{64}$/.test(b.root))) { console.error('usage: --registration <analysis.json> --registration-sha <64 hex> --batch <published dir>@<root> [--batch ...] --out <new dir> [--families <file>]'); process.exitCode = 2; }
  else {
    const families = arg('families') ? JSON.parse(readFileSync(arg('families')!, 'utf8')) as FamilyInput[] : [];
    const result = tablesFromBatches(batches, loadSpec(specPath, sha), out, families, { expectedSha: sha });
    console.log(JSON.stringify({ formal: result.index.formal, confirmatory: result.index.confirmatory, coverage: result.index.coverage, reasons: result.index.reasons.slice(0, 20), files: result.index.files.length }));
  }
}
