import type { ElementHandle, Page } from 'playwright-core';
import { WaymarkError } from '../../errors.js';
import { DEEP_DOM_SOURCE } from '../perception/deepDom.js';
import { FIELD_SOURCE } from '../perception/fieldKind.js';
import { evalQuery, type TargetQuery } from '../perception/isolatedTarget.js';
import { TARGET_POOL_SOURCE } from '../perception/targetPool.js';

/** The control that opens a choice: the element itself, the control it is a piece of, or the field a label names. */
const CHOICE_CONTROL_SOURCE = `(el => {
    const label = closestDeep(el, 'label');
    return closestDeep(el, 'select,[role="combobox"],[aria-haspopup]') || (label && label.control) || el;
  })`;

/**
 * The place of an element in its document: child indexes from <html> down, with 'shadow' for the step into a host's
 * open shadow root. Read here in the isolated world and walked by `ELEMENT_AT` in the frame's own.
 */
const PLACE_SOURCE = `(el => {
    const place = [];
    for (let n = el; n !== document.documentElement;) {
      const parent = n && n.parentNode;
      if (!parent || !parent.children) return null;
      place.unshift(Array.prototype.indexOf.call(parent.children, n));
      if (parent instanceof ShadowRoot) place.unshift('shadow');
      n = parent instanceof ShadowRoot ? parent.host : parent;
    }
    return place;
  })`;
type Place = Array<number | 'shadow'>;
const ELEMENT_AT = (place: Place): Element | null => {
  let at: Element | ShadowRoot | null | undefined = document.documentElement;
  for (const step of place) at = step === 'shadow' ? (at as Element | null)?.shadowRoot : at?.children[step];
  return at instanceof Element ? at : null;
};

/**
 * The choice control a query names, so that direct targeting runs the same code as a `ref`. The query is
 * resolved in the isolated world and handed over by position: nothing is written into the page.
 */
export const choiceControlOf = (page: Page, query: TargetQuery) => sureOf(page, query, CHOICE_CONTROL_SOURCE);

/** The field a query names, itself or by its label (fieldKind.ts). */
export const fieldOfQuery = (page: Page, query: TargetQuery) => sureOf(page, query, `(el => {${FIELD_SOURCE} return fieldOf(el); })`);

async function sureOf(page: Page, query: TargetQuery, pick: string): Promise<ElementHandle<Element>> {
  const control = await elementOfQuery(page, query, pick);
  if (control) return control;
  throw new WaymarkError('TARGET_DRIFT', 'The target changed while it was being resolved; take a snapshot and try again.', { query, reason: 'target_gone' });
}

/** The element that `pick` (source text of a function) finds from the one a query names, as a handle; undefined when it is gone. */
export async function elementOfQuery(page: Page, query: TargetQuery, pick: string, arg?: unknown): Promise<ElementHandle<Element> | undefined> {
  const { result: place, frame } = await evalQuery<Place | null>(page, query, `(() => {
    ${DEEP_DOM_SOURCE}
    const pool = (${TARGET_POOL_SOURCE})(${JSON.stringify(query)});
    const hit = ${query.nth === undefined ? 'pool.length === 1 ? pool[0] : undefined' : `pool[${query.nth}]`};
    const picked = hit && (${pick})(hit.aim, ${JSON.stringify(arg ?? null)});
    return picked ? (${PLACE_SOURCE})(picked) : null;
  })()`, Boolean);
  const found = place ? await frame.evaluateHandle(ELEMENT_AT, place).catch(() => undefined) : undefined, control = found?.asElement();
  if (!control) await found?.dispose().catch(() => undefined);
  return control ?? undefined;
}
