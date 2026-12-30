import type { Frame, Page } from 'playwright-core';
import { redactUrl } from '../../audit/AuditLog.js';
import { bounded, message } from '../runtimeHelpers.js';
import { compiled } from './aimPoint.js';
import type { Clip } from './captureScript.js';
import { DEEP_DOM_SOURCE, DEEP_TEXT_SOURCE } from './deepDom.js';
import { VISIBLE_SOURCE } from './visibility.js';

/** Below this size a frame is a tracker or a risk probe, not something to read or operate. */
const MIN_SIDE = 40;
const MAX_FRAMES = 10;
/** Frames are asked all at once, so one that never answers costs this much and not more. */
const ANSWER_MS = 1000;

/**
 * `frame`: its number, counted over all child frames, which is also what `act {frame}` takes. `clip`: the part of it on
 * screen. `dialog`: it is in a dialog, its own or that of a frame around it.
 */
export interface ChildFrame { frame: number; at: Frame; shown: boolean; clip?: Clip; dialog?: boolean }
/** `silent`: the numbers of those that could not be asked. What they hold is not known. */
export interface ChildFrames { list: ChildFrame[]; silent: number[]; left: number }
export interface FrameText { frame: number; url: string; name: string; text: string; silent?: true }

/** What a look at a page says of the frames that are not in it. '' when all of them are. */
export function framesNote(silent: readonly number[], left = 0): string {
  const quiet = [...new Set(silent)].sort((a, b) => a - b), one = quiet.length === 1;
  return [quiet.length ? `Frame ${quiet.join(', ')} did not answer (still loading?), so what ${one ? 'it holds' : 'they hold'} is not known; try again in a moment.` : '', left ? `${left} more visible frame${left > 1 ? 's are' : ' is'} not included.` : ''].filter(Boolean).join(' ');
}

export const PAGE_TEXT_SCRIPT = `(() => {${DEEP_DOM_SOURCE}${DEEP_TEXT_SOURCE}
    return document.body ? deepText(document.body) : '';
  })()`;

/** Where a frame's viewport is in that of the document around it, and whether a person can see it there. */
interface Placed { shown: boolean; dialog: boolean; x: number; y: number; width: number; height: number; view: { width: number; height: number } }
const framePlace = compiled<[Element], Placed>(`el => {${DEEP_DOM_SOURCE}${VISIBLE_SOURCE}
    const r = el.getBoundingClientRect(), root = document.scrollingElement || document.documentElement;
    const shown = r.width >= ${MIN_SIDE} && r.height >= ${MIN_SIDE} && r.right + root.scrollLeft > 0 && r.bottom + root.scrollTop > 0 && visible(el);
    const dialog = Boolean(closestDeep(el, 'dialog[open],[role="dialog" i],[role="alertdialog" i],[aria-modal="true" i]'));
    return { shown, dialog, x: r.left + el.clientLeft, y: r.top + el.clientTop, width: el.clientWidth, height: el.clientHeight, view: { width: innerWidth, height: innerHeight } };
  }`);

async function placeOf(frame: Frame): Promise<Placed> {
  const element = await frame.frameElement();
  try { return await element.evaluate(framePlace); } finally { await element.dispose().catch(() => undefined); }
}

/** The part of the frame that is on screen, in the frame's own pixels: what every document around it leaves of it. */
function clipOf(frame: Frame, places: ReadonlyMap<Frame, Placed | undefined>): Clip | undefined {
  const place = places.get(frame), parent = frame.parentFrame();
  if (!place || !parent) return undefined;
  const around = places.has(parent) ? clipOf(parent, places) : { left: 0, top: 0, right: place.view.width, bottom: place.view.height };
  return around && { left: Math.max(0, around.left - place.x), top: Math.max(0, around.top - place.y), right: Math.min(place.width, around.right - place.x), bottom: Math.min(place.height, around.bottom - place.y) };
}

/**
 * Whether a frame is there. On its way to a document it holds the answer back until that has come. A frame of another site
 * gets another process then, and the question ends with the old one, so the new document is asked. One that came while it
 * was asked is looked at when it has been read to its end, as far as there is time.
 */
async function answers(at: Frame): Promise<void> {
  const until = Date.now() + ANSWER_MS, before = at.url();
  const ask = (): Promise<unknown> => at.evaluate('true').catch(error => { if (Date.now() < until && /context was destroyed/i.test(message(error))) return ask(); throw error; });
  await bounded(ask(), ANSWER_MS);
  if (at.url() !== before) await bounded(at.waitForLoadState('domcontentloaded'), until - Date.now()).catch(() => undefined);
}

/**
 * Every child frame and whether it is on show. That is asked in the document around it, so a frame that hangs answers here
 * as well. `unsure`: those whose surroundings said nothing within the time.
 */
export async function placedFrames(page: Page, withinMs = ANSWER_MS): Promise<{ known: ChildFrame[]; unsure: number[] }> {
  const every = page.frames().filter(frame => frame !== page.mainFrame() && !frame.isDetached());
  const places = new Map(await Promise.all(every.map(async frame => [frame, await bounded(placeOf(frame), withinMs).catch(() => undefined)] as const)));
  const outwards = (frame: Frame | null): Array<Placed | undefined> => !frame || frame === page.mainFrame() ? [] : [places.get(frame), ...outwards(frame.parentFrame())];
  const known = every.map((at, index): ChildFrame & { unsure: boolean } => {
    const around = outwards(at), hidden = around.some(place => place && !place.shown);
    return { frame: index + 1, at, shown: around.every(place => place?.shown), unsure: !hidden && around.includes(undefined) && !at.isDetached(), clip: clipOf(at, places), dialog: around.some(place => place?.dialog) };
  });
  return { known: known.map(({ unsure: _unsure, ...item }) => item), unsure: known.filter(item => item.unsure).map(item => item.frame) };
}

/**
 * The child frames that belong to what a person sees: laid out with area, on show in their own document and in every
 * document around it. `all` also returns the others, for a page that shows nothing itself or is a challenge.
 */
export async function childFrames(page: Page, all: boolean): Promise<ChildFrames> {
  const { known, unsure } = await placedFrames(page);
  const wanted = [...known.filter(item => item.shown), ...all ? known.filter(item => !item.shown) : []];
  const answered = await Promise.all(wanted.slice(0, MAX_FRAMES).map(async item => await answers(item.at).then(() => item, () => undefined)));
  const list = answered.filter(item => item !== undefined).sort((a, b) => a.frame - b.frame);
  const silent = wanted.slice(0, MAX_FRAMES).filter(item => item.shown && !list.includes(item) && !item.at.isDetached()).map(item => item.frame);
  return { list, silent: [...unsure, ...silent], left: wanted.slice(MAX_FRAMES).filter(item => item.shown).length };
}

export async function frameTexts(frames: ChildFrame[], script = PAGE_TEXT_SCRIPT): Promise<FrameText[]> {
  return await Promise.all(frames.map(async ({ frame, at }) => ({
    frame, url: redactUrl(at.url()), name: at.name(),
    ...await bounded(at.evaluate(script) as Promise<string>, 2000).then(text => ({ text }), () => ({ text: '', silent: true as const }))
  })));
}

/** The page's own text, then that of each frame after a line that names it. */
export function joinTexts(own: string, frames: FrameText[]): string {
  const filled = frames.filter(frame => frame.text.trim());
  return filled.length ? [...own.trim() ? [own] : [], ...filled.map(frame => `[frame ${frame.frame}: ${frame.url}]\n${frame.text}`)].join('\n\n') : own;
}
