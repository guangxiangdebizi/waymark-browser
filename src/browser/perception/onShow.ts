import type { Frame, Page } from 'playwright-core';
import { abortableSleep } from '../../core/abortRegistry.js';
import { callSignal } from '../../core/callSignal.js';
import { usage } from '../../errors.js';
import { bounded } from '../runtimeHelpers.js';
import { DEEP_DOM_SOURCE, DEEP_TEXT_SOURCE } from './deepDom.js';
import { evalInIsolatedWorld } from './isolatedTarget.js';
import { placedFrames } from './shownFrames.js';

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

/** `silent`: the frames on show that did not answer. What they hold is not known, so nothing can be called gone (#478). */
interface OfFrames<T> { answers: T[]; silent: number[] }

/** What each frame on show answers. Each has the whole time to itself, whatever the others do. */
async function ofFrames<T>(page: Page, ask: (frame: Frame) => Promise<T>, withinMs: number): Promise<OfFrames<T>> {
  if (page.frames().length < 2) return { answers: [], silent: [] };
  const until = Date.now() + Math.min(FRAMES_MS, withinMs / 2), { known, unsure } = await placedFrames(page, until - Date.now());
  const answers: T[] = [], silent = [...unsure];
  await Promise.all(known.filter(({ shown }) => shown).map(async ({ frame, at }) => {
    try { answers.push(await bounded(ask(at), Math.max(0, until - Date.now()))); } catch { if (!at.isDetached()) silent.push(frame); }
  }));
  return { answers, silent };
}

/**
 * What `read` and `snapshot` go by: the document with its open shadow roots, and the frames on show. The frames are left
 * out where the document alone settles the question.
 */
export async function looksAt(page: Page, selector: string | undefined, settled: (main: DocumentLook[]) => boolean, withinMs: number): Promise<{ looks: DocumentLook[]; silent: number[] }> {
  const look = async (where?: Frame) => (await evalInIsolatedWorld<DocumentLook>(page, where, lookScript(selector))).result;
  const main = [await look()];
  if (settled(main)) return { looks: main, silent: [] };
  const { answers, silent } = await ofFrames(page, look, withinMs);
  return { looks: [...main, ...answers], silent };
}

/** Playwright's selectors, which a wait has always taken. */
async function selectorShows(page: Page, selector: string, withinMs: number): Promise<Seen> {
  const at = async (where: Page | Frame) => await where.locator(selector).filter({ visible: true }).count() > 0;
  if (await at(page)) return { there: true, silent: [] };
  const { answers, silent } = await ofFrames(page, at, withinMs);
  return { there: answers.some(Boolean), silent };
}
async function textShows(page: Page, text: string, withinMs: number): Promise<Seen> {
  const { looks, silent } = await looksAt(page, undefined, main => holds(main, text), withinMs);
  return { there: holds(looks, text), silent };
}
interface Seen { there: boolean; silent: number[] }

/**
 * Until something is on show, or a text is gone from everywhere. A page often holds a thing twice, for small screens or as
 * a template, so the first match in the document says nothing: one on show is enough, and one left is too many. A page
 * that cannot be looked at just now says neither, and neither does a frame. `silent`: the frames the last look got no
 * answer from.
 */
export async function untilOnShow(page: Page, kind: 'text' | 'noText' | 'selector', value: string, timeoutMs: number): Promise<{ matched: boolean; silent: number[] }> {
  const end = Date.now() + timeoutMs, look = kind === 'selector' ? selectorShows : textShows;
  let silent: number[] = [];
  for (;;) {
    const began = Date.now(), within = Math.max(LAST_LOOK_MS, end - began), seen = await bounded(look(page, value, within), within).catch(error => {
      if (kind === 'selector' && /not a valid selector|while parsing|Unknown engine/i.test(String(error))) throw usage(`${JSON.stringify(value)} is not a CSS selector.`, { selector: '#list' });
      return undefined;
    });
    if (seen) ({ silent } = seen);
    if (seen && (kind === 'noText' ? !seen.there && !silent.length : seen.there)) return { matched: true, silent: [] };
    const now = Date.now();
    if (now >= end) return { matched: false, silent };
    // A look at a long page takes its time; the page needs some of it as well.
    await abortableSleep(Math.min(end - now, Math.max(LOOK_MS, 3 * (now - began))), callSignal());
  }
}
