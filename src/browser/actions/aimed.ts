import type { ElementHandle, Frame, Page } from 'playwright-core';
import type { PointerInput } from '../../core/options.js';
import { pageSeed } from '../../core/experiment.js';
import { AIM_IN_VIEW_SOURCE, checkCover, checkOffset, compiled, coveredError, type Aim, type AimSpec } from '../perception/aimPoint.js';
import { DEEP_DOM_SOURCE } from '../perception/deepDom.js';
import { reachPoint } from '../perception/framePoint.js';
import { BOX_SOURCE } from '../perception/visibility.js';
import type { ViewportPoint } from '../session/actTypes.js';

/**
 * Where to point, in the page's viewport. `own`: the same in the viewport of the element's document. `follow`: asked when
 * the pointer has come, it says where the target is by then; the page may have laid itself out anew on the way.
 */
export type AimedPoint = ViewportPoint & Pick<PointerInput, 'target' | 'follow'> & { own?: ViewportPoint };
export interface Aimable { box: { x: number; y: number; width: number; height: number }; aim: Aim }

/**
 * The point that one look at an element has found, in the pixels of the page, through every frame around it. Nothing is
 * sent to what is covered there. `look` looks again: with the element in the middle of the window, or at the point given out.
 */
export async function aimed(page: Page, frame: Frame | undefined, spec: AimSpec, { box, aim }: Aimable, look: (spec: AimSpec) => Promise<Aimable>, of: { page?: number; ref?: string } = {}): Promise<AimedPoint> {
  if (spec.offset) checkOffset(aim, spec.offset);
  checkCover(aim, of);
  let own = { x: box.x + aim.x, y: box.y + aim.y }, at = own;
  if (frame && frame !== page.mainFrame()) {
    let centre = false;
    // A long frame can have the element in its own view and yet far outside the window.
    const laid = await reachPoint(page, frame, async () => {
      if (!centre) { centre = true; return own; }
      const seen = await look({ ...spec, at: undefined, centre: true });
      return own = { x: seen.box.x + seen.aim.x, y: seen.box.y + seen.aim.y };
    });
    if (!laid.reached) throw coveredError(laid.cover, of);
    at = laid.at;
  }
  return { ...at, own, target: { width: box.width, height: box.height }, follow: async () => await aimed(page, frame, spec, await look({ ...spec, at: own, came: true }), look, of) };
}

const LOOK = compiled<[Element, AimSpec], Aimable>(`(el, spec) => {${DEEP_DOM_SOURCE}${BOX_SOURCE}
    const aim = (${AIM_IN_VIEW_SOURCE})(el, spec), { x, y, width, height } = boundsOf(el);
    return { box: { x, y, width, height }, aim };
  }`);

/** Where to point at the element of a handle. */
export async function pointOfHandle(page: Page, handle: ElementHandle<Element>): Promise<AimedPoint> {
  const spec: AimSpec = { seed: pageSeed() }, look = (how: AimSpec) => handle.evaluate(LOOK, how);
  return await aimed(page, await handle.ownerFrame() ?? undefined, spec, await look(spec), look);
}
