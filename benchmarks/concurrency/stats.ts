/** Statistics that say when they cannot be given. */

/** So many observations must lie beyond a quantile before it is reported: p50 needs 20, p90 100, p99 1000. */
const BEYOND = 10;
export const enough = (n: number, q: number): boolean => n * (1 - q) >= BEYOND - 1e-9;

/** A duration, or one that was cut off: it is known to have taken at least `ms`. */
export interface Observation { ms: number; cut?: boolean }
export type Quantile = { ms: number; atLeast?: boolean } | { missing: string };

/**
 * Quantile of durations of which some were cut off, by nearest rank. A cut-off one counts as longer than every
 * finished one of the same or a smaller length; where the quantile falls on it, the value is a lower bound. All limits
 * of a run are the same, so nothing finished lies above a cut.
 */
export function quantile(list: readonly Observation[], q: number): Quantile {
  if (!enough(list.length, q)) return { missing: `${list.length} of ${Math.ceil(BEYOND / (1 - q) - 1e-9)} observations` };
  const sorted = [...list].sort((a, b) => a.ms - b.ms || Number(a.cut ?? false) - Number(b.cut ?? false)), at = sorted[Math.max(0, Math.ceil(q * sorted.length - 1e-9) - 1)];
  return { ms: Math.round(at.ms * 10) / 10, ...(at.cut || sorted.some(item => item.cut && item.ms < at.ms) ? { atLeast: true } : {}) };
}
export interface Spread { n: number; cut: number; p50: Quantile; p90: Quantile; p99: Quantile }
export const spread = (list: readonly Observation[]): Spread => ({ n: list.length, cut: list.filter(item => item.cut).length, p50: quantile(list, 0.5), p90: quantile(list, 0.9), p99: quantile(list, 0.99) });

/** Growth per hour: least squares, and the median of all slopes between two points, which single peaks do not move. */
export function growth(points: ReadonlyArray<{ hours: number; value: number }>): { points: number; hours: number; leastSquares: number; medianSlope: number } | { missing: string } {
  const hours = points.length ? points.at(-1)!.hours - points[0].hours : 0;
  if (points.length < 6 || hours <= 0) return { missing: `${points.length} of 6 samples` };
  const n = points.length, mx = points.reduce((sum, p) => sum + p.hours, 0) / n, my = points.reduce((sum, p) => sum + p.value, 0) / n;
  const leastSquares = points.reduce((sum, p) => sum + (p.hours - mx) * (p.value - my), 0) / points.reduce((sum, p) => sum + (p.hours - mx) ** 2, 0);
  const slopes = points.flatMap((a, i) => points.slice(i + 1).filter(b => b.hours > a.hours).map(b => (b.value - a.value) / (b.hours - a.hours))).sort((a, b) => a - b), half = slopes.length >> 1;
  return { points: n, hours, leastSquares, medianSlope: slopes.length % 2 ? slopes[half] : (slopes[half - 1] + slopes[half]) / 2 };
}
export const showQuantile = (item: Quantile): string => 'missing' in item ? `n/a (${item.missing})` : `${item.atLeast ? '≥ ' : ''}${item.ms}`;
