import type { Page } from 'playwright-core';
import { usage } from '../../errors.js';
import type { RuntimeState } from '../session/RuntimeState.js';
import { unite } from './bands.js';
import type { Piece } from './scrollScripts.js';
import { findScrollers, leftOver, scrollersWhenThere, Walk, type Scroller, type WalkEnd, type WalkLimits } from './walkThrough.js';
import { Weave, type Unit } from './weave.js';

/** What a caller asks for: `whole: true`, or the ref or the selector of what is to be gone through. */
export interface WholeRequest extends WalkLimits { in: true | string }
/** What a reply says about it. `whole`: everything was read. */
export interface WholeReport { whole: boolean; stopped: WalkEnd; scrolls: number; note?: string }
export interface WholeText extends WholeReport { text: string; frame?: number }

export const nearOf = (which: true | string) => which === true ? undefined : /^e\d+$/.test(which) ? { ref: which } : { selector: which };
const screens = ({ screens: n, ref }: Scroller) => `${ref} (${n} screens)`;

/** Said with the text of a page that has only what is in view of something longer. */
export async function partlyNote(s: RuntimeState, pageId: number, page: Page): Promise<string | undefined> {
  const list = (await findScrollers(s, pageId, page).catch(() => [])).filter(({ partly, fit }) => partly && fit > 0);
  return list.length ? `${screens(list[0])} seems to hold only the text that is in view. whole: true goes through all of it.` : undefined;
}

/** The text of everything a scroller holds, with that around it in the same document. undefined: nothing scrolls here. */
export async function wholeText(s: RuntimeState, pageId: number, page: Page, request: WholeRequest): Promise<WholeText | undefined> {
  if (request.in !== true && !request.in.trim()) throw usage('whole is true, or the ref or the CSS selector of what is to be gone through.', { whole: true });
  const [scroller] = await scrollersWhenThere(s, pageId, page, nearOf(request.in), request.endsAt);
  if (!scroller) return undefined;
  const weave = new Weave<Piece>((before, now) => ({ ...now, gap: before.gap })), walk = new Walk(s, pageId, page, scroller, request);
  let before: Piece[] = [], after: Piece[] = [], first = true, canvas = 0;
  const stopped = await walk.through({
    band: looks => {
      const pieces = unite(looks), { at } = looks[0], starts = pieces.findIndex(piece => piece.starts);
      if (first) { before = pieces.slice(0, Math.max(0, starts)).filter(piece => piece.outside); after = pieces.slice(starts + 1).filter(piece => piece.outside); }
      first = false;
      canvas = Math.max(canvas, looks[0].canvas);
      return { added: weave.add(pieces.filter(piece => !piece.outside && !piece.starts).map((piece): Unit<Piece> => ({ key: piece.text, x: piece.x, y: piece.y + at.y, top: piece.y, stuck: piece.stuck, data: piece }))) };
    }
  });
  const left = request.in === true && stopped !== 'moved' ? await leftOver(s, pageId, page, scroller) : [], notes = [
    weave.breaks ? `At ${weave.breaks} place${weave.breaks > 1 ? 's' : ''} two parts had nothing in common, so lines may be missing between them.` : '',
    canvas > 0.5 ? 'Most of this area is drawn on a canvas, and what is drawn has no text to read; take screenshots.' : '',
    left.length ? `Only what is in view was read of ${left.map(screens).join(', ')}; name one with whole to go through it.` : ''
  ].filter(Boolean);
  return {
    text: joined([...before, ...weave.units, ...after]), whole: stopped === 'end' && !weave.breaks && !left.length && canvas <= 0.5, stopped, scrolls: walk.scrolls,
    ...(scroller.frame ? { frame: scroller.frame } : {}), ...(notes.length ? { note: notes.join(' ') } : {})
  };
}

const joined = (pieces: readonly Piece[]) => pieces.reduce((text, piece) => text ? text + '\n'.repeat(Math.max(1, piece.gap)) + piece.text : piece.text, '');
