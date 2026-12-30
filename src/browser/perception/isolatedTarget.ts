import { pageSeed } from '../../core/experiment.js';
import type { Frame, Page } from 'playwright-core';
import { WaymarkError } from '../../errors.js';
import { framePool } from '../protocol/framePool.js';
import { AIM_IN_VIEW_SOURCE, checkOffset, WHEEL_SOURCE, type Aim, type AimSpec } from './aimPoint.js';
import { DEEP_DOM_SOURCE } from './deepDom.js';
import { foundElsewhere } from './elsewhere.js';
import { FIELD_SOURCE, type FieldFacts } from './fieldKind.js';
import { pointInPage, reachPoint } from './framePoint.js';
import { evalInRefWorld } from './refWorld.js';
import type { TargetQuery } from './targetQuery.js';
import { TARGET_POOL_SOURCE } from './targetPool.js';
import { BOX_SOURCE } from './visibility.js';
export { askedQuery, hasTargetQuery, mergeTargetQuery, type TargetQuery } from './targetQuery.js';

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
  /** Names the element for `aimAgain`. */
  held: number;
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

/** The element last pointed at is kept in the world that found it: on arrival that one is meant, whatever it is called by then. A button can say "Unfollow" as soon as the pointer is on it. */
const HELD = 'globalThis[Symbol.for("waymark.aimed")]';
let aimedAt = 0;

/** One evaluation resolves the query and, when it names a single element, scrolls to it and picks the point in it. */
function buildProbeExpression(query: TargetQuery, spec: AimSpec, held: number): string {
  return `(() => {
    ${DEEP_DOM_SOURCE}${FIELD_SOURCE}${BOX_SOURCE}
    const Q = ${JSON.stringify(query)}, spec = ${JSON.stringify({ ...spec, seed: pageSeed() })};
    const pool = (${TARGET_POOL_SOURCE})(Q);
    const picked = pool[Q.nth ?? 0];
    if (picked && (Q.nth !== undefined || pool.length === 1)) {
      const part = spec.offset ? picked.el : picked.aim;
      picked.point = (${spec.wheel ? WHEEL_SOURCE : AIM_IN_VIEW_SOURCE})(part, spec);
      const r = boundsOf(part);
      picked.box = { x: r.x, y: r.y, width: r.width, height: r.height };
      picked.field = fieldFacts(picked.el);
      ${HELD} = { id: ${held}, el: new WeakRef(part) };
    }
    return pool.map(({ el: _el, aim: _aim, ...rest }) => rest);
  })()`;
}

/**
 * The one element a query means, where to point at it, and what it is. It is brought into the middle of the window, unless
 * `spec.at` still hits it: a point of its own document that was given out before. `aim.onTarget` is false when something
 * lies over it, in its document or over the frame it is in.
 */
export async function resolveIsolatedTarget(page: Page, query: TargetQuery, _timeoutMs = 5000, given: AimSpec = {}): Promise<IsolatedTargetMatch> {
  const spec: AimSpec = given.at || given.wheel ? given : { ...given, centre: true }, held = ++aimedAt;
  const { result: matches, frame } = await evalQuery<RawMatch[]>(page, query, buildProbeExpression(query, spec, held), found => found.length === 1 || found.length > 1 && query.nth !== undefined);
  if (!matches.length) {
    const { places, note } = await foundElsewhere(page, query, frame);
    throw new WaymarkError('TARGET_NOT_FOUND', `No visible element matched ${JSON.stringify(query)}${query.frame ? '' : note ? ' in the page itself' : ''}.${note ? ` ${note}` : ''}`, { query, ...(places.length ? { elsewhere: places } : {}) });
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
  return {
    ...await placed(page, frame, picked.box, picked.point, spec),
    tag: picked.tag,
    type: picked.type,
    role: picked.role,
    field: picked.field!,
    href: picked.href,
    label: picked.label,
    ...(query.frame ? { frame: query.frame } : {}),
    held
  };
}

/** A point of an element in the pixels of the page. */
async function placed(page: Page, frame: Frame, { x, y, width, height }: RawMatch['box'], point: Aim, spec: AimSpec): Promise<Pick<IsolatedTargetMatch, 'x' | 'y' | 'own' | 'aim' | 'box'>> {
  if (spec.offset) checkOffset(point, spec.offset);
  const own = { x: x + point.x, y: y + point.y };
  const laid = frame === page.mainFrame() ? { at: own, reached: true } : spec.wheel ? await pointInPage(page, frame, own) : await reachPoint(page, frame, async () => own);
  return {
    ...laid.at, own: { frame, ...own }, aim: laid.reached || spec.wheel ? point : { ...point, onTarget: false, cover: laid.cover },
    box: { x: laid.at.x - point.x, y: laid.at.y - point.y, width, height }
  };
}

/** A point of the element as it was given out, where the element is now. Nothing is scrolled or tested. */
export async function pointNow(page: Page, hit: IsolatedTargetMatch, own: { x: number; y: number }): Promise<{ x: number; y: number }> {
  const { frame, x, y } = hit.own, left = x - hit.aim.x, top = y - hit.aim.y;
  const expression = `(() => { const held = ${HELD}, el = held && held.id === ${hit.held} && held.el.deref(); if (!el || !el.isConnected) return null; ${DEEP_DOM_SOURCE}${BOX_SOURCE} const r = boundsOf(el); return { x: r.x, y: r.y }; })()`;
  type At = { x: number; y: number } | null;
  const now = await evalInIsolatedWorld<At>(page, frame, expression).then(async ({ result }) => result ?? await evalInRefWorld<At>(frame, expression)).catch(() => null);
  return now ? { x: own.x + now.x - left, y: own.y + now.y - top } : own;
}

/** Where the element that a query meant is now: at the point given out before as long as that hits it. undefined: it has left the page. */
export async function aimAgain(page: Page, hit: IsolatedTargetMatch, offset?: AimSpec['offset']): Promise<IsolatedTargetMatch | undefined> {
  const { frame, x, y } = hit.own, spec: AimSpec = { offset, at: { x, y }, came: true };
  const expression = `(() => {
    const held = ${HELD}, el = held && held.id === ${hit.held} && held.el.deref();
    if (!el || !el.isConnected) return null;
    ${DEEP_DOM_SOURCE}${BOX_SOURCE}
    const point = (${AIM_IN_VIEW_SOURCE})(el, ${JSON.stringify({ ...spec, seed: pageSeed() })}), r = boundsOf(el);
    return { point, box: { x: r.x, y: r.y, width: r.width, height: r.height } };
  })()`;
  type Now = { point: Aim; box: RawMatch['box'] } | null;
  const now = (await evalInIsolatedWorld<Now>(page, frame, expression)).result ?? await evalInRefWorld<Now>(frame, expression);
  return now ? { ...hit, ...await placed(page, frame, now.box, now.point, spec) } : undefined;
}
