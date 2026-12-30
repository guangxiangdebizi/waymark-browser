import type { Locator } from 'playwright-core';
import { pageSeed } from '../../core/experiment.js';
import { usage, WaymarkError } from '../../errors.js';
import { DEEP_DOM_SOURCE } from './deepDom.js';
import { HIT_SOURCE, TAKES_SOURCE } from './hitTest.js';
import { BOX_SOURCE } from './visibility.js';

export interface Point { x: number; y: number }
export interface AimSpec {
  seed?: number;
  /** Exact point, in CSS pixels from the top left corner of the target's box. */
  offset?: Point;
  /** A point of the element's own viewport that is taken as long as it hits the element. */
  at?: Point;
  /** The pointer has come to `at`. */
  came?: boolean;
  /** Bring it into the middle of the window first, whatever it looks like from its own document. */
  centre?: boolean;
  /** Take it where it is, and scroll nothing. */
  still?: boolean;
  /** The wheel delta about to be sent, see WHEEL_SOURCE. */
  wheel?: Point;
}
/** `x`/`y` are relative to the top left corner of the target's box, which is `width` x `height`. */
export interface Aim extends Point {
  width: number; height: number; onTarget: boolean; inView: boolean;
  /** Not on target: what takes the click there instead. */
  cover?: string;
  /** wheel: the way from the target to the scroller: so many parents up, or these child indexes down. */
  via?: { up: number; down: Array<number | 'shadow'> };
  /** wheel: the scroller is already at its end that way, so a wheel would move what is behind it. */
  atEnd?: boolean;
}

/** How far from the centre a click may stray. A share of the box alone puts clicks on a wide host far off its middle. */
export const MAX_JITTER_PX = 16;

/** Shared by both aims: `spots(box)` lists points of a box to try, jittered ones near the middle first, then a grid outwards. */
const SPOTS_SOURCE = `${DEEP_DOM_SOURCE}${BOX_SOURCE}${HIT_SOURCE}
    let drawn = spec.seed;
    // With a seed (an experiment, #199) the same points come out again.
    const draw = () => drawn === undefined ? Math.random() : (drawn = Math.imul(drawn, 1664525) + 1013904223 >>> 0) / 4294967296;
    const holds = (x, y, b) => x >= b.left && y >= b.top && x < b.right && y < b.bottom;
    const view = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
    const clip = (a, b) => ({ left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) });
    const size = b => Math.max(0, b.right - b.left) * Math.max(0, b.bottom - b.top);
    const spots = box => {
      const w = box.right - box.left, h = box.bottom - box.top, cx = box.left + w / 2, cy = box.top + h / 2;
      const stray = side => (draw() * 2 - 1) * Math.min(${MAX_JITTER_PX}, side * 0.2);
      const grid = [];
      for (const fx of [0.5, 0.3, 0.7, 0.1, 0.9]) for (const fy of [0.5, 0.3, 0.7, 0.1, 0.9]) grid.push([box.left + w * fx, box.top + h * fy]);
      grid.sort((a, b) => Math.hypot(a[0] - cx, a[1] - cy) - Math.hypot(b[0] - cx, b[1] - cy));
      return [0, 1, 2].map(() => [cx + stray(w), cy + stray(h)]).concat(grid);
    };
    const reply = (x, y, onTarget) => {
      const r = boundsOf(el);
      return { x: x - r.left, y: y - r.top, width: r.width, height: r.height, onTarget, inView: holds(x, y, view) };
    };`;

/** What lies over a target, in few words. Nothing that was typed is in them: they go into an error, and with it to the ledger. */
export const COVER_SOURCE = `hit => {
    if (!hit || hit === document.documentElement || hit === document.body) return '';
    const text = (hit.getAttribute('aria-label') || (hit.matches('input,textarea,select') || hit.isContentEditable ? '' : hit.innerText) || '').replace(/\\s+/g, ' ').trim().slice(0, 40);
    return '<' + hit.localName + '>' + (text ? ' ' + JSON.stringify(text) : '');
  }`;

/**
 * `placesOf(el)`: the boxes to look for a point in, best first, for a label or a tick box that holds more than one thing:
 * the field itself, what is drawn for it, the whole, and each text that belongs to nothing else. `null` for all others.
 * `maybeOther(el, hit)`: whether `hit` could be a link that only a script makes one. A piece of the text that is an element
 * of its own can always be, and nothing says so: that is why what is drawn comes first.
 */
const PLACES_SOURCE = `
    const words = n => n.textContent.trim();
    const placesOf = el => {
      const field = fieldFor(el), parts = field ? deepAll(el) : [], all = words(el);
      if (!parts.some(n => n !== field && (keepsPress(n) || words(n) && words(n) !== all && !/^(style|script)$/.test(n.localName)))) return null;
      const roomy = r => r.width > 5 && r.height > 5, bySize = (a, b) => size(clip(b, view)) - size(clip(a, view)), at = Math.max(0, parts.indexOf(field));
      const drawn = parts.map((n, i) => ({ n, far: Math.abs(i - at) })).filter(({ n }) => n !== field && !words(n) && !otherIn(el, n)).sort((a, b) => a.far - b.far);
      const texts = [el, ...parts].filter(n => !otherIn(el, n)).flatMap(n => Array.from(n.childNodes)).filter(n => n.nodeType === 3).flatMap(boxesOfText);
      return [...(field === el ? [] : boxesOf(field).filter(roomy)), ...drawn.flatMap(({ n }) => boxesOf(n)).filter(roomy), ...boxesOf(el).sort(bySize), ...texts.sort(bySize)];
    };
    const maybeOther = (el, hit) => {
      const refs = globalThis[Symbol.for('waymark.refs')], hand = n => getComputedStyle(n).cursor === 'pointer', ours = hand(el);
      return within(el, hit) && nearest(hit, n => n === el || Boolean(words(n)) && (n.localName === 'a' || n.hasAttribute('onclick') || n.hasAttribute('tabindex') || !ours && hand(n) || Boolean(refs && refs.of.has(n)))) !== el;
    };`;

/**
 * Picks where in `el` the pointer goes. The middle of a box is not always the element (a wrapped link, a corner
 * covered by a badge), so the jittered point is hit tested and, when something else is there, the nearest points of a
 * grid are tried. When none of them is the element, something covers it: the centre is returned with onTarget false.
 */
export const AIM_SOURCE = `(el, spec) => {
    ${SPOTS_SOURCE}${TAKES_SOURCE}${PLACES_SOURCE}
    const coverOf = ${COVER_SOURCE}, owns = hit => takes(el, hit, spec.came, spec.offset);
    if (spec.at && !spec.offset && holds(spec.at.x, spec.at.y, view) && owns(hitAt(spec.at.x, spec.at.y))) return reply(spec.at.x, spec.at.y, true);
    const answer = (x, y) => { const hit = hitAt(x, y), on = owns(hit); return on ? reply(x, y, true) : { ...reply(x, y, false), cover: coverOf(hit) }; };
    if (spec.offset) {
      const at = () => { const r = boundsOf(el); return { x: r.left + spec.offset.x, y: r.top + spec.offset.y }; };
      for (let n = el.parentElement; n; n = n.parentElement) {
        const p = at(), b = n === document.scrollingElement ? view : n.getBoundingClientRect();
        if (!holds(p.x, p.y, b)) n.scrollBy({ left: p.x < b.left || p.x >= b.right ? p.x - (b.left + b.right) / 2 : 0, top: p.y < b.top || p.y >= b.bottom ? p.y - (b.top + b.bottom) / 2 : 0, behavior: 'instant' });
      }
      const p = at();
      return { ...answer(p.x, p.y), ...spec.offset };
    }
    let unsure;
    for (const box of (placesOf(el) || []).map(place => clip(place, view)).filter(size)) for (const [x, y] of spots(box)) {
      const hit = hitAt(x, y);
      if (owns(hit)) { if (!maybeOther(el, hit)) return answer(x, y); unsure = unsure || [x, y]; }
    }
    if (unsure) return answer(...unsure);
    const whole = boundsOf(el), boxes = boxesOf(el).sort((a, b) => size(clip(b, view)) - size(clip(a, view)));
    const seen = clip(boxes[0] || whole, view), tries = spots(size(seen) ? seen : whole);
    return answer(...tries.find(([x, y]) => owns(hitAt(x, y))) || tries[0]);
  }`;

/** The same, with the element brought into the middle of the window first when it cannot be hit where it is. */
export const AIM_IN_VIEW_SOURCE = `(el, spec) => {
    const aimAt = ${AIM_SOURCE};
    ${DEEP_DOM_SOURCE}${BOX_SOURCE}
    // What has no box itself cannot be scrolled to, but the first thing in it that has one can.
    const boxed = n => { const r = n.getBoundingClientRect(); if (r.width && r.height) return n; for (const child of flatChildren(n)) { const found = child.nodeType === 1 && boxed(child); if (found) return found; } return null; };
    let aim = spec.centre || spec.offset && !spec.at ? undefined : aimAt(el, spec);
    if (!aim || !spec.still && (!aim.onTarget || !aim.inView)) {
      const r = boundsOf(el);
      if (!spec.offset || spec.centre || r.top < 0 || r.left < 0 || r.bottom > innerHeight || r.right > innerWidth) (boxed(el) || el).scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      aim = aimAt(el, spec);
    }
    return aim;
  }`;

/**
 * Picks where the pointer goes for a wheel of `spec.wheel` that is meant for `el`. What scrolls is `el` itself, else a
 * scroller inside it, else the nearest container around it (a ref is usually a control in the list or dialog to
 * scroll, and it may have been scrolled away itself). The point lies on that scroller, past any nested one.
 */
export const WHEEL_SOURCE = `(el, spec) => {
    ${SPOTS_SOURCE}
    const d = spec.wheel, root = document.scrollingElement || document.documentElement;
    const up = n => n.parentElement || (n.getRootNode() instanceof ShadowRoot ? n.getRootNode().host : null);
    const free = (pos, shown, full, by, room) => by !== 0 && full > shown + 1 && (!room || (by > 0 ? pos + shown < full - 1 : pos > 0));
    const scrolls = (n, room) => {
      const st = getComputedStyle(n), roll = n === root ? /^/ : /auto|scroll|overlay/;
      return (roll.test(st.overflowY) && free(n.scrollTop, n.clientHeight, n.scrollHeight, d.y, room)) || (roll.test(st.overflowX) && free(n.scrollLeft, n.clientWidth, n.scrollWidth, d.x, room));
    };
    const taker = (hit, host) => { for (let n = hit; n && n !== host; n = up(n)) if (scrolls(n, true)) return n; return null; };
    const points = n => { const box = n === root ? view : clip(n.getBoundingClientRect(), view); return size(box) ? spots(box) : []; };
    if (!scrolls(el, false)) {
      const inner = points(el).find(([x, y]) => { const hit = hitAt(x, y); return hit && within(el, hit) && taker(hit, el); });
      if (inner) {
        const down = [];
        for (let n = taker(hitAt(...inner), el); n && n !== el; n = up(n)) {
          down.unshift(Array.prototype.indexOf.call(n.parentNode.children, n));
          if (n.parentNode instanceof ShadowRoot) down.unshift('shadow');
        }
        return { ...reply(...inner, true), via: { up: 0, down } };
      }
    }
    let host = el, steps = 0;
    while (host && host !== root && !scrolls(host, false)) { host = up(host); steps++; }
    host = host || root;
    // Nothing is behind the page itself, and a map or canvas in it may want the wheel: that one is always sent.
    if (host !== root && !scrolls(host, true)) return { ...reply(0, 0, true), atEnd: true };
    const clear = n => points(n).find(([x, y]) => { const hit = hitAt(x, y); return hit && within(n, hit) && !taker(hit, host); });
    const hit = clear(el) || clear(host);
    return hit ? { ...reply(...hit, true), via: { up: steps, down: [] } } : reply(0, 0, false);
  }`;

/** The scroller WHEEL_SOURCE chose, found from the target by the route it returned. */
export const SCROLLER_SOURCE = `(el, via) => {
    let n = el;
    for (let i = 0; n && i < via.up; i++) n = n.parentElement || (n.getRootNode() instanceof ShadowRoot ? n.getRootNode().host : null);
    for (const index of via.down) n = n && (index === 'shadow' ? n.shadowRoot : n.children[index]);
    return n || null;
  }`;

/** Playwright only calls real functions with the element, so shared source text is compiled into one here. */
export const compiled = <A extends unknown[], T>(source: string) => new Function(`return (${source});`)() as (...args: A) => T;

export async function evaluateOn<T>(locator: Locator, source: string, arg: unknown, timeout: number): Promise<T> {
  return await locator.evaluate(compiled<[Element, unknown], T>(source), { ...arg as object, seed: pageSeed() }, { timeout }) as T;
}

/** An act goes to the element that was meant or nowhere: what lies over it would take the click. */
export function checkCover(aim: Pick<Aim, 'onTarget' | 'cover'>, of?: { page?: number; ref?: string }): void {
  if (!aim.onTarget) throw coveredError(aim.cover, of);
}
export const coveredError = (cover?: string, of: { page?: number; ref?: string } = {}): WaymarkError => new WaymarkError('TARGET_DRIFT', `${cover ? `The target is covered by ${cover}, which would take the click` : 'Nothing takes a click where the target is: it is switched off, or an open dialog keeps the page from it'}. It was not clicked. Look at the page (snapshot, screenshot) before you go on.`, { ...of, reason: 'occluded' });

export function checkOffset(aim: Aim, offset: Point): void {
  const size = `${Math.round(aim.width)}x${Math.round(aim.height)}`;
  if (offset.x < 0 || offset.y < 0 || offset.x >= aim.width || offset.y >= aim.height) {
    throw usage(`offset (${offset.x}, ${offset.y}) is outside the target, which is ${size} CSS pixels; it counts from the target's top left corner.`, { kind: 'click', ref: 'e12', offset: { x: 10, y: 10 } });
  }
  if (!aim.inView) throw usage(`offset (${offset.x}, ${offset.y}) of the ${size} target cannot be scrolled into view; scroll to it first.`, { kind: 'scroll', dy: 400 });
}
