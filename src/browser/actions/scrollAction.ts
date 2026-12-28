import { pageInput } from '../input/device.js';
import type { ScrollModel } from '../../capabilities/providers/scrollPlan.js';
import { deliverScroll } from '../input/scroll.js';
import type { ElementHandle, Frame, JSHandle, Locator, Page } from 'playwright-core';
import { limitMs } from '../../core/deadline.js';
import { pageSeed } from '../../core/experiment.js';
import { WaymarkError } from '../../errors.js';
import { compiled, evaluateOn, SCROLLER_SOURCE, WHEEL_SOURCE, type Aim, type Point } from '../perception/aimPoint.js';
import { DEEP_DOM_SOURCE } from '../perception/deepDom.js';
import { resolveIsolatedTarget, type TargetQuery } from '../perception/isolatedTarget.js';
import { elementOfQuery } from './queryLocator.js';
import { HIT_SOURCE } from '../perception/targetPool.js';
import { noteSending, noteSent } from '../session/dispatchLog.js';

/** Longest wait for a smooth scroll to come to rest. */
const REST_MS = 1200;
/** Longest wait for a scroll to begin; after it the wheel moved nothing. */
const START_MS = 200;
/** Between two looks at a scroller that moves. */
const LOOK_MS = 50;
/** Stop waiting for later turns once the page has kept or redirected one for this long. */
const STILL_MS = 600;
const MAX_FRAME_DEPTH = 8;

export interface ScrollTarget {
  model?: ScrollModel;
  locator?: Locator;
  query?: TargetQuery;
  /** Where the pointer is, in viewport pixels: without a target the wheel goes to what is there. */
  pointer?: Point;
}

/** `scrolled`: how far the wheel moved what it reached. `position`: where that stands now. Neither when it cannot be read. */
export interface ScrollResult { scrolled?: { dx: number; dy: number }; position?: Point }

/** The element at a point and everything around it, across shadow roots: whatever takes a wheel there is one of them. */
const AROUND_POINT = compiled<[Point], Element[]>(`at => {${DEEP_DOM_SOURCE}${HIT_SOURCE}
    const around = [], root = document.scrollingElement || document.documentElement;
    for (let n = hitAt(at.x, at.y); n; n = composedParent(n)) if (n !== root) around.push(n);
    return [...around, root];
  }`);
const OFFSETS = (around: Element[]) => around.reduce((sum, n) => ({ x: sum.x + n.scrollLeft, y: sum.y + n.scrollTop }), { x: 0, y: 0 });
/** The content box of the frame at the point, or null when there is no frame. */
const FRAME_BOX = (around: Element[]) => {
  const el = around[0];
  if (!['IFRAME', 'FRAME'].includes(el.tagName)) return null;
  const r = el.getBoundingClientRect();
  return { x: r.left + el.clientLeft, y: r.top + el.clientTop };
};

async function childFrameAt(around: JSHandle<Element[]>): Promise<Frame | null> {
  const first = await around.evaluateHandle(list => list[0]);
  try { return await first.asElement()?.contentFrame() ?? null; } finally { await first.dispose().catch(() => undefined); }
}

/** What could take a wheel at `pointer`, one list for each document from the page down to the innermost frame there. */
async function scrollersAt(page: Page, pointer: Point): Promise<Array<JSHandle<Element[]>>> {
  const found: Array<JSHandle<Element[]>> = [];
  let frame: Frame | null = page.mainFrame(), at = pointer;
  while (frame && found.length < MAX_FRAME_DEPTH) {
    const around: JSHandle<Element[]> = await frame.evaluateHandle(AROUND_POINT, at);
    found.push(around);
    const box = await around.evaluate(FRAME_BOX);
    if (!box) break;
    at = { x: at.x - box.x, y: at.y - box.y };
    frame = await childFrameAt(around);
  }
  return found;
}

interface ScrollGuard {
  waitAt(due: Point): Promise<boolean>;
  stillOver(): Promise<boolean>;
}

/** Sends the wheel and follows `offsets` until they rest. */
async function wheelAndMeasure(page: Page, delta: Point, model: ScrollModel | undefined, point: Point, offsets: () => Promise<Point | undefined>, guard?: ScrollGuard): Promise<ScrollResult> {
  const before = await offsets();
  let kept = false, continued = false, turns = 0;
  const catchUp = async (sent: Point) => {
    if (guard && before && !kept) kept = !await guard.waitAt({ x: before.x + sent.x, y: before.y + sent.y });
  };
  await noteSending();
  await deliverScroll(page, delta.x, delta.y, 'action', model, undefined, guard ? undefined : () => { turns++; }, point, guard && (async sent => {
    await catchUp(sent);
    continued = await guard.stillOver();
    return continued;
  }));
  noteSent();
  // After a burst, the old picture can also look like a settled scroll just one turn short.
  if (continued) await catchUp(delta);
  const start = Date.now(), rest = limitMs(REST_MS), same = (a?: Point, b?: Point) => a?.x === b?.x && a?.y === b?.y;
  // Without a target there is no per-turn guard. A partial burst can look still while the last turn is in flight.
  // Give it the same short window as a wheel that has not started. The page may have kept a turn or reached an edge.
  const short = (moved: number, wanted: number) => moved * wanted >= 0 && Math.abs(moved) + 1 < Math.abs(wanted);
  const pending = (at: Point) => same(before, at) || turns > 1 && before && (short(at.x - before.x, delta.x) || short(at.y - before.y, delta.y));
  let last: Point | undefined, now = await offsets();
  while (now && Date.now() - start < rest && (!same(last, now) || pending(now) && Date.now() - start < START_MS)) {
    await page.waitForTimeout(LOOK_MS);
    last = now;
    now = await offsets();
  }
  return before && now ? { scrolled: { dx: Math.round(now.x - before.x), dy: Math.round(now.y - before.y) }, position: now } : {};
}

async function scrollAtPointer(page: Page, delta: Point, pointer: Point, model?: ScrollModel): Promise<ScrollResult> {
  const scrollers = await scrollersAt(page, pointer).catch(() => []);
  const offsets = async (): Promise<Point | undefined> => scrollers.length
    ? await Promise.all(scrollers.map(around => around.evaluate(OFFSETS))).then(all => all.reduce((sum, one) => ({ x: sum.x + one.x, y: sum.y + one.y })), () => undefined) : undefined;
  try { return await wheelAndMeasure(page, delta, model, pointer, offsets); }
  finally { for (const around of scrollers) void around.dispose().catch(() => undefined); }
}

/**
 * Sends the wheel. Without a target it goes to whatever is under the pointer. With one the pointer first goes to a
 * point where the target, a scroller inside it or the container around it takes the wheel. The reply says how far that
 * moved, which is less than asked at an end; the loop guard counts any movement as progress (#163).
 */
export async function scrollPage(page: Page, delta: Point, target: ScrollTarget, timeoutMs: number, pointerMove: (point: Point) => Promise<void>): Promise<ScrollResult> {
  const { locator, query } = target;
  const touch = pageInput(page) === 'touch';
  if (!locator && !query) {
    const at = touch ? await page.evaluate(() => ({ x:innerWidth/2, y:innerHeight/2 })) : target.pointer ?? { x:0, y:0 };
    return scrollAtPointer(page, delta, at, target.model);
  }
  let point: Point, aim: Aim;
  if (locator) {
    aim = await evaluateOn<Aim>(locator, WHEEL_SOURCE, { wheel: delta }, timeoutMs);
    const box = await locator.boundingBox({ timeout: timeoutMs });
    if (!box) throw new WaymarkError('TARGET_NOT_FOUND', 'The scroll target is not visible; take a snapshot to see what is on screen.');
    point = { x: box.x + aim.x, y: box.y + aim.y };
  } else ({ aim, ...point } = await resolveIsolatedTarget(page, query!, timeoutMs, { wheel: delta }));
  if (aim.atEnd) return { scrolled: { dx: 0, dy: 0 } };
  if (!aim.onTarget) throw new WaymarkError('TARGET_NOT_FOUND', 'What scrolls the target is covered, by another element or by a scroller inside it; close or target that element instead.');
  // The scroller is held, not the target: scrolling takes the target out of view, and a virtual list gives its row to another item.
  const scroller = await scrollerOf(page, target, aim, timeoutMs);
  if (!scroller) throw new WaymarkError('TARGET_DRIFT', 'The scroller disappeared. No wheel input was sent. Take a fresh snapshot and try again.');
  try {
    if (!touch) await pointerMove({ x: point.x, y: point.y });
    return await wheelAndMeasure(page, delta, target.model, point,
      async () => await scroller.evaluate(n => ({ x: n.scrollLeft, y: n.scrollTop })).catch(() => undefined),
      {
        waitAt: due => waitAt(page, scroller, delta, due),
        stillOver: () => stillOver(scroller, delta, point, pointerMove).catch(() => false)
      });
  } finally { await scroller.dispose().catch(() => undefined); }
}

async function scrollerOf(page: Page, { locator, query }: ScrollTarget, aim: Aim, timeoutMs: number): Promise<ElementHandle<Element> | undefined> {
  if (!locator) return await elementOfQuery(page, query!, SCROLLER_SOURCE, aim.via).catch(() => undefined);
  const found = await locator.evaluateHandle(compiled<[Element, unknown], Element | null>(SCROLLER_SOURCE), aim.via, { timeout: timeoutMs }).catch(() => undefined);
  const element = found?.asElement();
  if (!element) await found?.dispose().catch(() => undefined);
  return element ?? undefined;
}

/**
 * A wheel turn shows up with the next picture. Until it does, hit testing can miss a nested scroller
 * that is moving under the pointer. Allow one pixel for scaling on each axis.
 */
async function waitAt(page: Page, scroller: ElementHandle<Element>, delta: Point, due: Point): Promise<boolean> {
  const until = Date.now() + limitMs(STILL_MS);
  while (!await scroller.evaluate((el, { delta, due }) => {
    const x = Math.max(0, Math.min(due.x, el.scrollWidth - el.clientWidth));
    const y = Math.max(0, Math.min(due.y, el.scrollHeight - el.clientHeight));
    return (!delta.x || Math.abs(x - el.scrollLeft) <= 1) && (!delta.y || Math.abs(y - el.scrollTop) <= 1);
  }, { delta, due }).catch(() => true)) {
    const left = until - Date.now();
    if (left <= 0) return false;
    await page.waitForTimeout(Math.min(LOOK_MS, left));
  }
  return true;
}

/**
 * Between two turns of the wheel the page may have moved the scroller, covered it or brought another one under the pointer.
 * The pointer follows it; a burst never goes on into another scroller, or past the end into what is around it.
 */
async function stillOver(scroller: ElementHandle<Element>, delta: Point, current: Point, pointerMove: (point: Point) => Promise<void>): Promise<boolean> {
  const next = await scroller.evaluate(compiled<[Element, unknown], Aim>(WHEEL_SOURCE), { wheel: delta, seed: pageSeed() }), box = await scroller.boundingBox();
  if (!box || next.atEnd || !next.onTarget || next.via?.up !== 0 || next.via.down.length) return false;
  const x = box.x + next.x, y = box.y + next.y;
  if (Math.floor(current.x) !== Math.floor(x) || Math.floor(current.y) !== Math.floor(y)) await pointerMove(Object.assign(current, { x, y }));
  return true;
}
