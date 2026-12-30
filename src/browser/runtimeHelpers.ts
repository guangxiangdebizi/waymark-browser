import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { BrowserContext, Page } from 'playwright-core';
import { redactUrl } from '../audit/AuditLog.js';
import { fromRoot } from '../config.js';
import { usage, WaymarkError } from '../errors.js';
import type { ResolvedTargetFacts } from '../core/safetyTypes.js';
import type { RefInfo } from '../types.js';
import { askedQuery, hasTargetQuery, type TargetQuery } from './perception/targetQuery.js';
import { engineRegistry } from './engine/EngineProviderRegistry.js';
export { hasTargetQuery };

interface PointLike { x: number; y: number }
interface RefCheckInput extends TargetQuery {
  kind: string;
  ref?: string;
  fields?: Array<{ ref: string; value: string }>;
  find?: TargetQuery;
  target?: TargetQuery;
  to?: string | PointLike;
  from?: PointLike;
  dx?: number;
  dy?: number;
}

/** Said with a snapshot whose page has nothing of its own to act on: where the elements came from, or what to do. */
export function snapshotNote(refs: Map<string, RefInfo>, frameCount: number): string | undefined {
  const own = [...refs.values()].filter(info => info.frame === undefined).length;
  if (own) return undefined;
  if (refs.size) return 'The page\'s own document has no interactive elements; the ones listed are inside its frames (under the "Frame N: address" lines), and their refs work like any other.';
  if (frameCount > 0) return `The page's own document and its ${frameCount} frame${frameCount > 1 ? 's' : ''} have no interactive elements Waymark can reach. read shows their text; take a screenshot to see the page.`;
  return 'The page has no interactive elements and no frames. If read shows no text either, it may still be loading or be between redirects: wait {"ms": 1000} and snapshot again, or navigate {"action": "reload"}.';
}

/** Said with a read that has frames in it, or of a document that has no text of its own. */
export function readNote(frames: Array<{ frame: number; url: string; text: string }>, own = ''): string {
  const filled = frames.filter(frame => frame.text.trim());
  if (filled.length && own.trim()) return `The page's own text comes first, then that of ${filled.length === 1 ? 'its visible frame' : `its ${filled.length} visible frames`}, each after a "[frame N: address]" line.`;
  if (filled.length) return `The page's own document has no text; this is the text of ${filled.length === 1 ? 'its frame' : `${filled.length} of its frames`}, each after a "[frame N: address]" line. snapshot lists the frames' interactive elements too.`;
  if (frames.length) return `The page's own document and its ${frames.length} frame${frames.length > 1 ? 's' : ''} have no text: the content may be drawn (canvas, images) or not loaded yet. Take a snapshot or a screenshot, or wait {"ms": 1000} and read again.`;
  return 'The page\'s document is empty (no text) and has no frames: it may still be loading or be between redirects. wait {"ms": 1000} and read again, or navigate {"action": "reload"}.';
}

export function checkRefs(input: RefCheckInput): void {
  const valid = /^e[0-9]+$/;
  const bad = (ref: string) => {
    const pair = /^(e[0-9]+)=/.exec(ref);
    return usage(pair
      ? `Invalid ref "${ref}": it looks like REF=VALUE. Pass fields as [{"ref": "${pair[1]}", "value": "..."}] (CLI: waymark fill PAGE ${pair[1]}=VALUE).`
      : `Invalid ref "${ref}": refs look like e12 and come from the page's snapshot.`);
  };
  if (input.ref !== undefined && !valid.test(input.ref)) throw bad(input.ref);
  if (input.kind === 'fill' && !hasTargetQuery(input)) {
    if (!input.fields?.length) throw usage('fill needs fields: [{"ref": "e12", "value": "..."}] or {"e12": "..."} (CLI: waymark fill PAGE e12=VALUE ...).', { kind: 'fill', fields: { e12: '...' } });
    for (const field of input.fields) if (!valid.test(field.ref)) throw bad(field.ref);
  }
  if (input.kind === 'drag') {
    if (typeof input.to === 'string' && !valid.test(input.to)) throw bad(input.to);
    checkDrag(input);
  }
}

const DRAG_EXAMPLE = { kind: 'drag', ref: 'e12', to: 'e15' };

export function checkDrag(input: Omit<RefCheckInput, 'kind' | 'fields'>): void {
  const point = (value: unknown, name: string) => {
    const p = value as Partial<PointLike> | null;
    if (!p || typeof p !== 'object' || typeof p.x !== 'number' || typeof p.y !== 'number' || !Number.isFinite(p.x) || !Number.isFinite(p.y) || p.x < 0 || p.y < 0 || p.x > 100000 || p.y > 100000) {
      throw usage(`${name} must be a point {"x": ..., "y": ...} in the page's viewport: CSS pixels from its top left corner, as in a screenshot at scale 1.`, { kind: 'drag', from: { x: 120, y: 340 }, to: { x: 300, y: 340 } });
    }
  };
  if (input.ref !== undefined && input.from !== undefined) throw usage('drag starts at ref or at from, not both.', DRAG_EXAMPLE);
  if (input.ref === undefined && input.from === undefined) throw usage('drag needs where to press: ref (an element from the snapshot) or from {"x": ..., "y": ...}.', DRAG_EXAMPLE);
  if (input.from !== undefined) point(input.from, 'from');
  const offset = input.dx !== undefined || input.dy !== undefined;
  if (offset && input.to !== undefined) throw usage('drag ends at to, or dx/dy from where it pressed, not both.', DRAG_EXAMPLE);
  if (!offset && input.to === undefined) throw usage('drag needs where to let go: to (a ref, or {"x": ..., "y": ...}) or dx/dy (CSS pixels from where it pressed).', DRAG_EXAMPLE);
  for (const [name, value] of [['dx', input.dx], ['dy', input.dy]] as const) {
    if (value !== undefined && !(typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 10000)) throw usage(`${name} must be a number of CSS pixels between -10000 and 10000.`, { kind: 'drag', ref: 'e12', dx: 180 });
  }
  if (offset && !input.dx && !input.dy) throw usage('drag with dx/dy needs a distance: dx and dy are both 0.', { kind: 'drag', ref: 'e12', dx: 180 });
  if (input.to !== undefined && typeof input.to !== 'string') point(input.to, 'to');
}

export function matchesSite(url: string, patterns: string[] | undefined): boolean {
  return (patterns ?? []).some(pattern => {
    if (pattern.length > 2 && pattern.startsWith('/') && pattern.endsWith('/')) { try { return new RegExp(pattern.slice(1, -1), 'i').test(url); } catch { return false; } }
    return pattern !== '' && url.toLowerCase().includes(pattern.toLowerCase());
  });
}

/**
 * A pattern is written /like this/i, and so is an address: /orders/new. Only what a RegExp takes are flags. Where every
 * character before them stands for itself, no flag but `i` would change what is found, so /shop/us is a path too.
 */
function slashed(text: string): { source: string; flags: string } | undefined {
  const [, source, flags] = /^\/(.+)\/([a-z]*)$/.exec(text) ?? [];
  if (source === undefined || !/^(?!.*(.).*\1)[dgimsuvy]*$/.test(flags)) return undefined;
  return /[\\^$.*+?()[\]{}|]/.test(source) || /^(g?i?|ig)$/.test(flags) ? { source, flags: flags.replace(/[gy]/g, '') } : undefined;
}
export const isPattern = (text: string): boolean => slashed(text) !== undefined;

/** #375: nothing was found, and what was looked for reads like a pattern. Most people expect one of something called grep. */
export const literalPatternNote = (pattern: string): string | undefined => !isPattern(pattern) && /\||\.[*+]|\\[dwsb]|\[.+\]/.test(pattern)
  ? `No line contains ${JSON.stringify(pattern)} as it is written. For a regular expression put it between slashes: ${JSON.stringify(`/${pattern}/i`)}.` : undefined;

/** `name`: what the caller calls the text, for the error. */
export function grepMatcher(pattern: string, name = 'grep'): (line: string) => boolean {
  const literal = slashed(pattern);
  if (literal) {
    let regex: RegExp;
    try { regex = new RegExp(literal.source, literal.flags); } catch (error) { throw usage(`Invalid ${name} pattern ${pattern}: ${error instanceof Error ? error.message : error}`); }
    return line => regex.test(line);
  }
  const needle = pattern.toLowerCase();
  return line => line.toLowerCase().includes(needle);
}

export function resolveBrowserExecutable(configured: string): string | undefined {
  if (configured !== 'auto') return fromRoot(configured);
  const named = process.env.WAYMARK_CHROME?.trim();
  if (named) {
    if (!existsSync(fromRoot(named))) throw new Error(`WAYMARK_CHROME names ${named}, which does not exist`);
    return fromRoot(named);
  }
  // One discovery for every Chromium-family engine (#99): Chrome, then Edge, then Chromium.
  const found = (['chrome', 'edge', 'chromium'] as const).map(kind => engineRegistry.detect(kind)).find(Boolean);
  if (!found) throw new Error('No Chromium executable found; set browser.executablePath or WAYMARK_CHROME');
  return found;
}

export function withoutHash(url: string): string { const at = url.indexOf('#'); return at < 0 ? url : url.slice(0, at); }
export function safeAddress(address: string, base: string): string { try { return new URL(address, base).href; } catch { return address.slice(0, 200); } }
export function linkLabel(href: string, pageUrl: string): string {
  const masked = redactUrl(href);
  try {
    const target = new URL(masked);
    let origin = '';
    try { origin = new URL(pageUrl).origin; } catch { /* not a URL */ }
    const path = target.pathname + target.search;
    return (target.origin === origin ? path : target.host + (path === '/' ? '' : path)).slice(0, 120);
  } catch { return masked.slice(0, 120); }
}
export function bounded<T>(work: Promise<T>, ms: number, failure?: () => Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(failure?.() ?? new Error(`no answer within ${ms} ms`)), ms);
    timer.unref?.();
    work.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}
// Bound only the renderer promise. Late replies must not reach the cache or mutate tab state.
export function domRead<T>(work: Promise<T>, ms: number): Promise<T> {
  return bounded(work, ms, () => new WaymarkError('TIMEOUT', `The page did not answer the DOM read within ${ms} ms.`));
}
export function required(value: string | undefined, name: string): string { if (!value) throw usage(`${name} is required`); return value; }
export function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
export function contentHash(text: string): string { return createHash('sha256').update(text.replace(/^Snapshot: .*$/m, '')).digest('hex').slice(0, 16); }

/** Origins of tabs a person holds (e.g. a CAPTCHA handed over): auth_status skips them. */
export function collectTakenOverOrigins(pages: Map<number, Page>, guard: (id: number) => void): Set<string> {
  const origins = new Set<string>();
  for (const [id, page] of pages) {
    if (page.isClosed()) continue;
    try { guard(id); } catch { try { origins.add(new URL(page.url()).origin); } catch { /* no address */ } }
  }
  return origins;
}

/** The user agent the tabs send, for auth probes: read from a tab nobody has taken over, else DevTools. */
export async function readBrowserUserAgent(pages: Map<number, Page>, context: BrowserContext | undefined, guard: (id: number) => void): Promise<string | undefined> {
  const page = [...pages].find(([id, item]) => { if (item.isClosed()) return false; try { guard(id); return true; } catch { return false; } })?.[1];
  if (page) {
    let timer: NodeJS.Timeout | undefined;
    const value = await Promise.race([
      page.evaluate('navigator.userAgent').then(agent => typeof agent === 'string' ? agent : undefined, () => undefined),
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 2000); })
    ]).finally(() => clearTimeout(timer));
    if (value) return value;
  }
  const browser = context?.browser();
  if (!browser) return undefined;
  try {
    const cdp = await browser.newBrowserCDPSession();
    try { return (await cdp.send('Browser.getVersion')).userAgent; } finally { await cdp.detach().catch(() => undefined); }
  } catch { return undefined; }
}

export async function waitPageClosed(page: Page, ms: number): Promise<boolean> {
  if (page.isClosed()) return true;
  await new Promise<void>(resolve => {
    const done = () => { clearTimeout(timer); page.off('close', done); resolve(); };
    const timer = setTimeout(done, ms);
    page.once('close', done);
  });
  return page.isClosed();
}

/** Part of the message of a failed open whose tab is kept. */
export const STAYS_OPEN = ' The tab stays open on the browser\'s error page.';

/** What to do with the tab that stays, where nothing is known about why its address failed. */
export const staysOpenHint = (pageId: number): string => `Close it with tabs {"action": "close", "page": ${pageId}} (CLI: waymark close ${pageId}), or load another address in it with navigate {"page": ${pageId}, "url": "..."}.`;

export function buildOpenFailedError(pageId: number, error: unknown): WaymarkError {
  const reason = message(error).split('\n')[0];
  return new WaymarkError(error instanceof Error && error.name === 'TimeoutError' ? 'TIMEOUT' : 'NAVIGATION_FAILED',
    `New tab ${pageId} could not load the address (${reason}).${STAYS_OPEN}`, {
      page: pageId, hint: staysOpenHint(pageId), ...(error instanceof WaymarkError && error.data.appLink ? { appLink: error.data.appLink } : {})
    });
}

/**
 * What a query turned out to mean, called what a snapshot calls it. An editor without a label of its own is named by what
 * is typed into it, and that does not belong in the ledger.
 */
function elementOf(facts: ResolvedTargetFacts | undefined): { role: string; name: string } | undefined {
  if (!facts?.found || facts.host) return undefined;
  const editor = facts.isEditable && !['input', 'textarea'].includes(facts.tag ?? ''), name = facts.isEditable ? facts.stableName : facts.accName;
  return name ? { role: editor ? 'textbox' : facts.role ?? facts.tag ?? '', name } : undefined;
}

/** What an act was aimed at, for the ledger: every way there is to say it, and of a typed value only its length. `facts`: what was read of the element before the act. */
export function buildSafeTarget(input: RefCheckInput & { value?: string; key?: string; direction?: string; amount?: number; offset?: PointLike; at?: PointLike; button?: string }, facts?: ResolvedTargetFacts): unknown {
  const element = !input.ref && hasTargetQuery(input) ? elementOf(facts) : undefined, q = { ...askedQuery(input), ...(element ? { element } : {}) };
  if (input.kind === 'fill') return { ...q, ...(input.fields ? { fields: input.fields.map(f => ({ ref: f.ref, valueLength: f.value.length })) } : { valueLength: input.value?.length }) };
  if (input.kind === 'paste' || input.kind === 'type' || input.kind === 'select') return { ...q, ref: input.ref, valueLength: input.value?.length };
  if (input.kind === 'copy') return { ...q, ref: input.ref };
  if (input.kind === 'drag') return { ref: input.ref, from: input.from, to: input.to, dx: input.dx, dy: input.dy };
  return { ...q, ref: input.ref, key: input.key, direction: input.direction, amount: input.amount, offset: input.offset, at: input.at, ...(input.button === 'right' ? { button: input.button } : {}), ...(input.kind === 'scroll' ? { dx: input.dx, dy: input.dy } : {}) };
}
