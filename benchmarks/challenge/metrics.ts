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
