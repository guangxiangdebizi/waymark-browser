import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createOnce } from '../claims.js';
import { loadPublished, publishSnapshot, readSnapshot } from '../dataset.js';
import { verifySnapshot } from '../verifyLedger.js';
import { buildFacts } from './facts.js';
import { claimOutDir, renderTables, type TablesIndex } from './render.js';
import { analysisSha, bindAnalysis, loadSpec, type AnalysisSpec } from './spec.js';
import type { FamilyInput } from './tables.js';

/**
 * Tables from a run (review r6 §7.2; review r8 §2.2): one snapshot of the run, verified as publishable; when it verifies
 * it is published (published/<root>/), read back from there and verified again, and only that immutable copy feeds
 * the facts. The registration is the one whose digest the external registry recorded (--registration-sha; a different
 * file is refused before anything is read), the output directory is claimed once and the binding (registration digest,
 * dataset root) is written into it before any table. A run that does not verify, or does not match the registration,
 * gives diagnostic tables only (every inference field empty, labelled).
 *
 *   npx tsx benchmarks/ablation/analysis/cli.ts --run <run dir> --registration <analysis.json> --registration-sha <64 hex> --out <new dir> [--families <file.json>]
 */
export function tablesFromRun(runDir: string, spec: AnalysisSpec, outDir: string, families: FamilyInput[] = [], options: { expectedSha?: string } = {}): { index: TablesIndex; published: string | null } {
  if (options.expectedSha !== undefined && analysisSha(spec) !== options.expectedSha) throw new Error(`registration digest ${analysisSha(spec)} is not the registered ${options.expectedSha}: refused`);
  const snap = readSnapshot(runDir);
  let ds = verifySnapshot(snap, 'publishable'), published: string | null = null;
  if (ds.ok) {
    // Review r7 §2.2: read back only under the root this process computed from its own snapshot.
    const expected = ds.root_sha256;
    published = publishSnapshot(runDir, snap).dir;
    ds = verifySnapshot(loadPublished(published, expected), 'publishable');
    if (ds.root_sha256 !== expected) throw new Error(`published copy ${published} verifies as another root`);
  }
  claimOutDir(outDir);
  createOnce(join(outDir, 'analysis.binding.json'), JSON.stringify(bindAnalysis(spec, ds.root_sha256), null, 2) + '\n');
  const index = renderTables(buildFacts(ds, spec), spec, outDir, families, { claimed: true });
  return { index, published };
}

if (process.argv[1] && /cli\.ts$/.test(process.argv[1])) {
  const arg = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : undefined; };
  const [run, specPath, sha, out] = [arg('run'), arg('registration'), arg('registration-sha'), arg('out')];
  if (arg('spec')) { console.error('--spec is gone (review r8 §2.2): pass --registration <file> --registration-sha <digest recorded in the external registry>'); process.exitCode = 2; }
  else if (!run || !specPath || !sha || !out) { console.error('usage: --run <dir> --registration <analysis.json> --registration-sha <64 hex> --out <new dir> [--families <file>]'); process.exitCode = 2; }
  else {
    const families = arg('families') ? JSON.parse(readFileSync(arg('families')!, 'utf8')) as FamilyInput[] : [];
    const result = tablesFromRun(run, loadSpec(specPath, sha), out, families, { expectedSha: sha });
    console.log(JSON.stringify({ published: result.published, formal: result.index.formal, confirmatory: result.index.confirmatory, reasons: result.index.reasons, files: result.index.files.length }));
  }
}
