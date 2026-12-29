import type { Frame, Page } from 'playwright-core';
import { compiled, COVER_SOURCE, type Point } from './aimPoint.js';
import { HIT_SOURCE } from './hitTest.js';

/** Where the document of a frame begins in the one around it, how it is scaled there, and what is hit at a point of it. */
interface Laid { at: Point; reached: boolean; cover?: string }
const THROUGH = compiled<[Element, Point], Laid>(`(el, at) => {${HIT_SOURCE}
    const r = el.getBoundingClientRect(), style = getComputedStyle(el), px = value => parseFloat(value) || 0;
    const wide = el.offsetWidth ? r.width / el.offsetWidth : 1, high = el.offsetHeight ? r.height / el.offsetHeight : 1;
    const x = r.left + (el.clientLeft + px(style.paddingLeft) + at.x) * wide, y = r.top + (el.clientTop + px(style.paddingTop) + at.y) * high;
    const hit = hitAt(x, y), reached = hit === el, coverOf = ${COVER_SOURCE};
    return { at: { x, y }, reached, ...(reached ? {} : { cover: coverOf(hit) }) };
  }`);

/**
 * A point of a frame's own viewport in the pixels of the page, through every document around it. Each of them can lay
 * something over the frame, which the frame itself knows nothing of: then `reached` is false.
 */
export async function pointInPage(page: Page, frame: Frame, own: Point): Promise<Laid> {
  let at = own, reached = true, cover: string | undefined;
  for (let inner = frame; inner !== page.mainFrame();) {
    const outer = inner.parentFrame(), element = await inner.frameElement();
    try {
      const laid = await element.evaluate(THROUGH as unknown as (el: Node, at: Point) => Laid, at);
      at = laid.at;
      if (!laid.reached) { reached = false; cover = laid.cover; }
    } finally { await element.dispose().catch(() => undefined); }
    if (!outer) break;
    inner = outer;
  }
  return { at, reached, ...(cover === undefined ? {} : { cover }) };
}

/** How long a frame may take to come into the window. One with a process of its own is scrolled there a moment after the element in it asked for that. */
const SCROLLED_MS = 500;
const AGAIN_MS = 40;

/** The same, until the point is reached. `own` is asked anew each time: from the second time on the element is to be brought into the window. */
export async function reachPoint(page: Page, frame: Frame, own: () => Promise<Point>): Promise<Laid> {
  let laid = await pointInPage(page, frame, await own());
  for (const end = Date.now() + SCROLLED_MS; !laid.reached && Date.now() < end;) {
    laid = await pointInPage(page, frame, await own());
    if (!laid.reached) await new Promise(resolve => setTimeout(resolve, AGAIN_MS));
  }
  return laid;
}
