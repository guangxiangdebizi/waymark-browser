import { POINTER_BUTTONS, type PointerActor } from '../../core/options.js';
import { usage, WaymarkError } from '../../errors.js';
import type { ActInput, ViewportPoint } from '../session/actTypes.js';

export const QUERY_KEYS = ['selector', 'text', 'role', 'name', 'exact', 'frame', 'nth'] as const;
export const EXPECT_KEYS = ['url', 'title', 'text', 'noText', 'selector', 'opened', 'timeoutMs'] as const;

const MAX_SCROLL_PX = 100_000;

/** The names in `value` that nothing reads, nested query and expect objects included ("find.label"). */
export function unknownKeys(value: object, known: readonly string[]): string[] {
  const extra = (part: unknown, keys: readonly string[], prefix: string) => part && typeof part === 'object' && !Array.isArray(part)
    ? Object.entries(part).filter(([key, item]) => item !== undefined && !keys.includes(key)).map(([key]) => prefix + key) : [];
  const { find, target, expect } = value as Record<string, unknown>;
  return [...extra(value, known, ''), ...extra(find, QUERY_KEYS, 'find.'), ...extra(target, QUERY_KEYS, 'target.'), ...extra(expect, EXPECT_KEYS, 'expect.')];
}

/** A dropped argument makes a step do something else and still report success, so an unknown name is refused. */
export function rejectUnknown(what: string, value: object, known: readonly string[], hint = ''): void {
  const unknown = unknownKeys(value, known);
  if (!unknown.length) return;
  throw usage(`Unknown ${what} argument${unknown.length > 1 ? 's' : ''} ${unknown.map(key => JSON.stringify(key)).join(', ')}; nothing was done. ${hint}Accepted: ${known.join(', ')}.`, { kind: 'click', ref: 'e12', offset: { x: 10, y: 10 } });
}

function checkPoint(value: unknown, name: string): void {
  const p = value as Partial<ViewportPoint> | null;
  if (!p || typeof p !== 'object' || !Number.isFinite(p.x) || !Number.isFinite(p.y)) throw usage(`${name} must be a point {"x": ..., "y": ...} in CSS pixels.`, { kind: 'click', ref: 'e12', offset: { x: 10, y: 10 } });
}

/** Folds the `position` alias into `offset` and checks where a click/hover lands and how far a scroll goes. */
export function normalizeGeometry(raw: ActInput): ActInput {
  const { position, ...input } = raw;
  if (position !== undefined) {
    if (input.offset !== undefined) throw usage('position is another name for offset; pass one of them.', { kind: 'click', ref: 'e12', offset: { x: 10, y: 10 } });
    input.offset = position;
  }
  for (const name of ['offset', 'at'] as const) {
    if (input[name] === undefined) continue;
    if (input.kind !== 'click' && input.kind !== 'hover') throw usage(`${name} works with click and hover, not ${input.kind}.`, { kind: 'click', ref: 'e12', offset: { x: 10, y: 10 } });
    checkPoint(input[name], name);
  }
  if (input.at && (input.offset || input.ref || input.selector || input.text || input.role || input.name || input.find || input.target)) {
    throw usage('at is a point of the viewport and takes no target. For a point inside an element use its ref (or a query) with offset.', { kind: 'click', at: { x: 120, y: 340 } });
  }
  if (input.button !== undefined) {
    if (input.kind !== 'click') throw usage(`button works with click, not ${input.kind}.`, { kind: 'click', ref: 'e12', button: 'right' });
    if (!POINTER_BUTTONS.includes(input.button)) throw usage(`button must be ${POINTER_BUTTONS.map(name => `"${name}"`).join(' or ')}, not ${JSON.stringify(input.button)}; nothing was clicked.`, { kind: 'click', ref: 'e12', button: 'right' });
  }
  if (input.onDialog !== undefined && input.onDialog !== 'accept' && input.onDialog !== 'dismiss') throw usage('onDialog must be "accept" or "dismiss".', { kind: 'click', ref: 'e12', onDialog: 'accept' });
  if (input.promptText !== undefined && input.onDialog !== 'accept') throw usage('promptText is the answer to a prompt and needs onDialog: "accept".', { kind: 'click', ref: 'e12', onDialog: 'accept', promptText: '...' });
  if (input.kind === 'scroll') {
    for (const [name, value] of [['dx', input.dx], ['dy', input.dy]] as const) {
      if (value !== undefined && !(Number.isFinite(value) && Math.abs(value) <= MAX_SCROLL_PX)) throw usage(`${name} must be a number of CSS pixels between -${MAX_SCROLL_PX} and ${MAX_SCROLL_PX}.`, { kind: 'scroll', dy: 600 });
    }
  }
  return input;
}

/** A pointer that cannot press the button would click with the primary one, which does something else. */
export function requireButton(input: Pick<ActInput, 'button'>, pointer: Pick<PointerActor, 'manifest' | 'buttons'>): void {
  if (!input.button || input.button === 'left' || pointer.buttons?.includes(input.button)) return;
  throw new WaymarkError('UNSUPPORTED', `The pointer provider ${pointer.manifest.id} has no ${input.button} button; nothing was clicked. Choose another provider in the pointer slot.`, { button: input.button, provider: pointer.manifest.id });
}

const NOTCH_PX = 160;

/** The wheel delta of a scroll: dx/dy as given when there is either, otherwise `amount` notches in `direction`. */
export function wheelDelta(input: Pick<ActInput, 'dx' | 'dy' | 'amount' | 'direction'>): ViewportPoint {
  if (input.dx !== undefined || input.dy !== undefined) return { x: input.dx ?? 0, y: input.dy ?? 0 };
  const amount = (input.amount ?? 3) * NOTCH_PX, delta = input.direction === 'up' || input.direction === 'left' ? -amount : amount;
  return input.direction === 'left' || input.direction === 'right' ? { x: delta, y: 0 } : { x: 0, y: delta };
}
