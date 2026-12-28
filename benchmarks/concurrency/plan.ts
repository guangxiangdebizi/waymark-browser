import { random } from '../challenge/seed.js';

/**
 * electron: the desktop app with tabs of its own. chrome: the desktop app with an installed Chrome in a window of its
 * own, as it is by default; the app shows a live view of each tab. server: Waymark without a window.
 */
export const ENGINES = ['electron', 'chrome', 'server'] as const;
/** What the issue compares. `server` is there for computers without a screen. */
export const COMPARED = ['electron', 'chrome'] as const;
export const LOADS = ['mixed', 'all-write'] as const;
export const ARRIVALS = ['closed', 'open'] as const;
export interface Cell { id: string; engine: typeof ENGINES[number]; agents: number; ledgerMiB: number; load: typeof LOADS[number]; arrival: typeof ARRIVALS[number]; repetition: number }
export interface MatrixOptions { engines: string[]; agents: number[]; ledgers: number[]; loads: string[]; arrivals: string[]; repetitions: number; seed: string }

/** Every cell once per repetition, in an order drawn anew for each, so that warming up or a busy hour does not fall on one arm. */
export function planMatrix(opts: MatrixOptions): Cell[] {
  const cells: Array<Omit<Cell, 'id' | 'repetition'>> = [];
  for (const engine of opts.engines) for (const agents of opts.agents) for (const ledgerMiB of opts.ledgers) for (const load of opts.loads) for (const arrival of opts.arrivals) cells.push({ engine, agents, ledgerMiB, load, arrival } as Omit<Cell, 'id' | 'repetition'>);
  return Array.from({ length: opts.repetitions }, (_, i) => random(`${opts.seed}/${i}`).shuffle(cells).map(cell => ({ id: `${cell.engine}-${cell.agents}a-${cell.ledgerMiB}mib-${cell.load}-${cell.arrival}-r${i + 1}`, ...cell, repetition: i + 1 }))).flat();
}

/**
 * When the turns of an agent are due, in ms from the start of the measured window: random gaps with the mean `everyMs`.
 * They do not wait for the turn before, so a service that falls behind is seen to (no coordinated omission).
 */
export function arrivals(seed: string, everyMs: number, forMs: number): number[] {
  const r = random(seed), due: number[] = [];
  for (let at = -Math.log(1 - r.next()) * everyMs; at < forMs; at += -Math.log(1 - r.next()) * everyMs) due.push(Math.round(at));
  return due;
}
