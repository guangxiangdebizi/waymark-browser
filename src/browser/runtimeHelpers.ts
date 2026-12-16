import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { BrowserContext, Page } from 'playwright-core';
import { redactUrl } from '../audit/AuditLog.js';
import { fromRoot } from '../config.js';
import { usage, WaymarkError } from '../errors.js';
import type { RefInfo } from '../types.js';
import { hasTargetQuery, type TargetQuery } from './perception/isolatedTarget.js';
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

/** Said with a read of a document that has no text of its own. */
export function readNote(frames: Array<{ frame: number; url: string; text: string }>): string {
  const filled = frames.filter(frame => frame.text.trim());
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

export function grepMatcher(pattern: string): (line: string) => boolean {
  const literal = /^\/(.+)\/([a-z]*)$/.exec(pattern);
  if (literal) {
    let regex: RegExp;
    try { regex = new RegExp(literal[1], literal[2].replace(/[gy]/g, '')); } catch (error) { throw usage(`Invalid grep pattern ${pattern}: ${error instanceof Error ? error.message : error}`); }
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
  const local = process.env.LOCALAPPDATA ?? '';
  const candidates = process.platform === 'win32' ? [
    `${local}\\Google\\Chrome\\Application\\chrome.exe`,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
  ] : process.platform === 'darwin' ? [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    join(homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
  ] : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge', '/snap/bin/chromium'];
  const found = candidates.find(existsSync);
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
export const refNumber = (ref: string) => Number(ref.slice(1)) || 0;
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

/** Micro-actions that only touch the page they are on; everything else may navigate and gets the full settle budget. */
const MICRO_ACTS = new Set(['fill', 'type', 'select', 'paste', 'hover', 'scroll']);

/**
 * Settle after an action within one hard time budget (quiet-period OR cap), awaiting finite CSS animations inside that
 * same budget — never the old uncapped +1500ms on top. For a same-URL micro-action on a ready document the budget is
 * tiny (quiet 40–80ms, cap 150–350ms) and attribute-only heartbeat mutations (style / data-* / aria-live without any
 * childList or form-control change) do not reset the quiet timer, so a page that mutates continuously (telemetry,
 * live regions) settles in ~100–350ms instead of stalling on the cap every time (#6).
 */
export async function settleAfterAct(page: Page, kind: string, beforeUrl: string, settleMs = 200): Promise<void> {
  let micro = MICRO_ACTS.has(kind) && page.url() === beforeUrl;
  if (micro) micro = (await page.evaluate('document.readyState').catch(() => '')) === 'complete';
  const quietMs = micro ? Math.min(80, Math.max(40, settleMs)) : 200;
  const maxMs = micro ? Math.min(350, Math.max(150, settleMs * 2)) : 2000;
  await settleDom(page, quietMs, maxMs, micro);
}

/** Wait until the DOM stops changing (quietMs without mutations) and finite animations end, all bounded by maxMs. */
export async function settleDom(page: Page, quietMs = 200, maxMs = 2000, ignoreHeartbeat = false): Promise<void> {
  await page.evaluate(`new Promise(resolve => {
    const deadline = Date.now() + ${maxMs};
    const ignore = ${ignoreHeartbeat};
    let timer, finished = false;
    const heartbeat = m => m.type === 'attributes' && (m.attributeName === 'style' || (m.attributeName || '').indexOf('data-') === 0 || m.attributeName === 'aria-live' || m.attributeName === 'aria-busy');
    const settle = () => {
      if (finished) return; finished = true; observer.disconnect(); clearTimeout(cap); clearTimeout(timer);
      const left = Math.max(0, deadline - Date.now());
      const running = (document.getAnimations ? document.getAnimations() : [])
        .filter(a => a.playState === 'running' && a.effect && Number.isFinite(a.effect.getComputedTiming().endTime));
      Promise.race([Promise.all(running.map(a => a.finished.catch(() => null))), new Promise(r => setTimeout(r, left))]).then(() => resolve(true));
    };
    const observer = new MutationObserver(records => { if (ignore && records.every(heartbeat)) return; clearTimeout(timer); timer = setTimeout(settle, ${quietMs}); });
    observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
    timer = setTimeout(settle, ${quietMs}); const cap = setTimeout(settle, ${maxMs});
  })`).catch(() => undefined);
}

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

export function buildOpenFailedError(pageId: number, error: unknown): WaymarkError {
  const reason = message(error).split('\n')[0];
  return new WaymarkError(error instanceof Error && error.name === 'TimeoutError' ? 'TIMEOUT' : 'NAVIGATION_FAILED',
    `New tab ${pageId} could not load the address (${reason}). The tab stays open on the browser's error page.`, {
      page: pageId, hint: `Close it with tabs {"action": "close", "page": ${pageId}} (CLI: waymark close ${pageId}), or load another address in it with navigate {"page": ${pageId}, "url": "..."}.`
    });
}

export function buildSafeTarget(input: RefCheckInput & { value?: string; key?: string; direction?: string; amount?: number }): unknown {
  const q = { ...(input.selector ? { selector: input.selector } : {}), ...(input.text ? { text: input.text } : {}), ...(input.find ? { find: input.find } : {}), ...(input.nth !== undefined ? { nth: input.nth } : {}), ...(input.frame !== undefined ? { frame: input.frame } : {}) };
  if (input.kind === 'fill') return { ...q, fields: input.fields?.map(f => ({ ref: f.ref, valueLength: f.value.length })) };
  if (input.kind === 'paste' || input.kind === 'type' || input.kind === 'select') return { ...q, ref: input.ref, valueLength: input.value?.length };
  if (input.kind === 'copy') return { ...q, ref: input.ref };
  if (input.kind === 'drag') return { ref: input.ref, from: input.from, to: input.to, dx: input.dx, dy: input.dy };
  return { ...q, ref: input.ref, key: input.key, direction: input.direction, amount: input.amount };
}
