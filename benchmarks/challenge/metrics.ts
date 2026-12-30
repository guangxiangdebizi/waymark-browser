import { random } from './seed.js';

/** Wilson's interval for a share, 95%. */
export function wilson(hits: number, n: number): [low: number, high: number] | undefined {
  if (!n) return undefined;
  const z = 1.959964, p = hits / n, d = 1 + z * z / n, middle = (p + z * z / (2 * n)) / d, half = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d;
  return [Math.max(0, middle - half), Math.min(1, middle + half)];
}
export interface Share { hits: number; n: number; rate?: number; interval?: [number, number] }
export const share = (hits: number, n: number): Share => ({ hits, n, ...(n ? { rate: hits / n, interval: wilson(hits, n) } : {}) });

export type Matrix = Record<string, Record<string, number>>;
export function confusion(rows: ReadonlyArray<{ truth: string; said: string }>, truths: readonly string[], answers: readonly string[]): Matrix {
  const matrix: Matrix = Object.fromEntries(truths.map(truth => [truth, Object.fromEntries(answers.map(said => [said, 0]))]));
  for (const { truth, said } of rows) matrix[truth][said]++;
  return matrix;
}

export interface Score { precision?: number; recall?: number; f1: number }
/** Precision, recall and F1 of each class and their mean. A class that is never answered has no precision, and F1 0. */
export function scores(rows: ReadonlyArray<{ truth: string; said: string }>, classes: readonly string[]): { classes: Record<string, Score>; macroF1: number } {
  const each = Object.fromEntries(classes.map(name => {
    const hit = rows.filter(row => row.truth === name && row.said === name).length, said = rows.filter(row => row.said === name).length, real = rows.filter(row => row.truth === name).length;
    const precision = said ? hit / said : undefined, recall = real ? hit / real : undefined;
    return [name, { precision, recall, f1: precision && recall ? 2 * precision * recall / (precision + recall) : 0 }];
  }));
  return { classes: each, macroF1: classes.reduce((sum, name) => sum + each[name].f1, 0) / classes.length };
}

/** The upper bound at 95% for a share of which nothing was seen in `n` independent tries. */
export const none = (n: number): number => 1 - 0.05 ** (1 / n);

/**
 * An interval for a share whose cases come in clusters: the four languages of a template stand and fall together. Whole
 * templates are drawn again, 4,000 times, from a seed.
 */
export function inClusters(cases: ReadonlyArray<{ cluster: string | number; hit: boolean }>, seed: string, draws = 4000): [low: number, high: number] {
  const groups = [...new Set(cases.map(item => item.cluster))].map(name => { const own = cases.filter(item => item.cluster === name); return { hits: own.filter(item => item.hit).length, n: own.length }; });
  if (!groups.length) return [0, 0];
  const r = random(`${seed}/clusters`), rates = Array.from({ length: draws }, () => { let hits = 0, n = 0; for (let i = 0; i < groups.length; i++) { const group = groups[r.int(0, groups.length - 1)]; hits += group.hits; n += group.n; } return hits / n; }).sort((a, b) => a - b);
  return [rates[Math.floor(draws * 0.025)], rates[Math.ceil(draws * 0.975) - 1]];
}
