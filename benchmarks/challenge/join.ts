import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { reportOn } from './classify.js';
import { reportOnLayers } from './layered.js';
import { WHOLE, type Part } from './part.js';
import type { ChallengeResult } from './report.js';
import { reportOnSolvers } from './solve.js';

const once = <T>(rows: readonly T[], name: (row: T) => string): T[] => {
  const seen = new Map(rows.map(row => [name(row), row]));
  if (seen.size !== rows.length) throw new Error(`${rows.length - seen.size} cases are in more than one part.`);
  return [...seen.values()];
};
const same = <T>(values: readonly T[], what: string): T => {
  const all = [...new Set(values.map(value => JSON.stringify(value)))];
  if (all.length !== 1) throw new Error(`The parts differ in ${what}: ${all.join(', ')}`);
  return values[0];
};

/** The parts as the one run they stand for. They have to be about the same set, version and settings, and none may be missing. */
export function joined(folders: readonly string[]): ChallengeResult {
  const results = folders.map(folder => JSON.parse(readFileSync(join(folder, 'result.json'), 'utf8')) as ChallengeResult), manifests = results.map(result => result.manifest);
  for (const name of ['version', 'commit', 'dirty', 'seed', 'templates', 'samples', 'headless', 'without']) same(manifests.map(manifest => manifest[name] ?? null), name);
  const parts = manifests.map(manifest => (manifest.part ?? WHOLE) as Part), of = same(parts.map(part => part.of), 'the number of parts'), missing = Array.from({ length: of }, (_, i) => i + 1).filter(number => !parts.some(part => part.number === number));
  if (missing.length) throw new Error(`Part ${missing.join(', ')} of ${of} is missing.`);
  const got = <K extends 'classifier' | 'layers' | 'solvers'>(name: K) => results.flatMap(result => result[name] ? [result[name] as NonNullable<ChallengeResult[K]>] : []), classifier = got('classifier'), layers = got('layers'), solvers = got('solvers');
  const times = manifests.flatMap(manifest => [manifest.startedAt, manifest.finishedAt] as string[]).sort();
  return {
    schema: 'wm-challenge-bench/1', manifest: { ...manifests[0], part: undefined, parts: of, startedAt: times[0], finishedAt: times.at(-1) },
    ...(classifier.length ? { classifier: reportOn(once(classifier.flatMap(part => part.rows), row => row.id), same(classifier.map(part => part.seed), 'the seed')) } : {}),
    ...(layers.length ? { layers: reportOnLayers(once(layers.flatMap(part => part.rows), row => row.id), layers[0].seed, same(layers.map(part => part.set), 'the set'), layers[0].withheld) } : {}),
    ...(solvers.length ? { solvers: reportOnSolvers(once(solvers.flatMap(part => part.rows), row => `${row.kind} ${row.index}`), solvers[0].seed, solvers[0].perKind, same(solvers.map(part => part.library), 'the picture library')) } : {})
  };
}
