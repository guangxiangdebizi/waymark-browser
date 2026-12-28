/**
 * An independent re-implementation of the draws behind the WorkArena L1 curriculum (review r6 §7.1 A1: "按上游
 * RandomState(42) 的抽样循环单独复算"). WorkArena e885130 get_all_tasks_agents(filter="l1") does
 *   rng = np.random.RandomState(meta_seed); for task in ATOMIC_TASKS: for seed in rng.randint(0, 1000, n_seed_l1): ...
 * NumPy's legacy RandomState seeded with an int uses MT19937 init_genrand(seed); legacy randint(low, high) for a range
 * that fits 32 bits draws next_uint32() & mask (mask = next power of two minus one of high-low-1) until the value is
 * <= high-low-1 (masked rejection), then adds low. This file reproduces only that, to check the exported seeds without
 * NumPy; it is not used to make the curriculum.
 */

export class MT19937 {
  private readonly mt = new Uint32Array(624);
  private index = 624;

  constructor(seed: number) {
    this.mt[0] = seed >>> 0;
    for (let i = 1; i < 624; i++) {
      const prev = this.mt[i - 1] ^ (this.mt[i - 1] >>> 30);
      // 1812433253 * prev + i, in 32-bit arithmetic
      this.mt[i] = (Math.imul(1812433253, prev) + i) >>> 0;
    }
  }

  nextUint32(): number {
    if (this.index >= 624) this.twist();
    let y = this.mt[this.index++];
    y ^= y >>> 11;
    y ^= (y << 7) & 0x9d2c5680;
    y ^= (y << 15) & 0xefc60000;
    y ^= y >>> 18;
    return y >>> 0;
  }

  private twist(): void {
    for (let i = 0; i < 624; i++) {
      const y = (this.mt[i] & 0x80000000) | (this.mt[(i + 1) % 624] & 0x7fffffff);
      this.mt[i] = (this.mt[(i + 397) % 624] ^ (y >>> 1) ^ (y & 1 ? 0x9908b0df : 0)) >>> 0;
    }
    this.index = 0;
  }
}

/** np.random.RandomState(seed).randint(low, high, size) for high - low <= 2**32 (legacy masked rejection). */
export function legacyRandint(rng: MT19937, low: number, high: number, size: number): number[] {
  const range = high - low - 1;
  if (range < 0 || range > 0xffffffff) throw new Error('range outside the 32-bit path');
  let mask = range;
  for (const shift of [1, 2, 4, 8, 16]) mask |= mask >>> shift;
  mask >>>= 0;
  const out: number[] = [];
  for (let i = 0; i < size; i++) {
    if (range === 0) { out.push(low); continue; }
    let v: number;
    do { v = (rng.nextUint32() & mask) >>> 0; } while (v > range);
    out.push(low + v);
  }
  return out;
}

/** The L1 draw sequence: `types` groups of `perType` draws from RandomState(metaSeed).randint(0, 1000, perType). */
export function l1Draws(metaSeed: number, types: number, perType: number): number[][] {
  const rng = new MT19937(metaSeed);
  return Array.from({ length: types }, () => legacyRandint(rng, 0, 1000, perType));
}
