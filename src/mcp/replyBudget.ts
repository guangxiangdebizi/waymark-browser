import { randomBytes } from 'node:crypto';
import type { Actor } from '../audit/Actor.js';
import { usage, WaymarkError } from '../errors.js';
import type { ToolProfile } from './toolProfiles.js';

/**
 * How long a reply may be (#185). On a long task the results fill a model's context, not the tool list. A connection has
 * a budget in characters; what does not fit is kept here, named in `leftOut`, and fetched with the handle beside it.
 */
export const REPLY_DETAILS = ['brief', 'normal', 'full'] as const;
export type ReplyDetail = typeof REPLY_DETAILS[number];

/**
 * What the small profiles get. The text of the longest of 974 snapshots in nine ledgers was about 18,000 characters, so
 * a snapshot rarely loses anything; it is the long page texts that come in parts. `full` has none, as before.
 */
const NORMAL_CHARS = 24_000;
const BRIEF_CHARS = 6_000;
/** What stands around the main part of a reply: address, title, notes, the envelope. */
const AROUND_CHARS = 1_500;
/** The marks of untrusted content, their nonces and the origin. */
export const ENVELOPE_CHARS = 400;
const SMALLEST = 2_000;

/** The refs of a snapshot are in its lines too; only connections that always had the map still get it. */
export const isSlim = (profile: ToolProfile): boolean => profile !== 'full';

/** Infinity: no limit. The caller's own word on one call goes before that of the connection. */
export function budgetFor(profile: ToolProfile, actor: Pick<Actor, 'replyBudget'>, detail?: unknown): number {
  const own = actor.replyBudget ?? (isSlim(profile) ? NORMAL_CHARS : Infinity);
  if (detail === 'full') return Infinity;
  return detail === 'brief' ? Math.min(own, BRIEF_CHARS) : own;
}
/** The part of a budget for the text a call is about. */
export const mainPart = (budget: number | undefined): number | undefined => budget === undefined ? undefined : Math.max(SMALLEST / 2, budget - AROUND_CHARS);

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const sizeOf = (value: unknown) => JSON.stringify(value)?.length ?? 0;

/** Leaves out what is said twice. The full list of refs repeats every line of `text`, and was 80% of a snapshot (#156). */
export function slimReply(tool: string, value: unknown): unknown {
  if (tool !== 'snapshot' || !isObject(value) || !isObject(value.refs)) return value;
  const { refs, text, ...rest } = value;
  // A difference has its lines in added and changed.
  if (Array.isArray(rest.added)) return rest;
  return { ...rest, ...(rest.unchanged === true ? {} : { refCount: Object.keys(refs).length, text }) };
}

/** A page text has its own way to go on, `nextOffset`; it is shortened with that when escapes make it longer than asked. */
export function fitText<T extends { text: string; offset?: number }>(reply: T, chars: number | undefined): T {
  const text = fittingText(reply.text, chars);
  return text === reply.text ? reply : { ...reply, text, truncated: true, nextOffset: (reply.offset ?? 0) + text.length };
}

export interface LeftOutField { field: string; listed: number; total: number; unit: 'items' | 'characters'; rest: string }
interface Kept { owner: string; value: unknown[] | string; field: string; chars: number }

/** Kept parts are for the next few calls: a caller that wants them asks soon. */
const KEPT_FIELDS = 64;
const KEPT_CHARS = 16_000_000;

/** What replies left out, for whoever they were for. It is in memory only and holds the latest. */
export class KeptReplies {
  private readonly kept = new Map<string, Kept>();
  private chars = 0;

  /** Cuts the longest list or text, again and again, until the reply fits; what was cut is named with how to get it. */
  fit(value: unknown, budget: number, owner: string): unknown {
    if (budget === Infinity || !isObject(value) || sizeOf(value) <= budget) return value;
    // A text that was cut before (cut) and does not fit yet goes on being the same one, with one handle.
    const reply = structuredClone(value), given = asList(reply.leftOut), ours = (item: unknown): item is LeftOutField => isObject(item) && /^k[0-9a-f]+:/.test(String(item.rest)), left = given.filter(ours);
    delete reply.leftOut;
    for (let round = 0; round < 12; round++) {
      const used = sizeOf(reply) + sizeOf(left);
      if (used <= budget) break;
      const spot = longest(reply);
      if (!spot) break;
      const over = used + 200 - budget, { holder, key, path, chars } = spot, whole = holder[key] as unknown[] | string;
      const listed = typeof whole === 'string' ? cutText(whole, over, chars) : cutList(whole, over);
      if (listed >= whole.length) break;
      // A page text goes on at `nextOffset`: it has to say where this part really ends, or the reader misses a piece.
      if (path === 'text' && isPaged(reply)) { Object.assign(reply, { text: whole.slice(0, listed), truncated: true, nextOffset: (Number(reply.offset) || 0) + listed }); continue; }
      const before = left.find(item => item.field === path);
      const id = before ? before.rest.split(':')[0] : this.keep(owner, path, whole, chars);
      holder[key] = whole.slice(0, listed);
      const entry: LeftOutField = { field: path, listed, total: before?.total ?? whole.length, unit: typeof whole === 'string' ? 'characters' : 'items', rest: `${id}:${listed}` };
      if (before) Object.assign(before, entry); else left.push(entry);
    }
    if (left.length) return { ...reply, leftOut: [...given.filter(item => !ours(item)), ...left] };
    return value.leftOut === undefined ? reply : { ...reply, leftOut: value.leftOut };
  }

  /** The same for one text that cannot be asked for again: `chars` of it, or as many as fit the budget, and `rest` goes on. */
  cut<T extends object>(value: T, field: keyof T & string, chars: number, owner: string, budget = Infinity): T {
    const whole = value[field];
    if (typeof whole !== 'string') return value;
    const text = fittingText(whole.slice(0, chars), budget), listed = text.length;
    const { truncated: _truncated, nextOffset: _nextOffset, ...reply } = value as Json;
    if (listed === whole.length) return reply as T;
    const left: LeftOutField = { field, listed, total: whole.length, unit: 'characters', rest: `${this.keep(owner, field, whole)}:${listed}` };
    return { ...reply, [field]: text, leftOut: [left] } as T;
  }

  /** The next part, `chars` long at most. */
  rest(handle: string, owner: string, chars: number): Json {
    const [, id, from] = /^(k[0-9a-f]+):(\d+)$/.exec(handle) ?? [], kept = id ? this.kept.get(id) : undefined;
    if (!id) throw usage(`rest is a handle from the leftOut of a reply, not ${JSON.stringify(handle)}.`, { rest: 'k3f9a1:120' });
    if (!kept || kept.owner !== owner) throw new WaymarkError('SNAPSHOT_STALE', 'What that reply left out is not kept any more; make the call again, with detail: "full" or a narrower question.', { rest: handle });
    const { value, field } = kept, start = Math.min(Number(from), value.length);
    let end = start, used = 0;
    if (typeof value === 'string') end = Math.min(value.length, start + chars);
    else while (end < value.length) {
      const size = sizeOf(value[end]);
      if (end !== start && used + size > chars) break;
      used += size;
      end++;
    }
    const more = end < value.length ? { leftOut: [{ field, listed: end, total: value.length, unit: typeof value === 'string' ? 'characters' : 'items', rest: `${id}:${end}` }] } : {};
    return { field, from: start, total: value.length, [typeof value === 'string' ? 'text' : 'items']: value.slice(start, end), ...more };
  }

  private keep(owner: string, field: string, value: unknown[] | string, chars = sizeOf(value)): string {
    const id = `k${randomBytes(4).toString('hex')}`;
    this.kept.set(id, { owner, value, field, chars });
    this.chars += chars;
    for (const [old, { chars: size }] of this.kept) {
      if (this.kept.size <= KEPT_FIELDS && this.chars <= KEPT_CHARS || old === id) break;
      this.kept.delete(old);
      this.chars -= size;
    }
    return id;
  }
}
const isPaged = (reply: Json): boolean => typeof reply.totalLength === 'number' && 'truncated' in reply;
const asList = (value: unknown): unknown[] => value === undefined ? [] : Array.isArray(value) ? value : [value];

/** Never cut: an image or file asked for as a whole, and what says how the call went. */
const WHOLE = new Set(['base64', 'error', 'note', 'warning', 'warnings', 'notices', 'leftOut', 'url', 'title']);
interface Spot { holder: Json; key: string; path: string; chars: number }

/** Follows the largest child down to a list or a text that can be shortened. */
function longest(root: Json): Spot | undefined {
  let holder = root, path = '';
  for (let depth = 0; depth < 8; depth++) {
    const [key, chars] = Object.entries(holder).filter(([name, item]) => !WHOLE.has(name) && (isObject(item) || (typeof item === 'string' ? item.length > 400 : Array.isArray(item) && item.length > 0)))
      .map(([name, item]) => [name, sizeOf(item)] as const).sort((a, b) => b[1] - a[1])[0] ?? [];
    if (key === undefined) return undefined;
    const item = holder[key], at = path ? `${path}.${key}` : key;
    if (typeof item === 'string') return { holder, key, path: at, chars };
    if (Array.isArray(item)) {
      // One huge entry: cut inside it. Reuse the list size above; encoding the list per row is quadratic.
      const big = item.findIndex(entry => isObject(entry) && sizeOf(entry) > chars * 0.7);
      if (big < 0) return item.length > 1 || typeof item[0] !== 'string' ? { holder, key, path: at, chars } : undefined;
      holder = item[big] as Json; path = `${at}.${big}`;
    } else { holder = item as Json; path = at; }
  }
  return undefined;
}
function fittingText(text: string, budget: number | undefined): string {
  if (budget === undefined || budget === Infinity) return text;
  while (text.length > 200) {
    const chars = sizeOf(text);
    if (chars <= budget) break;
    text = text.slice(0, cutText(text, chars - budget, chars));
  }
  return text;
}
function cutText(text: string, over: number, chars: number): number {
  // Escapes make the text longer in the reply than it is.
  const factor = chars / Math.max(1, text.length);
  return Math.max(200, Math.floor(text.length - over / factor));
}
function cutList(list: unknown[], over: number): number {
  let keep = list.length;
  for (let saved = 0; keep > 0 && saved < over; keep--) saved += sizeOf(list[keep - 1]) + 1;
  return keep;
}
