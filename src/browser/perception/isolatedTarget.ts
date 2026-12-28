import { pageSeed } from '../../core/experiment.js';
import type { Frame, Page } from 'playwright-core';
import { WaymarkError } from '../../errors.js';
import { framePool } from '../protocol/framePool.js';
import { AIM_SOURCE, checkOffset, WHEEL_SOURCE, type Aim, type AimSpec } from './aimPoint.js';
import { DEEP_DOM_SOURCE } from './deepDom.js';
import { FIELD_SOURCE, type FieldFacts } from './fieldKind.js';
import { evalInRefWorld } from './refWorld.js';
import { TARGET_POOL_SOURCE } from './targetPool.js';

export interface TargetQuery {
  selector?: string;
  text?: string;
  role?: string;
  name?: string;
  exact?: boolean;
  frame?: number;
  nth?: number;
}

export interface IsolatedTargetMatch {
  x: number;
  y: number;
  /** The same point for a script in the element's own document, whose viewport begins elsewhere when it is a frame's. */
  own: { frame: Frame; x: number; y: number };
  /** How the point was chosen, see AIM_SOURCE. */
  aim: Aim;
  box: { x: number; y: number; width: number; height: number };
  tag: string;
  type: string;
  role: string;
  /** The field it stands for, which decides how it is filled. */
  field: FieldFacts;
  href?: string;
  label: string;
  frame?: number;
}

interface RawMatch {
  box: { x: number; y: number; width: number; height: number };
  tag: string;
  type: string;
  role: string;
  field?: FieldFacts;
  href?: string;
  label: string;
  exactHit: boolean;
  point?: Aim;
}

export function hasTargetQuery(input: Partial<TargetQuery> & { find?: TargetQuery; target?: TargetQuery }): boolean {
  const q = input.find ?? input.target ?? input;
  return Boolean(q.selector || q.text || q.role || q.name);
}

/** Every field of a query, in one place for whoever carries it out, writes it down or repeats it: the compiler wants a new one here (#277). */
const QUERY_FIELDS = Object.keys({ selector: 0, text: 0, role: 0, name: 0, exact: 0, frame: 0, nth: 0 } satisfies Record<keyof TargetQuery, 0>) as Array<keyof TargetQuery>;

export function mergeTargetQuery(input: Partial<TargetQuery> & { find?: TargetQuery; target?: TargetQuery }): TargetQuery {
  const f = input.find ?? input.target ?? {};
  return Object.fromEntries(QUERY_FIELDS.map(field => [field, f[field] ?? input[field]])) as TargetQuery;
}

/** The query as it was asked, with nothing in it that was not: what the ledger keeps, and what a script made of it repeats. */
export function askedQuery(input: Parameters<typeof mergeTargetQuery>[0]): TargetQuery {
  return Object.fromEntries(Object.entries(mergeTargetQuery(input)).filter(([, value]) => value !== undefined));
}

/**
 * The frame meant: a Frame itself (refs keep theirs), or a snapshot frame index, 1-based over the live, non-main
 * frames, with 0 or undefined for the main frame.
 */
export function frameOf(page: Page, frameRef: number | Frame | undefined): Frame {
  if (typeof frameRef === 'object') {
    if (frameRef.isDetached()) throw new WaymarkError('TARGET_NOT_FOUND', 'The target frame has been detached');
    return frameRef;
  }
  const frame = !frameRef || frameRef < 1 ? page.mainFrame() : page.frames().filter(f => f !== page.mainFrame() && !f.isDetached())[frameRef - 1];
  if (!frame || frame.isDetached()) throw new WaymarkError('TARGET_NOT_FOUND', `Frame ${frameRef} does not exist on this page`);
  return frame;
}

/**
 * Evaluates a read-only expression apart from the page, in a world whose prototypes the page has not touched and where
 * it sees nothing of it. Without a DevTools session (Firefox, Camoufox), or for a frame that cannot be told from its
 * twins, that is Playwright's own content world; the page's world is never used.
 */
export async function evalInIsolatedWorld<T>(page: Page, frameRef: number | Frame | undefined, expression: string): Promise<{ result: T; frame: Frame }> {
  const frame = frameOf(page, frameRef);
  const reply = await framePool.evaluate<T>(page, frame, expression);
  return { result: reply ? reply.value : await evalInRefWorld<T>(frame, expression), frame };
}

/**
 * Evaluates an expression that looks for `query` with TARGET_POOL_SOURCE. When that does not settle which element is
 * meant, it runs once more in the world that keeps the refs: only there are the names known that the last snapshot gave
 * (#251).
 */
export async function evalQuery<T>(page: Page, query: TargetQuery, expression: string, settled: (result: T) => boolean): Promise<{ result: T; frame: Frame }> {
  const first = await evalInIsolatedWorld<T>(page, query.frame, expression);
  if (query.selector || settled(first.result)) return first;
  return { ...first, result: await evalInRefWorld<T>(first.frame, expression) };
}

// Resolve focus in the isolated document, then use Playwright's utility world to
// obtain the native frame handle. Anchor every step, including open shadow roots.
const focusedPath = `(() => {
  let el = document.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  if (!el || !['IFRAME', 'FRAME'].includes(el.tagName)) return '';
  const steps = [];
  while (el !== document.documentElement) {
    const parent = el.parentNode;
    const index = Array.prototype.indexOf.call(parent.children, el) + 1;
    steps.unshift(CSS.escape(el.localName) + ':nth-child(' + index + ')');
    el = parent instanceof ShadowRoot ? parent.host : parent;
  }
  return ':root > ' + steps.join(' > ');
})()`;

export async function focusedFrame(page: Page): Promise<Frame> {
  let frame = page.mainFrame();
  for (let depth = 0; depth < 32; depth++) {
    if (!frame.childFrames().length) return frame;
    const { result: path } = await evalInIsolatedWorld<string>(page, frame, focusedPath);
    if (!path) return frame;
    const handles = await frame.$$(path);
    try {
      const child = handles.length === 1 ? await handles[0].contentFrame() : null;
      if (!child || child.isDetached() || child.parentFrame() !== frame) {
        throw new WaymarkError('TARGET_DRIFT', 'The focused frame changed during assessment.');
      }
      frame = child;
    } finally {
      await Promise.all(handles.map(handle => handle.dispose().catch(() => undefined)));
    }
  }
  throw new WaymarkError('TARGET_DRIFT', 'Could not resolve nested frame focus.');
}

/** One evaluation resolves the query and, when it names a single element, scrolls to it and picks the point in it. */
function buildProbeExpression(query: TargetQuery, spec: AimSpec): string {
  return `(() => {
    ${DEEP_DOM_SOURCE}
    ${FIELD_SOURCE}
    const Q = ${JSON.stringify(query)}, spec = ${JSON.stringify({ ...spec, seed: pageSeed() })};
    const pool = (${TARGET_POOL_SOURCE})(Q);
    const picked = pool[Q.nth ?? 0];
    if (picked && (Q.nth !== undefined || pool.length === 1)) {
      const part = spec.offset ? picked.el : picked.aim;
      if (!spec.wheel) part.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      picked.point = (${spec.wheel ? WHEEL_SOURCE : AIM_SOURCE})(part, spec);
      const r = part.getBoundingClientRect();
      picked.box = { x: r.x, y: r.y, width: r.width, height: r.height };
      picked.field = fieldFacts(picked.el);
    }
    return pool.map(({ el: _el, aim: _aim, ...rest }) => rest);
  })()`;
}

export async function resolveIsolatedTarget(page: Page, query: TargetQuery, _timeoutMs = 5000, spec: AimSpec = {}): Promise<IsolatedTargetMatch> {
  const { result: matches, frame } = await evalQuery<RawMatch[]>(page, query, buildProbeExpression(query, spec), found => found.length === 1 || found.length > 1 && query.nth !== undefined);
  if (!matches.length) {
    throw new WaymarkError('TARGET_NOT_FOUND', `No visible element matched ${JSON.stringify(query)}.`, { query });
  }
  const index = query.nth ?? 0;
  if (query.nth === undefined && matches.length > 1) {
    throw new WaymarkError('AMBIGUOUS_TARGET', `${matches.length} visible elements matched ${JSON.stringify(query)}; pass nth (0-based) or a narrower selector.`, {
      query,
      candidates: matches.slice(0, 5).map((m, i) => ({ nth: i, tag: m.tag, role: m.role, label: m.label }))
    });
  }
  const picked = matches[index];
  if (!picked?.point) {
    throw new WaymarkError('TARGET_NOT_FOUND', `Match index nth=${index} out of range (found ${matches.length}).`, { query, found: matches.length });
  }
  if (spec.offset) checkOffset(picked.point, spec.offset);
  let offsetX = 0;
  let offsetY = 0;
  if (frame !== page.mainFrame()) {
    const frameEl = await frame.frameElement().catch(() => null);
    const frameBox = frameEl ? await frameEl.boundingBox().catch(() => null) : null;
    if (frameBox) { offsetX = frameBox.x; offsetY = frameBox.y; }
  }
  const box = { x: picked.box.x + offsetX, y: picked.box.y + offsetY, width: picked.box.width, height: picked.box.height };
  return {
    x: box.x + picked.point.x,
    y: box.y + picked.point.y,
    own: { frame, x: picked.box.x + picked.point.x, y: picked.box.y + picked.point.y },
    aim: picked.point,
    box,
    tag: picked.tag,
    type: picked.type,
    role: picked.role,
    field: picked.field!,
    href: picked.href,
    label: picked.label,
    ...(query.frame ? { frame: query.frame } : {})
  };
}
