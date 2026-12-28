import { createHash } from 'node:crypto';

/** Random choices that a seed repeats, on every machine. */
export interface Random { next(): number; int(min: number, max: number): number; pick<T>(list: readonly T[]): T; shuffle<T>(list: readonly T[]): T[] }

export function random(seed: string): Random {
  let state = createHash('sha256').update(seed).digest().readUInt32LE(0);
  // mulberry32
  const next = () => { state = state + 0x6D2B79F5 | 0; let t = Math.imul(state ^ state >>> 15, 1 | state); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1));
  return {
    next, int, pick: list => list[int(0, list.length - 1)],
    shuffle: list => { const out = [...list]; for (let i = out.length - 1; i > 0; i--) { const j = int(0, i); [out[i], out[j]] = [out[j], out[i]]; } return out; }
  };
}
