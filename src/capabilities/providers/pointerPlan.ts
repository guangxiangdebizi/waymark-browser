import type { Point, TimedPoint } from '../../core/inputPlan.js';
import { COMMON_HABITS, type ProfileHabits } from '../../core/profileHabits.js';

export type PathOptions = { minSteps: number; maxSteps: number; minDelayMs: number; maxDelayMs: number };
/** What Waymark ships as `browser.mouse` (config/default.json). Another number of steps is one somebody set. */
export const SHIPPED_PATH: PathOptions = { minSteps: 8, maxSteps: 20, minDelayMs: 4, maxDelayMs: 14 };

/** How someone points: `bitsPerSecond` and `bend` from the profile's habits, and the size of what they point at. */
export type Pointing = Pick<ProfileHabits, 'bitsPerSecond' | 'bend'> & { target?: { width: number; height: number } };

/**
 * Engineering choices around the published law. A person takes about 800 ms from 400 px away to a 40 px button (3.5 bits
 * at 4.3 bits a second); Waymark's default pace has always been about 126 ms for any move, and nobody asked for a
 * slower one. So the time of a move is this part of a person's, small enough that the slowest profile's usual move is not
 * longer than before. What the law says about moves among themselves stays: far and small takes longer, near and large
 * is quicker.
 */
export const POINTER_PACE = 0.13;
/** The size assumed when nobody says: an ordinary button's height. */
const USUAL_TARGET = 32;
/** No target counts as smaller than this, and no move has fewer or more samples than these. */
const SMALLEST_TARGET = 6;
const SAMPLES = [3, 60] as const;
/** Spread of one person's moves around their own time. */
const MOVE_SPREAD = 0.15;

/** Fitts's index of difficulty in bits, in Shannon's form; the smaller side of the target is its width (MacKenzie and Buxton, CHI 1992). */
export function difficulty(distance: number, target?: { width: number; height: number }): number {
  const width = Math.max(SMALLEST_TARGET, target ? Math.min(target.width, target.height) : USUAL_TARGET);
  return Math.log2(distance / width + 1);
}

/** How many samples a move gets: its time by Fitts's law, over the mean time between samples. */
function samplesOf(distance: number, options: PathOptions, { bitsPerSecond, target }: Pointing, random: () => number): number {
  const spread = Math.exp(MOVE_SPREAD * Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random()));
  const duration = difficulty(distance, target) / bitsPerSecond * 1000 * POINTER_PACE * spread;
  const between = Math.max(1, (options.minDelayMs + options.maxDelayMs) / 2);
  return Math.min(SAMPLES[1], Math.max(SAMPLES[0], Math.round(duration / between)));
}

/** A curved path. Its number of samples follows from distance and target, unless `browser.mouse` names other steps than the shipped ones. */
export function planPointerPath(start: Point, {x, y}: Point, options: PathOptions, random: () => number, pointing: Pointing = COMMON_HABITS): TimedPoint[] {
  const integer = (min: number, max: number) => Math.floor(min + random() * (max - min + 1));
  const points: TimedPoint[] = [];
  const byHand = options.minSteps !== SHIPPED_PATH.minSteps || options.maxSteps !== SHIPPED_PATH.maxSteps;
  const steps = byHand ? integer(options.minSteps, options.maxSteps) : samplesOf(Math.hypot(x - start.x, y - start.y), options, pointing, random);
  const bend = (random() - 0.5) * Math.min(160, Math.hypot(x - start.x, y - start.y) * pointing.bend);
  const length = Math.hypot(x - start.x, y - start.y) || 1;
  const control = { x: (start.x + x) / 2 - ((y - start.y) / length) * bend, y: (start.y + y) / 2 + ((x - start.x) / length) * bend };
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const eased = t * t * (3 - 2 * t);
    const u = 1 - eased;
    const point = { x: u * u * start.x + 2 * u * eased * control.x + eased * eased * x, y: u * u * start.y + 2 * u * eased * control.y + eased * eased * y };
    points.push({ ...point, dt: integer(options.minDelayMs, options.maxDelayMs) });
  }
  return points;
}

export function planDrag(from: Point, to: Point, random: () => number): TimedPoint[] {
  const points: TimedPoint[] = [];
  const distance = Math.hypot(to.x - from.x, to.y - from.y);
  const duration = Math.min(1600, 420 + distance * 2.4 + random() * 260);
  const overshoot = distance > 40 ? 2 + random() * 6 : 0;
  // Unit vector of the drag (rightwards for a zero-length one) and the direction across it.
  const along = distance ? { x: (to.x - from.x) / distance, y: (to.y - from.y) / distance } : { x: 1, y: 0 };
  const across = { x: -along.y, y: along.x };
  const peak = { x: to.x + along.x * overshoot, y: to.y + along.y * overshoot };
  const steps = Math.max(12, Math.round(duration / 16));
  let wobble = 0;
  let at = from;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const eased = 1 - Math.pow(1 - t, 3);
    wobble = Math.max(-2.5, Math.min(2.5, wobble + (random() - 0.5) * 0.9));
    const off = wobble * Math.sin(Math.PI * t);
    at = { x: from.x + (peak.x - from.x) * eased + across.x * off, y: from.y + (peak.y - from.y) * eased + across.y * off };
    points.push({ ...at, dt: duration / steps * (0.6 + random() * 0.8) });
  }
  if (overshoot) {
    points[points.length - 1].restMs = 60 + random() * 100;
    const back = Math.max(3, Math.round(overshoot * 1.5));
    for (let i = 1; i <= back; i++) {
      at = { x: peak.x + (to.x - peak.x) * (i / back), y: peak.y + (to.y - peak.y) * (i / back) };
      points.push({ ...at, dt: 18 + random() * 22 });
    }
  }
  return points;
}

export function planNudge(from: Point, dx: number, random: () => number): TimedPoint[] {
  const steps = Math.max(3, Math.round(Math.abs(dx) / 2));
  return Array.from({length: steps}, (_, i) => ({ x: from.x + dx * ((i + 1) / steps), y: from.y, dt: 20 + random() * 25 }));
}
