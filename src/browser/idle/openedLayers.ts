import type { Frame, Page } from 'playwright-core';
import { DEEP_DOM_SOURCE } from '../perception/deepDom.js';
import { evalInRefWorld, REGISTRY_SOURCE } from '../perception/refWorld.js';
import { VISIBLE_SOURCE } from '../perception/visibility.js';

/** `guessed`: there was no look before the action to compare with, so whatever is above the page may have come with it. */
interface Opened { refs: Set<string>; guessed: boolean; unseen: boolean }
/** How a look relates to the one before: the same page, another one, or there was none. */
export type LookAfter = 'same-page' | 'other-page' | 'nothing';

/**
 * Menus, lists and panels that an action has opened above the page. Many of them close as soon as the pointer goes
 * somewhere else, the page scrolls or something beside them is clicked, and nothing in the page says which do. So idle
 * movement leaves a tab alone while one is on show, and while nobody has looked yet at what the last action did: the
 * agent finds the page it left.
 *
 * What an action has opened is known from the looks at the page: the refs that were not there at the look before.
 */
export class OpenedLayers {
  private readonly tabs = new Map<number, Opened>();

  /** An action that can open something is on its way. */
  acted(pageId: number): void { this.tab(pageId).unseen = true; }

  /** Whether an action has been taken since the last look, so that nobody knows what it opened. */
  unseen(pageId: number): boolean { return this.tabs.get(pageId)?.unseen ?? false; }

  /** The page has been looked at. Without a look before the action, everything may have come with it. */
  seen(pageId: number, refs: ReadonlyMap<string, unknown>, after: LookAfter, before?: ReadonlyMap<string, unknown>): void {
    const tab = this.tab(pageId), { unseen } = tab;
    tab.unseen = false;
    if (after === 'other-page' || !unseen && after === 'nothing') { tab.refs.clear(); tab.guessed = false; return; }
    if (unseen && after === 'nothing') tab.guessed = true;
    if (unseen) for (const ref of refs.keys()) if (after === 'nothing' || !before?.has(ref)) tab.refs.add(ref);
  }

  forget(pageId: number): void { this.tabs.delete(pageId); }

  /** Whether something an action has opened is above the page now, or may be. `known`: only what is known to have been opened. */
  async onShow(pageId: number, page: Page, frames?: ReadonlyMap<string, Frame>, known = false): Promise<boolean> {
    const tab = this.tabs.get(pageId);
    if (!tab || known && (tab.unseen || tab.guessed)) return false;
    if (tab.unseen) return true;
    const byDocument = new Map<Page | Frame, string[]>();
    for (const ref of tab.refs) {
      const where = frames?.get(ref) ?? page;
      byDocument.set(where, [...byDocument.get(where) ?? [], ref]);
    }
    // A document that does not answer is not known to be clear.
    const answers = await Promise.all([...byDocument].map(async ([where, refs]) => await evalInRefWorld<boolean>(where, layerOf(refs), ANSWER_MS).catch(() => true)));
    return answers.some(Boolean);
  }

  private tab(pageId: number): Opened {
    let tab = this.tabs.get(pageId);
    if (!tab) this.tabs.set(pageId, tab = { refs: new Set(), guessed: false, unseen: false });
    return tab;
  }
}

const ANSWER_MS = 1500;
/** A layer that takes more of the view than this is the page itself, or the backdrop of a dialog. */
const LAYER_SHARE = 0.6;

/** Whether one of these is in a layer that lies above the page and holds nothing that was there before. */
const layerOf = (refs: string[]) => `(() => {${REGISTRY_SOURCE}${DEEP_DOM_SOURCE}${VISIBLE_SOURCE}
  const opened = new Set(${JSON.stringify(refs)}), most = innerWidth * innerHeight * ${LAYER_SHARE};
  const all = Array.from(registry.at, ([ref, held]) => [ref, held.deref()]).filter(([, el]) => el && el.isConnected);
  const above = el => (/^(absolute|fixed)$/.test(getComputedStyle(el).position) || el.matches('dialog[open]') || el.matches(':popover-open')) && el.getBoundingClientRect().width * el.getBoundingClientRect().height < most;
  const known = new Map();
  const isNew = layer => {
    if (!known.has(layer)) known.set(layer, all.every(([ref, el]) => opened.has(ref) || !inside(layer, el) || !visible(el)));
    return known.get(layer);
  };
  return all.some(([ref, el]) => {
    if (!opened.has(ref) || !visible(el)) return false;
    for (let at = el; at && at !== document.body; at = composedParent(at)) if (at instanceof Element && above(at) && isNew(at)) return true;
    return false;
  });
})()`;
