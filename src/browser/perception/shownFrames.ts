import type { Frame, Page } from 'playwright-core';
import { redactUrl } from '../../audit/AuditLog.js';
import { bounded } from '../runtimeHelpers.js';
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
export interface ChildFrames { list: ChildFrame[]; note?: string }
export interface FrameText { frame: number; url: string; name: string; text: string }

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
 * The child frames that belong to what a person sees: laid out with area, on show in their own document and in every
 * document around it. `all` also returns the others, for a page that shows nothing itself or is a challenge.
 */
export async function childFrames(page: Page, all: boolean): Promise<ChildFrames> {
  const every = page.frames().filter(frame => frame !== page.mainFrame() && !frame.isDetached());
  const places = new Map(await Promise.all(every.map(async frame => [frame, await bounded(placeOf(frame), ANSWER_MS).catch(() => undefined)] as const)));
  const outwards = (frame: Frame | null): Placed[] => !frame || frame === page.mainFrame() ? [] : [places.get(frame) ?? { shown: false } as Placed, ...outwards(frame.parentFrame())];
  const known: ChildFrame[] = every.map((at, index) => ({ frame: index + 1, at, shown: outwards(at).every(place => place.shown), clip: clipOf(at, places), dialog: outwards(at).some(place => place.dialog) }));
  const wanted = [...known.filter(item => item.shown), ...all ? known.filter(item => !item.shown) : []];
  const answers = await Promise.all(wanted.slice(0, MAX_FRAMES).map(async item => await bounded(item.at.evaluate('true'), ANSWER_MS).then(() => item, () => undefined)));
  const list = answers.filter(item => item !== undefined).sort((a, b) => a.frame - b.frame);
  const silent = wanted.slice(0, MAX_FRAMES).filter(item => item.shown && !list.includes(item)).map(item => item.frame), left = wanted.slice(MAX_FRAMES).filter(item => item.shown).length;
  const note = [silent.length ? `Frame ${silent.join(', ')} did not answer (still loading?); try again in a moment.` : '', left ? `${left} more visible frame${left > 1 ? 's are' : ' is'} not included.` : ''].filter(Boolean).join(' ');
  return { list, ...(note ? { note } : {}) };
}

export async function frameTexts(frames: ChildFrame[], script = PAGE_TEXT_SCRIPT): Promise<FrameText[]> {
  return await Promise.all(frames.map(async ({ frame, at }) => ({
    frame, url: redactUrl(at.url()), name: at.name(),
    text: await bounded(at.evaluate(script) as Promise<string>, 2000).catch(() => '')
  })));
}

/** The page's own text, then that of each frame after a line that names it. */
export function joinTexts(own: string, frames: FrameText[]): string {
  const filled = frames.filter(frame => frame.text.trim());
  return filled.length ? [...own.trim() ? [own] : [], ...filled.map(frame => `[frame ${frame.frame}: ${frame.url}]\n${frame.text}`)].join('\n\n') : own;
}
