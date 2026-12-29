import type { Frame, Page } from 'playwright-core';
import { abortableSleep } from '../../core/abortRegistry.js';
import { callSignal } from '../../core/callSignal.js';
import { usage } from '../../errors.js';
import { bounded } from '../runtimeHelpers.js';
import { DEEP_DOM_SOURCE, DEEP_TEXT_SOURCE } from './deepDom.js';
import { evalInIsolatedWorld } from './isolatedTarget.js';
import { childFrames } from './shownFrames.js';

/** What one look may take although the time is up: a check without any time is still made once. */
export const LAST_LOOK_MS = 500;
const LOOK_MS = 100;
/** Frames get this much of a look at most, and never more than half of it: one that hangs must not cost the answer of the document. */
const FRAMES_MS = 1000;

/** One document as a person sees it. `found`: something the selector matches is on show. */
export interface DocumentLook { url: string; title: string; text: string; found: boolean; wrongSelector: boolean }

/** A selector is matched within the document and within each open shadow root (#164). Buttons made of an input show their value. */
const lookScript = (selector: string | undefined) => `(() => {
    ${DEEP_DOM_SOURCE}
    ${DEEP_TEXT_SOURCE}
    const shows = el => { const st = getComputedStyle(el), r = el.getBoundingClientRect(); return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 0 && r.height > 0; };
    const selector = ${JSON.stringify(selector ?? null)}, buttons = deepAll(document, el => el.localName === 'input' && /^(button|submit|reset)$/.test(el.type) && shows(el)).map(el => el.value);
    let found = false, wrongSelector = false;
    try { found = selector !== null && openRoots(document).some(root => Array.from(root.querySelectorAll(selector)).some(shows)); } catch { wrongSelector = true; }
    return { url: location.href, title: document.title, text: [document.body ? deepText(document.body) : '', ...buttons].join('\\n'), found, wrongSelector };
  })()`;

/** On one line and without what takes no room, as a snapshot names things: a page may break a line, or keep two words together, where the caller wrote a space. */
const plain = (text: string) => text.replace(/[\u200b\u00ad\ufeff]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
export const holds = (looks: readonly DocumentLook[], text: string): boolean => { const wanted = plain(text); return looks.some(look => plain(look.text).includes(wanted)); };

/** What each frame on show answers. */
async function ofFrames<T>(page: Page, ask: (frame: Frame) => Promise<T>, withinMs: number): Promise<T[]> {
  if (page.frames().length < 2) return [];
  const until = Date.now() + Math.min(FRAMES_MS, withinMs / 2), answers: T[] = [];
  const asking = childFrames(page, false).then(({ list }) => Promise.all(list.map(({ at }) => ask(at).then(answer => { answers.push(answer); }, () => undefined))));
  await bounded(asking, until - Date.now()).catch(() => undefined);
  return answers;
}

/**
 * What `read` and `snapshot` go by: the document with its open shadow roots, and the frames on show. The frames are left
 * out where the document alone settles the question.
 */
export async function looksAt(page: Page, selector: string | undefined, settled: (main: DocumentLook[]) => boolean, withinMs: number): Promise<DocumentLook[]> {
  const look = async (where?: Frame) => (await evalInIsolatedWorld<DocumentLook>(page, where, lookScript(selector))).result;
  const main = [await look()];
  return settled(main) ? main : [...main, ...await ofFrames(page, look, withinMs)];
}

/** Playwright's selectors, which a wait has always taken. */
async function selectorShows(page: Page, selector: string, withinMs: number): Promise<boolean> {
  const at = async (where: Page | Frame) => await where.locator(selector).filter({ visible: true }).count() > 0;
  return await at(page) || (await ofFrames(page, at, withinMs)).some(Boolean);
}

/**
 * Until something is on show, or a text is gone from everywhere. A page often holds a thing twice, for small screens or as
 * a template, so the first match in the document says nothing: one on show is enough, and one left is too many. A page
 * that cannot be looked at just now says neither.
 */
export async function untilOnShow(page: Page, kind: 'text' | 'noText' | 'selector', value: string, timeoutMs: number): Promise<boolean> {
  const end = Date.now() + timeoutMs, wanted = kind !== 'noText';
  const there = kind === 'selector' ? (ms: number) => selectorShows(page, value, ms) : async (ms: number) => holds(await looksAt(page, undefined, main => holds(main, value), ms), value);
  for (;;) {
    const began = Date.now(), within = Math.max(LAST_LOOK_MS, end - began), seen = await bounded(there(within), within).catch(error => {
      if (kind === 'selector' && /not a valid selector|while parsing|Unknown engine/i.test(String(error))) throw usage(`${JSON.stringify(value)} is not a CSS selector.`, { selector: '#list' });
      return undefined;
    });
    if (seen === wanted) return true;
    const now = Date.now();
    if (now >= end) return false;
    // A look at a long page takes its time; the page needs some of it as well.
    await abortableSleep(Math.min(end - now, Math.max(LOOK_MS, 3 * (now - began))), callSignal());
  }
}
