import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { argument, manifestOf, REPO } from '../shared/manifest.js';
import { runClassifierSet } from './classify.js';
import { gate, type Baseline } from './gate.js';
import { runLayeredSet } from './layered.js';
import { armsMarkdown } from './layeredReport.js';
import { LAYERED_LANGUAGES, type LayeredLanguage } from './layeredWords.js';
import { people } from './people.js';
import { markdown, type ChallengeResult } from './report.js';
import { runSolverSets } from './solve.js';
import { SOLVER_KINDS, type SolverKind } from './solverSets.js';
import { runTakeoverSet } from './takeover.js';
import { WITHHELD, type Withheld } from './withhold.js';

const BASELINE = join(REPO, 'benchmarks/challenge/baseline.json');
const SETS = ['classifier', 'layers', 'solvers', 'takeover'] as const;

export async function main(argv: readonly string[]): Promise<number> {
  if (argv.includes('--people')) return await people(argv, line => console.error(line));
  if (argv.includes('--arms')) return arms(argument(argv, 'arms')?.split(',') ?? [], argument(argv, 'out'));
  const only = argument(argv, 'only')?.split(',') ?? [...SETS], strange = only.filter(name => !(SETS as readonly string[]).includes(name));
  if (strange.length) { console.error(`--only takes ${SETS.join(', ')}, not ${strange.join(', ')}`); return 2; }
  const seed = argument(argv, 'seed') ?? 'waymark-150', templates = Number(argument(argv, 'templates') ?? 25), perKind = Number(argument(argv, 'samples') ?? 300), rounds = Number(argument(argv, 'rounds') ?? 5);
  const headless = !argv.includes('--headed'), kinds = argument(argv, 'kinds')?.split(',') as SolverKind[] | undefined, out = resolve(argument(argv, 'out') ?? join(REPO, 'benchmarks/challenge/results/latest')), log = (line: string) => console.error(line);
  if (kinds?.some(kind => !SOLVER_KINDS.includes(kind))) { console.error(`--kinds takes ${SOLVER_KINDS.join(', ')}`); return 2; }
  const without = (argument(argv, 'without') ?? 'nothing') as Withheld, languages = (argument(argv, 'languages')?.split(',') ?? [...LAYERED_LANGUAGES]) as LayeredLanguage[];
  if (!WITHHELD.includes(without)) { console.error(`--without takes ${WITHHELD.join(', ')}`); return 2; }
  if (languages.some(name => !LAYERED_LANGUAGES.includes(name))) { console.error(`--languages takes ${LAYERED_LANGUAGES.join(', ')}`); return 2; }
  const result: ChallengeResult = { schema: 'wm-challenge-bench/1', manifest: manifestOf({ headless, seed, templates, samples: perKind, rounds, sets: only, ...(only.includes('layers') ? { without, languages } : {}), startedAt: new Date().toISOString() }) };
  // Written after each set, so that a run that is stopped keeps what it has.
  const save = () => { mkdirSync(out, { recursive: true }); result.manifest.finishedAt = new Date().toISOString(); writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 1) + '\n'); writeFileSync(join(out, 'report.md'), markdown(result)); };
  if (only.includes('classifier')) { result.classifier = await runClassifierSet({ seed, templates, headless, log }); save(); }
  if (only.includes('layers')) { result.layers = await runLayeredSet({ seed: argument(argv, 'seed') ?? 'waymark-e5a-1', templates, languages, without, headless, log }); save(); }
  if (only.includes('takeover')) { result.takeover = await runTakeoverSet({ rounds, headless, log }); save(); }
  if (only.includes('solvers')) { result.solvers = await runSolverSets({ seed, perKind, headless, kinds, python: argument(argv, 'python') ?? process.env.WAYMARK_PYTHON, log }); save(); }
  log(`Wrote ${join(out, 'report.md')}`);
  return verdict(result, argv.includes('--write-baseline'), log);
}

/** `NAME=FOLDER` for each arm: the same pages looked at by different versions, or with signals taken away. */
function arms(named: string[], out?: string): number {
  const read = named.map(item => { const at = item.indexOf('='), result = JSON.parse(readFileSync(join(item.slice(at + 1), 'result.json'), 'utf8')) as ChallengeResult; return { name: item.slice(0, at), manifest: result.manifest, report: result.layers! }; });
  const text = armsMarkdown(read);
  if (out) { mkdirSync(resolve(out), { recursive: true }); writeFileSync(join(resolve(out), 'arms.md'), text); }
  console.log(text);
  return 0;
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
