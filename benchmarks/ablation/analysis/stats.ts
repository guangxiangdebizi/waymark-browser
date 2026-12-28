import { createHash } from 'node:crypto';

/**
 * Inference for the paper tables (r3b common item 5; review r6 §7.3 S5). Question: how uncertain is each estimate, and
 * is a pre-declared difference distinguishable from chance? Invariants:
 * - One versioned generator (RNG_VERSION) seeded from a frozen string; the same seed gives the same draws, so every
 *   interval can be rebuilt row by row.
 * - The cluster bootstrap resamples whole clusters (template text for WebArena, task type for WorkArena, family for
 *   table 4) within strata; everything inside a cluster (arms, seed positions, reps, models) travels together, so a
 *   block is never split. Each draw recomputes the success-rate difference and total cost / total successes from the
 *   resampled cells; draws where a ratio is not finite are counted and reported, never dropped silently.
 * - The paired permutation test flips arm labels inside the randomisation unit (one block); exact when enumerable
 *   (or by the binomial law for differences in {-1, 0, 1}), otherwise P random flips with the +1 correction.
 * - Holm over the pre-declared family; a test that is not defined counts in the family with p = 1 (never rejected).
 */

export const RNG_VERSION = 'xoshiro128ss/sha256-seed/v1';

/** xoshiro128** seeded with the first 16 bytes of SHA-256(seed + label). uint32() and exact uniform int(n). */
export class Rng {
  private s: Uint32Array;
  constructor(seed: string, label = '') {
    const h = createHash('sha256').update(`${RNG_VERSION}\0${seed}\0${label}`).digest();
    this.s = new Uint32Array([h.readUInt32LE(0), h.readUInt32LE(4), h.readUInt32LE(8), h.readUInt32LE(12)]);
    if (!this.s.some(Boolean)) this.s[0] = 1;
  }
  uint32(): number {
    const s = this.s;
    const result = Math.imul(rotl(Math.imul(s[1], 5), 7), 9) >>> 0;
    const t = (s[1] << 9) >>> 0;
    s[2] ^= s[0]; s[3] ^= s[1]; s[1] ^= s[2]; s[0] ^= s[3]; s[2] ^= t; s[3] = rotl(s[3], 11);
    return result;
  }
  /** Uniform integer in [0, n) by rejection (no modulo bias). */
  int(n: number): number {
    if (!(Number.isInteger(n) && n > 0 && n <= 2 ** 32)) throw new Error(`Rng.int(${n})`);
    const limit = 2 ** 32 - (2 ** 32 % n);
    let x: number;
    do { x = this.uint32(); } while (x >= limit);
    return x % n;
  }
}
const rotl = (x: number, k: number) => ((x << k) | (x >>> (32 - k))) >>> 0;

export interface Rate { k: number; n: number; rate: number; wilson95: [number, number] }

/** Wilson score interval, 95% (z = 1.959963984540054); null when n = 0. */
export function wilson(k: number, n: number, z = 1.959963984540054): Rate | null {
  if (!(Number.isInteger(k) && Number.isInteger(n) && k >= 0 && k <= n)) throw new Error(`wilson(${k}, ${n})`);
  if (n === 0) return null;
  const p = k / n, z2 = z * z, denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom, half = (z * Math.sqrt(p * (1 - p) / n + z2 / (4 * n * n))) / denom;
  return { k, n, rate: p, wilson95: [Math.max(0, center - half), Math.min(1, center + half)] };
}

/** Linear-interpolation percentile (type 7) of sorted values. */
export function percentile(sorted: number[], q: number): number {
  if (!sorted.length) throw new Error('percentile of nothing');
  const h = (sorted.length - 1) * q, lo = Math.floor(h), hi = Math.ceil(h);
  return sorted[lo] + (h - lo) * (sorted[hi] - sorted[lo]);
}

/** A unit of resampling: one cluster with the data the statistic needs; `stratum` keeps strata apart. */
export interface Cluster<T> { id: string; stratum: string; items: T[] }

export interface BootstrapResult {
  B: number; seed: string; rng: string;
  estimate: number | null;
  /** Percentile 95% interval over the finite draws; conditional when some draws were not finite. */
  interval: [number, number] | null;
  undefined_draws: number;
  undefined_share: number;
  conditional: boolean;
}

/**
 * The draws of one analysis (review r8 §2.3): B rows × clusters, each cell the number of times the cluster is drawn.
 * Built once from the registered clusters and the bootstrap seed; every model, arm, metric and the quality gate read
 * the same rows, so a cluster (with everything inside it: arms, reps, seed positions, both models) travels together
 * and two statistics of one draw always see the same resample. Strata are kept: every draw takes as many clusters
 * from a stratum as it has, with replacement, in a fixed order (strata sorted, clusters sorted by id).
 */
export interface DrawTable {
  B: number; seed: string; label: string; rng: typeof RNG_VERSION;
  clusters: Array<{ id: string; stratum: string }>;
  /** counts[b * clusters.length + j]: times cluster j is in draw b. */
  counts: Uint32Array;
}

export function drawTable(clusters: Array<{ id: string; stratum: string }>, options: { B: number; seed: string; label: string }): DrawTable {
  const ids = new Map<string, string>();
  for (const c of clusters) {
    const seen = ids.get(c.id);
    if (seen !== undefined && seen !== c.stratum) throw new Error(`cluster ${c.id} lies in strata ${seen} and ${c.stratum}: the stratified bootstrap needs one stratum per cluster`);
    ids.set(c.id, c.stratum);
  }
  const sorted = [...ids].map(([id, stratum]) => ({ id, stratum })).sort((a, b) => (a.stratum < b.stratum ? -1 : a.stratum > b.stratum ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const strata: Array<number[]> = [];
  sorted.forEach((c, j) => { if (!j || sorted[j - 1].stratum !== c.stratum) strata.push([]); strata.at(-1)!.push(j); });
  const rng = new Rng(options.seed, options.label), n = sorted.length, counts = new Uint32Array(options.B * n);
  for (let b = 0; b < options.B; b++) for (const members of strata) for (let i = 0; i < members.length; i++) counts[b * n + members[rng.int(members.length)]]++;
  return { B: options.B, seed: options.seed, label: options.label, rng: RNG_VERSION, clusters: sorted, counts };
}

/** The statistic on the full sample and on every draw of the table; items of a cluster drawn k times appear k times. */
export function bootstrapOn<T>(table: DrawTable, itemsOf: (clusterId: string) => readonly T[], statistic: (items: T[]) => number | null): BootstrapResult & { draws: Array<number | null> } {
  const n = table.clusters.length, items = table.clusters.map(c => itemsOf(c.id));
  const estimate = finite(statistic(items.flat()));
  const draws: Array<number | null> = [], values: number[] = [];
  for (let b = 0; b < table.B; b++) {
    const sample: T[] = [];
    for (let j = 0; j < n; j++) for (let k = table.counts[b * n + j]; k > 0; k--) sample.push(...items[j]);
    const v = finite(statistic(sample));
    draws.push(v);
    if (v !== null) values.push(v);
  }
  values.sort((a, b) => a - b);
  const undefinedDraws = table.B - values.length;
  return {
    B: table.B, seed: table.seed, rng: RNG_VERSION, estimate,
    interval: values.length ? [percentile(values, 0.025), percentile(values, 0.975)] : null,
    undefined_draws: undefinedDraws, undefined_share: table.B ? undefinedDraws / table.B : 0, conditional: undefinedDraws > 0, draws
  };
}

/**
 * Stratified cluster bootstrap: in each draw every stratum gets as many clusters as it has, drawn with replacement
 * from its own clusters; the statistic sees the concatenated items of the drawn clusters (cluster copies included).
 * One statistic with its own draw table (label); the tables use one shared table per analysis (drawTable).
 */
export function clusterBootstrap<T>(clusters: Cluster<T>[], statistic: (items: T[]) => number | null, options: { B: number; seed: string; label: string }): BootstrapResult {
  const byId = new Map(clusters.map(c => [c.id, c.items]));
  const { draws: _draws, ...result } = bootstrapOn(drawTable(clusters, options), id => byId.get(id) ?? [], statistic);
  return result;
}

const finite = (v: number | null) => (v === null || !Number.isFinite(v) ? null : v);

export interface PermutationResult {
  p: number | null; method: 'exact-enumeration' | 'exact-binomial' | 'monte-carlo+1' | 'undefined'; n: number; statistic: number | null;
  /** Exact methods: hits / patterns as decimal integers (review r8 §2.3: never rounded to zero on the way). */
  p_fraction?: { hits: string; patterns: string };
  /** Monte Carlo: hits among P, and the standard error of the estimate (keep both near a threshold). */
  P?: number; hits?: number; mc_se?: number;
  reason?: string;
}

const bitLength = (x: bigint) => x.toString(2).length;
/** hits / 2^m as a double, without an intermediate that underflows or is truncated (review r8 §2.3: 2/2^61 printed 0). */
export function dyadic(hits: bigint, m: number): number {
  if (hits === 0n) return 0;
  const shift = Math.max(0, bitLength(hits) - 60), top = Number(hits >> BigInt(shift)), e = shift - m;
  // 2^e split in two factors so that a representable product is not lost to an underflowing factor.
  return Math.min(1, top * 2 ** Math.trunc(e / 2) * 2 ** (e - Math.trunc(e / 2)));
}

/**
 * Two-sided paired sign-flip test of sum(d) = 0, d one difference per randomisation unit (treatment minus control).
 * null differences make the test undefined (a unit without a known value cannot be permuted). Zero differences do not
 * change the distribution. When every non-zero difference has the same magnitude a, the statistic is a(2K − m) with
 * K ~ Binomial(m, 1/2): exact for any m (review r8 §2.4: 17 differences of 2 went to Monte Carlo). Otherwise exact
 * enumeration up to 16 non-zero units, then P random sign vectors with the +1 correction.
 */
export function pairedPermutation(d: Array<number | bigint | null>, options: { P: number; seed: string; label: string; maxExact?: number }): PermutationResult {
  if (!d.length) return { p: null, method: 'undefined', n: 0, statistic: null, reason: 'no paired unit' };
  if (d.some(x => x === null)) return { p: null, method: 'undefined', n: d.length, statistic: null, reason: 'a unit has no known difference' };
  const xs = d.map(x => BigInt(x as number | bigint));
  const abs = (x: bigint) => (x < 0n ? -x : x);
  const observed = xs.reduce((a, b) => a + b, 0n);
  const stat = Number(observed);
  const nonzero = xs.filter(x => x !== 0n);
  if (!nonzero.length) return { p: 1, method: 'exact-binomial', n: d.length, statistic: stat, p_fraction: { hits: '1', patterns: '1' } };
  const a = abs(nonzero[0]);
  if (nonzero.every(x => abs(x) === a)) {
    // sum of m independent ±a: a(2K - m) with K ~ Binomial(m, 1/2); P(|T| >= |t|), t = |observed| / a (a whole number)
    const m = nonzero.length, t = abs(observed) / a;
    let hits = 0n, c = 1n; // c = C(m, k), exact in bigint
    for (let k = 0; k <= m; k++) {
      if (abs(BigInt(2 * k - m)) >= t) hits += c;
      c = (c * BigInt(m - k)) / BigInt(k + 1);
    }
    return { p: dyadic(hits, m), method: 'exact-binomial', n: d.length, statistic: stat, p_fraction: { hits: hits.toString(), patterns: (1n << BigInt(m)).toString() } };
  }
  if (nonzero.length <= (options.maxExact ?? 16)) {
    let hits = 0;
    const total = 2 ** nonzero.length;
    for (let mask = 0; mask < total; mask++) {
      let s = 0n;
      for (let i = 0; i < nonzero.length; i++) s += mask & (1 << i) ? -nonzero[i] : nonzero[i];
      if (abs(s) >= abs(observed)) hits++;
    }
    return { p: hits / total, method: 'exact-enumeration', n: d.length, statistic: stat, p_fraction: { hits: String(hits), patterns: String(total) } };
  }
  const rng = new Rng(options.seed, options.label);
  let hits = 0;
  for (let i = 0; i < options.P; i++) {
    let s = 0n;
    for (const x of nonzero) s += rng.uint32() & 1 ? -x : x;
    if (abs(s) >= abs(observed)) hits++;
  }
  const p = (hits + 1) / (options.P + 1);
  return { p, method: 'monte-carlo+1', n: d.length, statistic: stat, P: options.P, hits, mc_se: Math.sqrt(p * (1 - p) / (options.P + 1)) };
}

/** Holm step-down over a pre-declared family; null p counts as 1 (keeps the family size, never rejected). */
export function holm(family: Array<{ id: string; p: number | null }>, alpha: number): Array<{ id: string; p: number | null; p_holm: number | null; reject: boolean }> {
  const m = family.length;
  const ranked = family.map((h, i) => ({ ...h, i, q: h.p ?? 1 })).sort((a, b) => a.q - b.q || a.i - b.i);
  const adjusted = new Map<number, number>();
  let running = 0, stop = false;
  const reject = new Map<number, boolean>();
  ranked.forEach((h, rank) => {
    running = Math.max(running, Math.min(1, (m - rank) * h.q));
    adjusted.set(h.i, running);
    if (!stop && h.p !== null && h.q <= alpha / (m - rank)) reject.set(h.i, true); else { stop = true; reject.set(h.i, false); }
  });
  return family.map((h, i) => ({ id: h.id, p: h.p, p_holm: h.p === null ? null : adjusted.get(i)!, reject: reject.get(i)! }));
}
