import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { argument, manifestOf, REPO } from '../shared/manifest.js';
import { runClassifierSet } from './classify.js';
import { gate, type Baseline } from './gate.js';
import { markdown, type ChallengeResult } from './report.js';
import { runSolverSets } from './solve.js';
import { SOLVER_KINDS, type SolverKind } from './solverSets.js';
import { runTakeoverSet } from './takeover.js';

const BASELINE = join(REPO, 'benchmarks/challenge/baseline.json');
const SETS = ['classifier', 'solvers', 'takeover'] as const;

export async function main(argv: readonly string[]): Promise<number> {
  const only = argument(argv, 'only')?.split(',') ?? [...SETS], strange = only.filter(name => !(SETS as readonly string[]).includes(name));
  if (strange.length) { console.error(`--only takes ${SETS.join(', ')}, not ${strange.join(', ')}`); return 2; }
  const seed = argument(argv, 'seed') ?? 'waymark-150', templates = Number(argument(argv, 'templates') ?? 25), perKind = Number(argument(argv, 'samples') ?? 300), rounds = Number(argument(argv, 'rounds') ?? 5);
  const headless = !argv.includes('--headed'), kinds = argument(argv, 'kinds')?.split(',') as SolverKind[] | undefined, out = resolve(argument(argv, 'out') ?? join(REPO, 'benchmarks/challenge/results/latest')), log = (line: string) => console.error(line);
  if (kinds?.some(kind => !SOLVER_KINDS.includes(kind))) { console.error(`--kinds takes ${SOLVER_KINDS.join(', ')}`); return 2; }
  const result: ChallengeResult = { schema: 'wm-challenge-bench/1', manifest: manifestOf({ headless, seed, templates, samples: perKind, rounds, sets: only, startedAt: new Date().toISOString() }) };
  // Written after each set, so that a run that is stopped keeps what it has.
  const save = () => { mkdirSync(out, { recursive: true }); result.manifest.finishedAt = new Date().toISOString(); writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 1) + '\n'); writeFileSync(join(out, 'report.md'), markdown(result)); };
  if (only.includes('classifier')) { result.classifier = await runClassifierSet({ seed, templates, headless, log }); save(); }
  if (only.includes('takeover')) { result.takeover = await runTakeoverSet({ rounds, headless, log }); save(); }
  if (only.includes('solvers')) { result.solvers = await runSolverSets({ seed, perKind, headless, kinds, python: argument(argv, 'python') ?? process.env.WAYMARK_PYTHON, log }); save(); }
  log(`Wrote ${join(out, 'report.md')}`);
  return verdict(result, argv.includes('--write-baseline'), log);
}

function verdict({ classifier, takeover, manifest }: ChallengeResult, writeBaseline: boolean, log: (line: string) => void): number {
  const wrong: string[] = [];
  if (classifier && writeBaseline) {
    const { otpMisLock, otpFlowBlocked, seed } = classifier;
    writeFileSync(BASELINE, JSON.stringify({ seed, templates: classifier.templates, measured: { version: manifest.version, commit: manifest.commit }, otpMisLock: { hits: otpMisLock.hits, n: otpMisLock.n }, otpFlowBlocked: { hits: otpFlowBlocked.hits, n: otpFlowBlocked.n } } as Baseline, null, 2) + '\n');
    log(`Wrote ${BASELINE}`);
  } else if (classifier && existsSync(BASELINE)) wrong.push(...gate(classifier, JSON.parse(readFileSync(BASELINE, 'utf8')) as Baseline));
  const failed = takeover?.filter(row => !row.ok).length;
  if (failed) wrong.push(`${failed} of ${takeover!.length} takeovers did not go as they should.`);
  for (const line of wrong) log(`GATE: ${line}`);
  if (!wrong.length) log('Gate passed.');
  return wrong.length ? 1 : 0;
}
