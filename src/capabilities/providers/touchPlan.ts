import type { ContactPlan, Point, TimedPoint } from '../../core/inputPlan.js';

/** Contacts of one finger, as values (#181, #202): src/browser/input/TouchExecutor.ts delivers them. */

/** A finger is reported about once per frame, and once per this many pixels, up to so many times. */
const FRAME_MS = 16, STEP_PX = 16, MOST_STEPS = 48;
/** A browser takes this for a long press. */
const HOLD_MS = 900;

export const planTap = (at: Point): ContactPlan => ({ kind: 'contact', points: [{ ...at, dt: 0 }], end: 'lift' });
/** Taken back at its end: Chromium on a computer would make a click of it when the finger is lifted. */
export const planHold = (at: Point): ContactPlan => ({ kind: 'contact', points: [{ ...at, dt: HOLD_MS }], end: 'cancel' });

export function planTouchDrag(from: Point, to: Point): ContactPlan {
  // Chromium's velocity_tracker.cc treats a lift after 80 ms without motion as
  // stopped. Allow a frame for delivery so a drop cannot swallow the next tap.
  return movement(from, to, 80 + FRAME_MS);
}

function movement(from: Point, to: Point, beforeLift: number): ContactPlan {
  const dx = to.x - from.x, dy = to.y - from.y;
  const steps = Math.min(MOST_STEPS, Math.max(2, Math.ceil(Math.hypot(dx, dy) / STEP_PX)));
  const points: TimedPoint[] = [{ ...from, dt: 0 }];
  for (let i = 1; i <= steps; i++) points.push({ x: from.x + dx * i / steps, y: from.y + dy * i / steps, dt: i === steps ? beforeLift : FRAME_MS });
  return { kind: 'contact', points, end: 'lift' };
}

/** A distance to scroll as swipes against it, each of which fits on the screen. `at`: what is to be scrolled. */
export function planSwipes(dx: number, dy: number, view: { width: number; height: number }, at: Point = { x: view.width / 2, y: view.height / 2 }): ContactPlan[] {
  const parts = Math.min(16, Math.max(1, Math.ceil(Math.max(Math.abs(dx) / view.width, Math.abs(dy) / view.height) * 1.5)));
  const span = (centre: number, delta: number, size: number): [number, number] => {
    const length = Math.max(4 - size, Math.min(size - 4, delta / parts));
    const start = Math.max(2 + Math.max(0, length), Math.min(size - 2 + Math.min(0, length), centre + length / 2));
    return [start, start - length];
  };
  const [x, x2] = span(at.x, dx, view.width), [y, y2] = span(at.y, dy, view.height);
  return Array.from({ length: parts }, () => movement({ x, y }, { x: x2, y: y2 }, FRAME_MS));
}
