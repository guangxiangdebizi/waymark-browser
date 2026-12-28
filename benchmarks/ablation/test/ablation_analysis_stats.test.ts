import assert from 'node:assert/strict';
import test from 'node:test';
import { clusterBootstrap, holm, pairedPermutation, percentile, Rng, RNG_VERSION, wilson } from '../analysis/stats.js';

/**
 * Statistics of the paper tables (r3b common item 5, review r6 §7.3 S5) on small inputs whose answers are derived by
 * hand in the comments.
 */

test('Rng: versioned, reproducible from its seed, exact uniform integers', () => {
  assert.equal(RNG_VERSION, 'xoshiro128ss/sha256-seed/v1');
  const a = new Rng('seed', 'x'), b = new Rng('seed', 'x'), c = new Rng('seed', 'y');
  const da = Array.from({ length: 5 }, () => a.uint32()), db = Array.from({ length: 5 }, () => b.uint32()), dc = Array.from({ length: 5 }, () => c.uint32());
  assert.deepEqual(da, db);
  assert.notDeepEqual(da, dc);
  const r = new Rng('u'), counts = [0, 0, 0];
  for (let i = 0; i < 30_000; i++) counts[r.int(3)]++;
  assert.ok(counts.every(n => Math.abs(n - 10_000) < 400), JSON.stringify(counts));
  assert.throws(() => r.int(0));
});

test('Wilson 95%: 5/10 -> [0.2366, 0.7634]; 0/10 -> [0, 0.2775]; n = 0 -> null', () => {
  const close = (x: number, y: number) => Math.abs(x - y) < 1e-4;
  const half = wilson(5, 10)!.wilson95, none = wilson(0, 10)!.wilson95;
  assert.ok(close(half[0], 0.2366) && close(half[1], 0.7634));
  assert.ok(close(none[0], 0) && close(none[1], 0.2775));
  assert.equal(wilson(0, 0), null);
  assert.throws(() => wilson(3, 2));
  assert.equal(percentile([1, 2, 3, 4], 0.5), 2.5);
});

test('paired permutation, exact: d = [3, 1, -1, 2] -> 6 of 16 sign patterns reach |sum| >= 5, p = 0.375', () => {
  // Sums of ±3 ±1 ±1 ±2 with |sum| >= 5: 7, 5, 5 and their negatives -> 6 / 16.
  const r = pairedPermutation([3, 1, -1, 2], { P: 100, seed: 's', label: 'l' });
  assert.equal(r.method, 'exact-enumeration');
  assert.equal(r.p, 0.375);
  assert.equal(r.statistic, 5);
});

test('paired permutation, binary differences: [1,1,1,1,0,-1] -> T = 3 over m = 5, p = (1+5+5+1)/32 = 0.375', () => {
  const r = pairedPermutation([1, 1, 1, 1, 0, -1], { P: 100, seed: 's', label: 'l' });
  assert.equal(r.method, 'exact-binomial');
  assert.equal(r.p, 0.375);
  // Large m stays exact: 2,000 units, all +1 -> p = 2 / 2^2000 (underflows to 0 in a double, never NaN).
  const big = pairedPermutation(Array(2000).fill(1), { P: 10, seed: 's', label: 'l' });
  assert.equal(big.method, 'exact-binomial');
  assert.ok(big.p !== null && big.p >= 0 && big.p < 1e-300);
});

test('paired permutation, Monte Carlo with +1: reproducible, never 0; a unit without a value makes the test undefined', () => {
  const d = Array.from({ length: 40 }, (_, i) => BigInt(i % 3) * 1000n + 7n);
  const a = pairedPermutation(d, { P: 999, seed: 'p', label: 'cost' }), b = pairedPermutation(d, { P: 999, seed: 'p', label: 'cost' });
  assert.equal(a.method, 'monte-carlo+1');
  assert.equal(a.p, b.p);
  assert.ok(a.p! >= 1 / 1000, 'the +1 correction keeps p >= 1/(P+1)');
  const u = pairedPermutation([1, null, 2], { P: 10, seed: 's', label: 'l' });
  assert.equal(u.p, null);
  assert.equal(u.method, 'undefined');
  assert.equal(pairedPermutation([], { P: 10, seed: 's', label: 'l' }).p, null);
});

test('Holm: p = [0.01, 0.04, 0.03, undefined], alpha 0.05 -> adjusted 0.04, 0.09, 0.09, null; only the first rejected', () => {
  // sorted 0.01, 0.03, 0.04, (1): 4*0.01 = 0.04; max(0.04, 3*0.03) = 0.09; max(0.09, 2*0.04) = 0.09; the undefined one keeps m = 4.
  const out = holm([{ id: 'a', p: 0.01 }, { id: 'b', p: 0.04 }, { id: 'c', p: 0.03 }, { id: 'd', p: null }], 0.05);
  assert.deepEqual(out.map(o => [o.id, o.p_holm === null ? null : Number(o.p_holm.toFixed(10)), o.reject]), [['a', 0.04, true], ['b', 0.09, false], ['c', 0.09, false], ['d', null, false]]);
});

test('cluster bootstrap: whole clusters only, strata kept, same seed same interval, undefined draws counted', () => {
  const clusters = [
    { id: 'a', stratum: 's1', items: [{ c: 'a', v: 1 }, { c: 'a', v: 1 }] },
    { id: 'b', stratum: 's1', items: [{ c: 'b', v: 0 }] },
    { id: 'z', stratum: 's2', items: [{ c: 'z', v: 5 }] }
  ];
  const seen: number[][] = [];
  const stat = (items: Array<{ c: string; v: number }>) => {
    const a = items.filter(i => i.c === 'a').length;
    seen.push([a, items.filter(i => i.c === 'z').length]);
    return items.reduce((s, i) => s + i.v, 0) / items.length;
  };
  const r1 = clusterBootstrap(clusters, stat, { B: 300, seed: 'b', label: 'x' });
  assert.ok(seen.every(([a, z]) => a % 2 === 0 && z === 1), 'cluster a always comes whole; stratum s2 always has its one cluster');
  const r2 = clusterBootstrap(clusters, stat, { B: 300, seed: 'b', label: 'x' });
  assert.deepEqual(r1, r2);
  assert.equal(r1.estimate, (1 + 1 + 0 + 5) / 4);
  // A ratio with no finite value in some draws: draws without cluster a have zero "successes".
  const ratio = (items: Array<{ c: string; v: number }>) => { const s = items.filter(i => i.c === 'a').length; return s ? items.length / s : null; };
  const r3 = clusterBootstrap(clusters, ratio, { B: 400, seed: 'b', label: 'ratio' });
  assert.ok(r3.undefined_draws > 0 && r3.conditional, 'draws without a success are counted, not dropped');
  // P(no a among 2 draws from {a, b}) = 1/4.
  assert.ok(Math.abs(r3.undefined_share - 0.25) < 0.07, String(r3.undefined_share));
});
