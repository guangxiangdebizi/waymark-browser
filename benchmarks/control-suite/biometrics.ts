/** Statistics of the pointer, key and wheel events that a page received. Pure: the same events give the same numbers. */
export interface MoveEvent { t: number; x: number; y: number }
export interface ButtonEvent extends MoveEvent { down: boolean; target?: number }
export interface KeyEvent { t: number; code: string; down: boolean; repeat?: boolean }
export interface WheelStep { t: number; dy: number; mode: number }
export interface Target { x: number; y: number; size: number }
export interface Recording { moves: MoveEvent[]; buttons: ButtonEvent[]; keys: KeyEvent[]; wheel: WheelStep[]; trusted: number; events: number; /** The targets in the order they were asked for. */ targets: Target[] }

export const mean = (values: readonly number[]): number | undefined => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : undefined;
export function deviation(values: readonly number[]): number | undefined {
  const middle = mean(values);
  return middle === undefined || values.length < 2 ? undefined : Math.sqrt(values.reduce((sum, value) => sum + (value - middle) ** 2, 0) / (values.length - 1));
}
/** Nearest rank. */
export function percentile(values: readonly number[], q: number): number | undefined {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))] : undefined;
}
const cv = (values: readonly number[]) => { const middle = mean(values), spread = deviation(values); return middle && spread !== undefined ? spread / middle : undefined; };

export interface KeyPress { code: string; down: number; up: number; /** The key before it was still down. */ rollover: boolean }
/**
 * A key goes up with the key of the same `code`, not with the next one that went down: with A down, B down, A up, B up
 * the order of the ups says nothing about the order of the downs. Repeats of a held key are one press.
 */
export function keyPresses(events: readonly KeyEvent[]): KeyPress[] {
  const held = new Map<string, KeyPress>(), presses: KeyPress[] = [];
  let last: KeyPress | undefined;
  for (const event of [...events].sort((a, b) => a.t - b.t)) {
    if (event.down) {
      if (event.repeat || held.has(event.code)) continue;
      const press = { code: event.code, down: event.t, up: NaN, rollover: Boolean(last && held.get(last.code) === last && !isModifier(last.code)) };
      held.set(event.code, press); presses.push(press); last = press;
    } else { const press = held.get(event.code); if (press) { press.up = event.t; held.delete(event.code); } }
  }
  return presses.filter(press => !Number.isNaN(press.up));
}
/** Shift is held on purpose while the next key is struck; that is no rollover and its hold is no keystroke. */
export const isModifier = (code: string): boolean => /^(Shift|Control|Alt|Meta)(Left|Right)$/.test(code);

/** A pause this long ends a movement: what lies before it was another one, or drifting. */
const PAUSE_MS = 250;
export interface Movement { path: MoveEvent[]; click: ButtonEvent; hold?: number; target: Target }
export function movements(recording: Recording): Movement[] {
  const downs = recording.buttons.filter(event => event.down && event.target !== undefined);
  return downs.flatMap((click, i) => {
    const since = i ? downs[i - 1].t : -Infinity, moves = recording.moves.filter(move => move.t > since && move.t <= click.t);
    let from = moves.length;
    while (from > 0 && (from === moves.length ? click.t : moves[from].t) - moves[from - 1].t <= PAUSE_MS) from--;
    const before = moves[from - 1], up = recording.buttons.find(event => !event.down && event.t >= click.t);
    // Where the pointer rested is where the move began.
    const path = [...before && from < moves.length ? [{ ...before, t: moves[from].t }] : [], ...moves.slice(from)];
    return [{ path, click, ...(up ? { hold: up.t - click.t } : {}), target: recording.targets[click.target!] }];
  });
}

/** The paper sampled the pointer 40 times a second; what a browser reports comes in frames. */
const SAMPLE_MS = 25;
export function resampled(path: readonly MoveEvent[]): MoveEvent[] {
  const out = [path[0]], end = path.at(-1)!;
  for (let t = path[0].t + SAMPLE_MS, i = 0; t < end.t; t += SAMPLE_MS) {
    while (path[i + 1].t < t) i++;
    const a = path[i], b = path[i + 1], part = b.t > a.t ? (t - a.t) / (b.t - a.t) : 1;
    out.push({ t, x: a.x + (b.x - a.x) * part, y: a.y + (b.y - a.y) * part });
  }
  return [...out, end];
}

interface Shape { error: number; variability: number; turns: number; crossings: number; reentries: number; slowing?: number; ratio: number; speedCv?: number; ms: number }
/** MacKenzie, Kauppinen, Silfverberg (2001): the path relative to the line from its start to the centre of the target. */
export function shapeOf({ path: received, target }: Pick<Movement, 'path' | 'target'>): Shape | undefined {
  if (received.length < 3 || received.at(-1)!.t <= received[0].t) return undefined;
  const path = resampled(received);
  const start = path[0], length = Math.hypot(target.x - start.x, target.y - start.y);
  if (length < target.size) return undefined;
  const ux = (target.x - start.x) / length, uy = (target.y - start.y) / length;
  const along = path.map(p => (p.x - start.x) * ux + (p.y - start.y) * uy), off = path.map(p => (p.y - start.y) * ux - (p.x - start.x) * uy);
  const signs = (values: number[]) => values.map(Math.sign).filter(sign => sign !== 0);
  const flips = (list: number[]) => list.reduce((n, sign, i) => n + Number(i > 0 && sign !== list[i - 1]), 0);
  const inside = path.map(p => Math.hypot(p.x - target.x, p.y - target.y) <= target.size / 2);
  const steps = path.slice(1).map((p, i) => ({ d: Math.hypot(p.x - path[i].x, p.y - path[i].y), dt: p.t - path[i].t, t: (p.t + path[i].t) / 2 }));
  // The last sample can lie a moment after the one before it, and a speed over 1 ms is the clock's and not the hand's.
  const speeds = steps.filter(step => step.dt >= SAMPLE_MS / 2).map(step => ({ v: step.d / step.dt, t: step.t })), ms = path.at(-1)!.t - start.t;
  const peak = speeds.reduce<{ v: number; t: number } | undefined>((best, item) => !best || item.v > best.v ? item : best, undefined);
  const travelled = received.slice(1).reduce((sum, p, i) => sum + Math.hypot(p.x - received[i].x, p.y - received[i].y), 0);
  return {
    error: mean(off.map(Math.abs))!, variability: deviation(off)!, turns: flips(signs(off.slice(1).map((value, i) => value - off[i]))), crossings: flips(signs(off)),
    reentries: Math.max(0, inside.filter((now, i) => now && !inside[i - 1]).length - 1),
    slowing: peak && ms > 0 ? 100 * (path.at(-1)!.t - peak.t) / ms : undefined, ratio: travelled ? Math.hypot(path.at(-1)!.x - start.x, path.at(-1)!.y - start.y) / travelled : 1, speedCv: cv(speeds.map(item => item.v)), ms
  };
}

export type Measured = Record<string, { value?: number; n: number }>;
export function measure(recording: Recording): Measured {
  const presses = keyPresses(recording.keys), typed = presses.filter(press => !isModifier(press.code)), moved = movements(recording);
  const holds = typed.map(press => press.up - press.down), gaps = typed.slice(1).map((press, i) => press.down - typed[i].down);
  const shapes = moved.map(shapeOf).filter(shape => shape !== undefined), of = (pick: (shape: Shape) => number | undefined) => shapes.map(pick).filter(value => value !== undefined);
  const offsets = (axis: 'x' | 'y') => moved.map(item => (item.click[axis] - item.target[axis]) / item.target.size);
  const clickHolds = moved.flatMap(item => item.hold ?? []), wheel = recording.wheel.map(step => Math.abs(step.dy)).filter(Boolean);
  // No path at all is a path of no shape: it is on the line, never turns and takes no time.
  const pathless = moved.length > 0 && !shapes.length, or = (value: number | undefined) => pathless ? 0 : value;
  const scatter = [deviation(offsets('x')), deviation(offsets('y'))].filter(value => value !== undefined);
  return {
    trusted: { value: recording.events ? 100 * recording.trusted / recording.events : undefined, n: recording.events },
    keyHoldMs: { value: mean(holds), n: holds.length }, keyHoldCv: { value: cv(holds), n: holds.length },
    interKeyMs: { value: mean(gaps), n: gaps.length }, rolloverPercent: { value: typed.length ? 100 * typed.filter(press => press.rollover).length / typed.length : undefined, n: typed.length },
    movementErrorPx: { value: or(mean(of(s => s.error))), n: moved.length }, movementVariabilityPx: { value: or(mean(of(s => s.variability))), n: moved.length },
    directionChanges: { value: or(mean(of(s => s.turns))), n: moved.length }, axisCrossings: { value: or(mean(of(s => s.crossings))), n: moved.length }, targetReentries: { value: or(mean(of(s => s.reentries))), n: moved.length },
    decelerationPercent: { value: or(mean(of(s => s.slowing))), n: moved.length }, moveMs: { value: or(percentile(of(s => s.ms), 0.5)), n: moved.length },
    pathRatio: { value: mean(of(s => s.ratio)), n: shapes.length }, speedCv: { value: mean(of(s => s.speedCv)), n: shapes.length },
    clickScatter: { value: mean(scatter), n: moved.length }, clickHoldMs: { value: percentile(clickHolds, 0.5), n: clickHolds.length },
    wheelEvents: { value: wheel.length || undefined, n: wheel.length }, wheelDecay: { value: wheel.length ? wheel.at(-1)! / Math.max(...wheel) : undefined, n: wheel.length }
  };
}
