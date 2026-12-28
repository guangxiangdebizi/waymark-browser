import { usage } from '../errors.js';
import type { DeadlineArgs } from '../core/deadline.js';
import type { WaitKind, WaitSpec } from '../core/ports.js';
export type { WaitKind, WaitSpec };

/**
 * Lenient tool arguments: the shapes agents actually send are accepted and turned into one canonical form, and the
 * older forms keep working. A call that still cannot be understood fails with a corrected example (code USAGE) instead
 * of a schema error, so the agent's next try is right.
 */

const WAIT_KEYS: Array<[WaitKind, string]> = [['time', 'ms'], ['text', 'text'], ['noText', 'noText'], ['selector', 'selector'], ['url', 'url']];
const WAIT_EXAMPLE = { ms: 6000 };

/**
 * wait {ms} | {text} | {noText} | {selector} | {url}, each with an optional timeout; the older
 * {for: "time"|"text"|"selector", value} form is still accepted.
 */
export function normalizeWait(args: Record<string, unknown> = {}): WaitSpec {
  const given: Array<[WaitKind, unknown, string]> = [];
  for (const [kind, key] of WAIT_KEYS) if (args[key] !== undefined && args[key] !== null) given.push([kind, args[key], key]);
  if (args.for !== undefined || args.value !== undefined) {
    const legacy = String(args.for ?? '');
    const kind = (['time', 'text', 'noText', 'selector', 'url'] as const).find(item => item === legacy);
    if (!kind) throw usage(`wait got value without a known "for" (${JSON.stringify(args.for ?? null)}). Use {"ms": 6000}, {"text": "Results"}, {"selector": "#list"}, {"noText": "Loading"} or {"url": "/done"}.`, WAIT_EXAMPLE);
    // {"for": "selector", "selector": "#list"} (both forms at once) names one condition: the key carries it.
    const same = given.find(([item]) => item === kind);
    const value = args.value === undefined || args.value === null ? undefined : args.value;
    if (!same || (value !== undefined && String(value) !== String(same[1]))) {
      if (value === undefined) throw usage(`wait for ${kind} needs value, e.g. ${kind === 'time' ? '{"ms": 6000}' : `{"${kind}": "..."}`}.`, WAIT_EXAMPLE);
      given.push([kind, value, 'for/value']);
    }
  }
  if (!given.length) throw usage('wait needs one of ms, text, noText, selector or url, e.g. {"ms": 6000} or {"text": "Results", "timeout": 10000}.', WAIT_EXAMPLE);
  if (given.length > 1) throw usage(`wait takes one condition, got ${given.map(([, , key]) => key).join(' and ')}. Wait for one, then call wait again if needed.`, WAIT_EXAMPLE);
  const [kind, raw] = given[0];
  const timeout = args.timeout === undefined || args.timeout === null ? undefined : Number(args.timeout);
  if (timeout !== undefined && !(Number.isFinite(timeout) && timeout >= 0)) throw usage('timeout must be a number of milliseconds.', { text: 'Results', timeout: 10000 });
  const deadline = pickDeadline(args);
  if (kind === 'time') {
    const ms = Number(raw);
    if (!Number.isFinite(ms) || ms < 0) throw usage(`ms must be a number of milliseconds (0 or more), got ${JSON.stringify(raw)}.`, WAIT_EXAMPLE);
    return { kind, value: ms, ...(timeout !== undefined ? { timeout } : {}), ...deadline };
  }
  const text = String(raw);
  if (!text.trim()) throw usage(`wait ${kind} needs a non-empty value.`, WAIT_EXAMPLE);
  return { kind, value: text, ...(timeout !== undefined ? { timeout } : {}), ...deadline };
}

/** The caller's limit for the whole call, passed on as given: the runtime checks it. */
export function pickDeadline(args: Record<string, unknown>): DeadlineArgs {
  return { ...(args.deadlineMs === undefined ? {} : { deadlineMs: args.deadlineMs as number }), ...(args.deadlineAt === undefined ? {} : { deadlineAt: args.deadlineAt as number }) };
}

export type NavigateAction = 'url' | 'back' | 'forward' | 'reload';

/** navigate {url} means action url; {action: "back"|"forward"|"reload"}; "goto" is url. */
export function normalizeNavigate(args: Record<string, unknown> = {}): { action: NavigateAction; url?: string; newTab: boolean } {
  const url = typeof args.url === 'string' && args.url.trim() ? args.url.trim() : undefined;
  let action = args.action === undefined || args.action === null ? undefined : String(args.action);
  if (action === 'goto') action = 'url';
  if (action === undefined) {
    if (!url) throw usage('navigate needs url (to open an address) or action "back", "forward" or "reload", e.g. {"url": "https://example.com"}.', { url: 'https://example.com' });
    action = 'url';
  }
  if (!['url', 'back', 'forward', 'reload'].includes(action)) throw usage(`Unknown navigate action ${JSON.stringify(action)}: use url (or just pass url), back, forward or reload.`, { url: 'https://example.com' });
  if (action === 'url' && !url) throw usage('url is required: navigate {"url": "https://example.com"}.', { url: 'https://example.com' });
  if (args.newTab && action !== 'url') throw usage('newTab works only when opening an address: {"url": "...", "newTab": true}.', { url: 'https://example.com', newTab: true });
  return { action: action as NavigateAction, ...(action === 'url' ? { url } : {}), newTab: Boolean(args.newTab) };
}

export type TabsAction = 'list' | 'new' | 'close' | 'active' | 'claim' | 'release';

/** tabs {} lists; {url} alone opens; "open" and "activate" are accepted for new and active. */
export function normalizeTabsAction(action: unknown, url?: unknown): TabsAction {
  if (action === undefined || action === null || action === '') return typeof url === 'string' && url ? 'new' : 'list';
  const value = String(action).toLowerCase();
  const known: Record<string, TabsAction> = { list: 'list', new: 'new', open: 'new', close: 'close', active: 'active', activate: 'active', claim: 'claim', release: 'release' };
  const resolved = known[value];
  if (!resolved) throw usage(`Unknown tabs action ${JSON.stringify(action)}: use list, new (open), active (activate), close, claim or release.`, { action: 'list' });
  return resolved;
}

/** A field value: text as given; numbers and booleans as their text (fill "true" checks a checkbox). */
export function scalarText(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (value === null) return '';
  return typeof value === 'string' ? value : String(value);
}

/** act type/fill/paste with ref + text (without value) treats text as the value to enter (#46). */
export function normalizeActValue(args: { kind?: string; ref?: string; value?: unknown; text?: unknown }): { value?: string; text?: string } {
  if (args.value !== undefined && args.value !== null) return { value: scalarText(args.value) };
  if (args.ref && ['type', 'fill', 'paste'].includes(args.kind ?? '') && typeof args.text === 'string') {
    return { value: args.text, text: undefined };
  }
  return {};
}

/** act arguments for fill: one field may also come as {kind: "fill", ref, value}, the way click and type take a ref. */
export function normalizeFill<T extends { kind?: string; ref?: string; value?: unknown; fields?: unknown }>(args: T): { ref?: string; fields?: Array<{ ref: string; value: string }> } {
  const fields = normalizeFields(args.fields);
  if (fields || args.kind !== 'fill' || args.ref === undefined || args.value === undefined || args.value === null) return { ref: args.ref, fields };
  return { ref: undefined, fields: [{ ref: args.ref, value: scalarText(args.value) ?? '' }] };
}

/** fill fields as [{ref, value}] (as before) or as an object {"e4": "Tom", "e5": "tom@example.com"}. */
export function normalizeFields(fields: unknown): Array<{ ref: string; value: string }> | undefined {
  if (fields === undefined || fields === null) return undefined;
  if (Array.isArray(fields)) return fields.map(field => ({ ref: String((field as { ref?: unknown })?.ref ?? ''), value: scalarText((field as { value?: unknown })?.value) ?? '' }));
  if (typeof fields === 'object') return Object.entries(fields as Record<string, unknown>).map(([ref, value]) => ({ ref, value: scalarText(value) ?? '' }));
  throw usage('fields must be [{"ref": "e4", "value": "Tom"}] or {"e4": "Tom"}.', { kind: 'fill', fields: { e4: 'Tom' } });
}

/** auth_status sites: a list, or one string naming several, separated by commas or spaces (agents send both). */
export function siteList(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  const items = Array.isArray(value) ? value.map(String) : String(value).split(/[\s,]+/);
  return items.map(item => item.trim()).filter(Boolean);
}
