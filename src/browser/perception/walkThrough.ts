import type { Frame, Page } from 'playwright-core';
import { abortableSleep, throwIfUserAborted } from '../../core/abortRegistry.js';
import { callSignal } from '../../core/callSignal.js';
import { usage, WaymarkError } from '../../errors.js';
import { SetOff } from '../actions/settle.js';
import { domRead } from '../runtimeHelpers.js';
import type { RuntimeState } from '../session/RuntimeState.js';
import { alike, isBlank, markOf, nextAcross, nextDown, placeOf, type Mark } from './bands.js';
import { evalInRefWorld } from './refWorld.js';
import { lookScript, scrollersScript, scrollToScript, sidewaysScript, type Look, type ScrollerInfo } from './scrollScripts.js';
import { childFrames, framesNote } from './shownFrames.js';

/** What is looked at again after a scroll, and how soon. */
const LOOK_MS = 40;
/** After an answer the page has to stand still this long: it needs a moment to make rows of what came. */
const CALM_MS = 150;
/** How long a page may take to show something it does not ask its server for: a window that is not drawn, or more at the end. */
const MORE_MS = 2500;
/** An answer that takes longer is no answer to a scroll but a line the page keeps open. */
const ANSWER_MS = 15_000;
/** So many scrolls that move nothing end it, though there should be more. */
const STALLED = 3;

/** Why a walk ended. Only `end` is the end of the content. */
export type WalkEnd = 'end' | 'scrolls' | 'time' | 'maxItems' | 'stalled' | 'moved';
export interface Scroller extends ScrollerInfo { where: Page | Frame; frame?: number }
/** `endsAt`: the time by which the caller wants an answer. */
export interface WalkLimits { scrolls?: number; endsAt: number }
export interface Visitor {
  /** At every place the walk stops. */
  at?(look: Look): Promise<void>;
  /** After every line of stops from left to right, with all of its looks. `added`: how much was new; `enough`: go no further. */
  band(looks: readonly Look[]): { added: number; enough?: boolean };
}

/** What scrolls on the page, the likeliest first: in the document and the frames on show. `near` names one, or something in it. */
export async function findScrollers(s: RuntimeState, pageId: number, page: Page, near?: { ref?: string; selector?: string; outwards?: boolean }): Promise<Scroller[]> {
  const ask = async (where: Page | Frame, clip: Parameters<typeof scrollersScript>[1], frame?: number): Promise<{ found: boolean; list: Scroller[] }> => {
    const { found, list } = await domRead(s.refNumbers.hand(pageId, after => evalInRefWorld<{ found: boolean; list: ScrollerInfo[]; seq: number }>(where, scrollersScript(after, clip, near), s.timeout())), s.timeout());
    return { found, list: list.map(item => ({ ...item, where, ...(frame === undefined ? {} : { frame }) })) };
  };
  const own = near?.ref ? s.refFrames.get(pageId)?.get(near.ref) : undefined;
  if (own) return (await ask(own, undefined, s.refs.get(pageId)?.get(near!.ref!)?.frame)).list;
  const main = await ask(page, undefined).catch(error => {
    const wrong = /'([^']*)' is not a valid selector/.exec(error instanceof Error ? error.message : '');
    throw wrong ? usage(`${JSON.stringify(wrong[1])} is not a CSS selector.`, { whole: '#content' }) : error;
  });
  if (near && main.found) return main.list;
  const { list, silent, left } = await childFrames(page, false);
  const inside = await Promise.all(list.map(({ at, clip, frame }) => ask(at, clip, frame).catch(() => { silent.push(frame); return { found: false, list: [] }; })));
  if (near && !inside.some(({ found }) => found)) throw new WaymarkError('TARGET_NOT_FOUND', [`Nothing on page ${pageId} matches ${JSON.stringify(near.ref ?? near.selector)}.`, framesNote(silent, left)].filter(Boolean).join(' '), { page: pageId });
  return [...main.list, ...inside.flatMap(({ list }) => list)].sort((a, b) => b.fit - a.fit);
}

/** Other parts of the page that hold only what is in view, and that a walk has not gone through. Asked afterwards, when everything is there. */
export async function leftOver(s: RuntimeState, pageId: number, page: Page, walked: Scroller): Promise<Scroller[]> {
  return (await findScrollers(s, pageId, page).catch(() => [])).filter(({ ref, partly, fit }) => partly && fit > 0 && ref !== walked.ref);
}

const STATE = '[document.readyState, document.getElementsByTagName("*").length, document.body ? document.body.textContent.length : 0].join()';
/**
 * The same for a page that may still be loading: until something scrolls, or nothing comes any more. A page is not called
 * whole because its list was not there yet.
 */
export async function scrollersWhenThere(s: RuntimeState, pageId: number, page: Page, near: Parameters<typeof findScrollers>[3], endsAt: number): Promise<Scroller[]> {
  const asked = new SetOff(page);
  try {
    for (let before = '', since = Date.now(); ;) {
      const found = await findScrollers(s, pageId, page, near).catch(error => { if (error instanceof WaymarkError && error.code === 'TARGET_NOT_FOUND') return error; throw error; });
      if (Array.isArray(found) && found.length) return found;
      const now = await domRead(page.evaluate<string>(STATE), s.timeout());
      if (now !== before || asked.out) since = Date.now();
      before = now;
      if (Date.now() - since < MORE_MS && Date.now() < endsAt) { await abortableSleep(LOOK_MS * 3, callSignal()); continue; }
      if (Array.isArray(found)) return found;
      throw found;
    }
  } finally { asked.stop(); }
}

/**
 * Goes through a part of the page that scrolls, from its top to its end, and shows a visitor what is there at each stop
 * (#269). A component that holds only what is in view draws the rest on the way. Nothing is clicked and no pointer moves:
 * the scroll position is set, and at the end the page stands where it stood.
 *
 * What is on this computer already is gone through as fast as the page draws it. After a scroll that made the page ask its
 * server for more, the next one waits as long as a person would (the pacing slot), so a feed is asked at that pace.
 */
export class Walk {
  scrolls = 0;
  private asked?: SetOff;
  private side?: string;
  /** Everything from left to right is on the page at once. */
  private flat = false;
  private freshAt = 0;
  /** What stood at the top of the window before the walk, and where it has been met since. */
  private mark?: Mark & { from: number; at?: number };

  constructor(private readonly s: RuntimeState, private readonly pageId: number, private readonly page: Page, readonly scroller: Scroller, private readonly limits: WalkLimits) {}

  async through(visitor: Visitor): Promise<WalkEnd> {
    const { side } = await this.s.refNumbers.hand(this.pageId, () => this.run<{ side?: string; seq: number }>(sidewaysScript(this.scroller.ref)));
    this.side = side;
    const start = await this.look({});
    if (!start) return 'moved';
    const mark = markOf(start);
    this.mark = mark && { ...mark, from: start.at.y + mark.top };
    let still = true;
    try {
      const end = await this.walk(start, visitor);
      still = end !== 'moved';
      return end;
    } catch (error) {
      if (await this.gone()) { still = false; return 'moved'; }
      throw error;
    } finally {
      // Restoring the position can start a new SetOff of its own in move().
      if (still) await this.back(start).catch(() => undefined);
      this.asked?.stop();
    }
  }

  private async walk(start: Look, visitor: Visitor): Promise<WalkEnd> {
    let look = await this.toTop(start), first = true, stuck = 0;
    for (;;) {
      if (!look) return 'moved';
      const looks = await this.across(look, first, visitor);
      if (!looks) return 'moved';
      const { added, enough } = visitor.band(looks);
      if (added) this.freshAt = Date.now();
      if (enough) return 'maxItems';
      first = false;
      const next = nextDown(looks.at(-1)!), from: number = (next ?? look.at.y) - look.view.h;
      if (next === undefined) {
        if (looks.length > 1) { await this.move({ x: look.at.x }, false); await this.settled({ from }); }
        const more = await this.more(look, from);
        if (more === 'end' || more === 'moved' || more === 'time') return more;
        look = more;
        continue;
      }
      const over = this.over();
      if (over) return over;
      const before = look.at.y;
      await this.move({ y: next, ...(looks.length > 1 ? { x: look.at.x } : {}) });
      look = await this.settled({ from });
      if (look && look.at.y > before + 1) stuck = 0;
      else if (look && ++stuck >= STALLED) return 'stalled';
    }
  }

  private over(): 'scrolls' | 'time' | undefined {
    return Date.now() >= this.limits.endsAt ? 'time' : this.limits.scrolls !== undefined && this.scrolls >= this.limits.scrolls ? 'scrolls' : undefined;
  }

  /** To where the content begins. Some lists put older entries above when they are there; the way up may take half of the time. */
  private async toTop(look: Look): Promise<Look | undefined> {
    const half = Date.now() + (this.limits.endsAt - Date.now()) / 2;
    let at: Look | undefined = look;
    const leftmost = ({ reach }: Look) => reach.left < 0 ? reach.right : reach.left;
    for (let round = 0; at && (at.at.y > at.reach.top + 1 || Math.abs(at.at.x - leftmost(at)) > 1); round++) {
      if (round && (Date.now() > half || this.over() === 'scrolls')) break;
      await this.move({ y: at.reach.top, x: leftmost(at) }, round > 0);
      at = await this.settled({ around: true }, half);
    }
    this.freshAt = Date.now();
    return at && (await this.look({ around: true }));
  }

  /** All looks at this height. The first time shows whether the columns, too, are only there while they are in view. */
  private async across(look: Look, first: boolean, visitor: Visitor): Promise<Look[] | undefined> {
    const looks = [look];
    await visitor.at?.(look);
    for (let next = this.flat ? undefined : nextAcross(look); next !== undefined && !this.over(); next = nextAcross(looks.at(-1)!)) {
      await this.move({ x: next });
      const now = await this.settled({ around: first, from: first ? undefined : look.at.y - look.view.h });
      if (!now) return undefined;
      if (Math.abs(now.at.x - looks.at(-1)!.at.x) < 1) break;
      looks.push(now);
      await visitor.at?.(now);
    }
    if (first && looks.length > 1) {
      const texts = (one: Look) => new Set(one.pieces.filter(piece => !piece.outside).flatMap(piece => piece.cells?.map(cell => `${Math.round(cell.x + one.at.x)}|${cell.text}`) ?? [])), known = texts(look);
      this.flat = looks.slice(1).every(one => [...texts(one)].every(text => known.has(text)));
    } else if (first && !look.pieces.some(piece => piece.cells)) this.flat = true;
    return looks;
  }

  /** At the bottom: waits until something new is there or nothing is to come any more. */
  private async more(look: Look, from: number): Promise<Look | 'end' | 'moved' | 'time'> {
    const since = Date.now();
    for (let waiting = true; waiting;) {
      if (Date.now() >= this.limits.endsAt) return 'time';
      await this.sleep(LOOK_MS * 3);
      const answering = this.asked?.out && Date.now() - since < ANSWER_MS;
      const now = await this.look({ from });
      if (!now) return 'moved';
      if (now.size.h > look.size.h + 1 || !alike(look, now)) {
        const settled = await this.settled({ from });
        if (!settled) return 'moved';
        // Something that only moves or ticks is looked at too, but does not start the wait again.
        if (settled.size.h > look.size.h + 1) this.freshAt = Date.now();
        return settled;
      }
      if (answering) this.freshAt = Date.now();
      waiting = answering || Date.now() - this.freshAt < MORE_MS;
    }
    return 'end';
  }

  /** Looks until the page has drawn this place, and what it asked for to do so has come. */
  private async settled(options: { from?: number; around?: boolean }, topDeadline?: number): Promise<Look | undefined> {
    const since = Date.now();
    let before: Look | undefined, stillSince = since;
    for (;;) {
      const asked = Date.now(), look = await this.look(options), now = Date.now(), waited = now - since, asking = Boolean(this.asked?.out) && waited < ANSWER_MS;
      if (!look) return undefined;
      if (!before || !alike(before, look) || (this.asked?.answeredAt ?? 0) > stillSince) stillSince = now;
      // On a computer that is busy, everything takes longer, the page's own work too.
      const calm = this.asked?.answeredAt ? Math.max(CALM_MS, 4 * (now - asked)) : 1;
      // Reverse lists can debounce the request for older rows. A quiet frame at their top is not the end yet.
      // As soon as new rows extend the range above us, let toTop follow them.
      const awaitingOlder = topDeadline !== undefined && look.reach.top < 0 && look.at.y <= look.reach.top + 1
        && now < topDeadline && waited < MORE_MS;
      const still = !asking && !awaitingOlder && now - stillSince >= calm && (!isBlank(look, !this.flat) || waited >= MORE_MS);
      if (still || waited >= MORE_MS * 2 && !asking || Date.now() >= this.limits.endsAt) {
        const { mark } = this, met = mark && placeOf(mark, look, mark.from);
        if (mark && met !== undefined && (mark.at === undefined || Math.abs(met - mark.from) <= Math.abs(mark.at - mark.from))) mark.at = met;
        return look;
      }
      before = look;
      await this.sleep(LOOK_MS);
    }
  }

  private async move(to: { x?: number; y?: number }, counts = true): Promise<void> {
    if (this.asked?.any) {
      // What came is new to whoever reads it, and that takes a person time.
      this.s.observedAt.set(this.pageId, Date.now());
      await this.s.pace({ pageId: this.pageId, kind: 'scroll', commit: false });
    }
    throwIfUserAborted(callSignal());
    this.s.writeGuard(this.pageId);
    this.s.assertAllowed(this.pageId);
    this.asked?.stop();
    this.asked = new SetOff(this.page);
    if (counts) this.scrolls++;
    for (const [ref, target] of this.side && this.side !== this.scroller.ref ? [[this.scroller.ref, { y: to.y }], [this.side, { x: to.x }]] as const : [[this.scroller.ref, to]] as const) {
      if (Object.values(target).some(value => value !== undefined)) await this.run(scrollToScript(ref, target));
    }
  }

  /**
   * The page stands where it stood, with the same lines at the top. In a list that learns the heights of its rows as they are
   * drawn, that is another place than before: where the lines were met, or as much farther as the content has grown.
   */
  private async back(start: Look): Promise<void> {
    const { mark } = this, top = mark?.top ?? 0;
    const now = await this.look({ from: Number.MAX_SAFE_INTEGER });
    let to = mark?.at !== undefined ? mark.at - top : now && now.at.y < start.at.y ? start.at.y + now.size.h - start.size.h : start.at.y;
    for (let round = 0; round < 3; round++) {
      await this.move({ x: start.at.x, y: to }, false);
      const look = await this.settled({ from: to - start.view.h }), found = look && mark && placeOf(mark, look, to + top);
      if (!look || found === undefined || Math.abs(found - top - look.at.y) <= 1) return;
      to = found - top;
    }
  }

  private async look(options: { from?: number; around?: boolean }): Promise<Look | undefined> {
    return await this.run<Look | null>(lookScript(this.scroller.ref, { ...options, side: this.side })) ?? undefined;
  }

  /** A script that only looks, or sets a position, can be sent again: a computer that stood still for a moment does not end a long walk. */
  private async run<T>(script: string): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try { return await domRead(evalInRefWorld<T>(this.scroller.where, script, this.s.timeout()), this.s.timeout()); }
      catch (error) { if (attempt === 3 || !(error instanceof Error) || !/^Timeout|TIMEOUT/i.test(`${error.name} ${(error as { code?: string }).code ?? ''}`)) throw error; }
    }
  }
  private sleep(ms: number): Promise<void> { return abortableSleep(ms, callSignal()); }

  /** The document of the scroller was replaced or closed while the walk was under way. */
  private async gone(): Promise<boolean> {
    if (this.page.isClosed() || 'isDetached' in this.scroller.where && this.scroller.where.isDetached()) return !this.page.isClosed();
    return await this.look({ from: Number.MAX_SAFE_INTEGER }).then(look => !look, () => false);
  }
}
