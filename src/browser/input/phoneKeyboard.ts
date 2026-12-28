import type { CDPSession, JSHandle, Page } from 'playwright-core';
import type { Point } from '../../core/inputPlan.js';
import type { PhoneLayout } from '../../core/phoneLayout.js';
import { SET_PHONE_HEIGHT } from '../persona/phonePersona.js';
import { limitMs } from '../../core/deadline.js';
import { compiled } from '../perception/aimPoint.js';
import { evalInIsolatedWorld, focusedFrame } from '../perception/isolatedTarget.js';
import { bounded } from '../runtimeHelpers.js';
import { awaitedDocument } from '../session/nextDocument.js';
import { layoutOf, sessionOf } from './phone.js';

/**
 * The room a phone's keyboard takes from a page (#249). A text field that has the focus on a touch profile means a
 * smaller visible area until it loses the focus. No keyboard is drawn. What changes follows the page's viewport tag, as
 * Chrome on Android does since version 108 (https://developer.chrome.com/blog/viewport-resize-behavior):
 *
 * - `visual` (resizes-visual, the default): only the visual viewport is smaller. Chrome has no control for that on a
 *   computer (measured on 159, see docs/input-port.md), so `visualViewport` says so by script while the field has the
 *   focus, and what lies under the keyboard is reached by moving the visual viewport over the page, as a finger does.
 * - `content` (resizes-content): Chrome itself makes the layout smaller, with its own events.
 * - `overlay` (overlays-content, or navigator.virtualKeyboard.overlaysContent): no viewport changes. Chrome reports the
 *   keyboard to navigator.virtualKeyboard and env(keyboard-inset-*).
 */
type Mode = 'visual' | 'content' | 'overlay';
interface Open { mode: Mode; doc: number; height: number; covers(y: number): boolean; pan?(y: number): Promise<void>; follow(): Promise<void>; away(): Promise<void> }
/** `touched`: the document `doc` was tapped. One that takes the focus as it loads opens no keyboard on a phone. */
interface State { open?: Open; field?: string; doc?: number; touched?: boolean; dismissed?: boolean; closedForTarget?: boolean; turn: Promise<unknown> }
const states = new WeakMap<Page, State>();
const stateOf = (page: Page) => states.get(page) ?? (states.set(page, { turn: Promise.resolve() }), states.get(page)!);

/** How long the page may take to be laid out at its new height, and to draw once after it. */
const RESIZED_MS = 500;
const DRAWN_MS = 100;
/** How long a page may take over one change of the keyboard. */
const ANSWER_MS = 3000;
/** A finger covers about this much around the point it touches. */
const FINGER_PX = 24;

/** `field`: which text field has the focus, by a number of its own; empty for none. */
interface Seen { doc: number; field: string; frame: string; mode: Mode; height: number; width: number }
const FIELD_SOURCE = `
    let el = document.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    const said = name => (el.closest('[' + name + ']')?.getAttribute(name) || '').toLowerCase();
    const NO_KEYS = ['button', 'submit', 'reset', 'image', 'checkbox', 'radio', 'file', 'range', 'color', 'hidden', 'date', 'time', 'datetime-local', 'month', 'week'];
    const text = Boolean(el) && (el.isContentEditable || el.localName === 'textarea' || el.localName === 'input' && !NO_KEYS.includes(el.type))
      && !el.readOnly && !el.disabled && said('inputmode') !== 'none' && said('virtualkeyboardpolicy') !== 'manual';`;
const LOOK = `(() => {${FIELD_SOURCE}
    const tag = Array.from(document.querySelectorAll('meta[name="viewport" i]')).pop()?.content || '';
    const asked = /(?:^|[,;\\s])interactive-widget\\s*=\\s*([a-z-]+)/i.exec(tag)?.[1].toLowerCase();
    const mode = navigator.virtualKeyboard?.overlaysContent || asked === 'overlays-content' ? 'overlay' : asked === 'resizes-content' ? 'content' : 'visual';
    const known = globalThis[Symbol.for('waymark.fields')] ||= { last: 0, of: new WeakMap() };
    const number = () => String(known.of.get(el) || (known.of.set(el, ++known.last), known.last));
    return { doc: performance.timeOrigin, field: text ? number() : '', frame: el && /^i?frame$/.test(el.localName) ? number() : '', mode, height: visualViewport.height, width: innerWidth };
  })()`;
/** Brings the focused field into view above \`bottom\`, as Android does when its keyboard opens. */
const REVEAL = (bottom: number) => `(() => {${FIELD_SOURCE}
    const r = text && el.getBoundingClientRect();
    if (r && (r.bottom > ${bottom} || r.top < 0)) el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
  })()`;

interface Visual { set(covered: number): void; pan(top: number, bottom: number): number; follow(): number; end(): void }
/** Runs in the page's own world, where its scripts read visualViewport. `real`: the height another world reads there. */
const VISUAL = compiled<[{ real: number }], Visual>(`({ real }) => {
    const V = visualViewport, proto = VisualViewport.prototype, call = Reflect.apply, lost = real - V.height, own = {};
    let covered = 0, moved = 0;
    const patch = (name, value) => {
      own[name] = Object.getOwnPropertyDescriptor(proto, name);
      Object.defineProperty(proto, name, { ...own[name], get: new Proxy(own[name].get, { apply(native, self, args) { const v = call(native, self, args); return self === V ? value(v) : v; } }) });
    };
    patch('height', v => v + lost - covered / V.scale);
    patch('offsetTop', v => v + moved);
    patch('pageTop', v => v + moved);
    const tell = type => V.dispatchEvent(new Event(type));
    const pan = (top, bottom) => {
      const room = real - covered, to = Math.min(covered, Math.max(0, Math.min(top, Math.max(moved, bottom - room))));
      if (to !== moved) { moved = to; tell('scroll'); }
      return moved;
    };
    const focused = () => { let el = document.activeElement; while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement; return el && el !== document.body ? el : null; };
    const restore = () => { covered = moved = 0; if (!lost) for (const name in own) Object.defineProperty(proto, name, own[name]); };
    // A page that is kept while another one is shown comes back without a keyboard.
    addEventListener('pagehide', restore, { once: true });
    return {
      set(height) { covered = height; tell('resize'); },
      pan,
      follow() {
        const el = focused();
        if (!el) return moved;
        const outside = r => r.bottom > moved + real - covered || r.top < moved;
        if (outside(el.getBoundingClientRect())) el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
        const r = el.getBoundingClientRect();
        return outside(r) ? pan(r.top, r.bottom) : moved;
      },
      end() { const was = moved; removeEventListener('pagehide', restore); restore(); tell('resize'); if (was) tell('scroll'); }
    };
  }`);

async function openVisual(page: Page, seen: Seen, keys: number): Promise<Open> {
  const handle: JSHandle<Visual> = await page.evaluateHandle(VISUAL, { real: seen.height });
  let top = 0;
  const open: Open = {
    mode: 'visual', doc: seen.doc, height: keys,
    covers: y => y < top || y >= top + seen.height - keys,
    pan: async y => { top = await handle.evaluate((v, at) => v.pan(at.y - at.finger, at.y + at.finger), { y, finger: FINGER_PX }); },
    follow: async () => { top = await handle.evaluate(v => v.follow()); },
    away: async () => { await handle.evaluate(v => { v.end(); }).catch(() => undefined); await handle.dispose().catch(() => undefined); }
  };
  await handle.evaluate((v, height) => { v.set(height); }, keys);
  return open;
}

/** Asks the session that owns the tab's screen for another height, and waits until the page has it. */
async function resize(page: Page, layout: PhoneLayout, height: number): Promise<boolean> {
  const own = sessionOf(page), guest: CDPSession | undefined = own ? undefined : await page.context().newCDPSession(page);
  try { await (own ?? guest!).send(...SET_PHONE_HEIGHT(layout, height, Boolean(own)) as [never, never]); }
  catch { return false; }
  finally { await guest?.detach().catch(() => undefined); }
  for (const end = Date.now() + RESIZED_MS; ;) {
    const now = await evalInIsolatedWorld<number>(page, undefined, 'innerHeight').then(({ result }) => result, () => undefined);
    if (now === undefined || Math.abs(now - height) <= 1) return now !== undefined;
    if (Date.now() >= end) return false;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

async function openContent(page: Page, seen: Seen, layout: PhoneLayout, keys: number): Promise<Open | undefined> {
  const height = layout.height - keys;
  if (!await resize(page, layout, height)) { await resize(page, layout, layout.height); return undefined; }
  return { mode: 'content', doc: seen.doc, height: keys, covers: () => false, follow: () => reveal(page, height), away: async () => { await resize(page, layout, layout.height); } };
}

async function openOverlay(page: Page, seen: Seen, keys: number): Promise<Open> {
  // The report lasts as long as the session that gives it.
  const session = await page.context().newCDPSession(page), top = seen.height - keys;
  await session.send('Emulation.setVirtualKeyboardGeometryOverride' as never, { keyboardRect: { x: 0, y: top, width: seen.width, height: keys } } as never).catch(() => undefined);
  return {
    mode: 'overlay', doc: seen.doc, height: keys, covers: y => y >= top, follow: () => reveal(page, top),
    away: async () => { await session.send('Emulation.setVirtualKeyboardGeometryOverride' as never, {} as never).catch(() => undefined); await session.detach().catch(() => undefined); }
  };
}

const reveal = async (page: Page, bottom: number) => { await evalInIsolatedWorld(page, undefined, REVEAL(bottom)).catch(() => undefined); };
const drawn = (page: Page) => page.evaluate(ms => new Promise<void>(resolve => { requestAnimationFrame(() => resolve()); setTimeout(resolve, ms); }), DRAWN_MS).catch(() => undefined);

/** One change at a time. A page that does not answer holds up neither the call nor the changes after this one. */
const oneByOne = <T>(state: State, work: () => Promise<T>): Promise<T> => {
  const next = state.turn.then(() => bounded(work(), limitMs(ANSWER_MS)));
  state.turn = next.catch(() => undefined);
  return next;
};

async function close(page: Page, state: State): Promise<void> {
  const open = state.open;
  if (!open) return;
  state.open = undefined;
  await open.away();
  await drawn(page);
}

/**
 * Brings the keyboard in line with the focus: open while a text field has it that a person touched the page for, gone
 * otherwise. `call`: a call begins. `settled`: an act is over and the page has had its say. `typing`: text is about to go
 * in, so a keyboard that was put away for a target comes back. `person`: none is opened, they have their own.
 */
export async function keyboardFollowsFocus(page: Page, by: 'call' | 'settled' | 'typing' | 'person' = 'call'): Promise<void> {
  const layout = layoutOf(page), keys = layout?.input === 'touch' ? layout.keyboard : 0;
  // A page that waits for its next document answers nothing, and its keyboard goes with it.
  if (!layout || !keys || page.isClosed() || awaitedDocument(page)) return;
  const state = stateOf(page);
  if (by === 'person') state.touched = true;
  // What an earlier act did, and did not get to say, is not news of this one.
  if (by === 'call') state.closedForTarget = false;
  if (by === 'person' && !state.open) return;
  await oneByOne(state, async () => {
    // What a touch sets off comes a little after it.
    if (by === 'person') await drawn(page);
    const seen = await evalInIsolatedWorld<Seen>(page, undefined, LOOK).then(({ result }) => result, () => undefined);
    if (!seen) return;
    if (seen.frame) seen.field = await focusedFrame(page).then(frame => evalInIsolatedWorld<Seen>(page, frame, LOOK)).then(({ result }) => result.field && `${seen.frame}/${result.field}`, () => '');
    if (state.doc !== seen.doc) { state.doc = seen.doc; state.touched = false; }
    // Another document: what was open went with the old one.
    if (state.open && state.open.doc !== seen.doc) { if (state.open.mode === 'visual') state.open = undefined; else await close(page, state); }
    if (by === 'typing' || !seen.field) state.dismissed = false;
    if (!seen.field) return close(page, state);
    // Only a field that is new, or typed into, is brought into view: the page may be scrolled away from it.
    const same = state.field === seen.field;
    state.field = seen.field;
    if (state.open) return same && by !== 'typing' ? undefined : state.open.follow();
    if (state.dismissed || by === 'person' || by !== 'typing' && !state.touched) return;
    const opened = (seen.mode === 'overlay' ? await openOverlay(page, seen, keys) : seen.mode === 'content' ? await openContent(page, seen, layout, keys) : undefined) ?? await openVisual(page, seen, keys);
    state.open = opened;
    await opened.follow();
    await drawn(page);
  }).catch(() => undefined);
}

/**
 * Looks for a point to touch, again when the keyboard lies over it: first the visible part is moved over the page, and
 * when that does not help, or cannot be done, the keyboard is put away. The field keeps the focus then, as on a phone.
 */
export async function clearOfKeyboard<P extends Point>(page: Page, find: () => Promise<P>): Promise<P> {
  let point = await find();
  const state = states.get(page), open = state?.open;
  if (state && open?.pan && open.covers(point.y)) {
    await oneByOne(state, async () => { await open.pan!(point.y); await drawn(page); }).catch(() => undefined);
    point = await find();
  }
  if (!state?.open?.covers(point.y)) return point;
  await oneByOne(state, () => close(page, state)).catch(() => undefined);
  state.dismissed = state.closedForTarget = true;
  return await find();
}

/** A finger is about to tap the page. */
export const touching = (page: Page): void => { stateOf(page).touched = true; };

/** For the reply of an act: whether it put the keyboard away to reach its target. */
export function keyboardNote(page: Page): { keyboard?: string } {
  const state = states.get(page);
  if (!state?.closedForTarget) return {};
  state.closedForTarget = false;
  return { keyboard: 'closed, because it lay over the target' };
}

/** How much of a page `height` pixels high the keyboard leaves free. */
export function heightAboveKeyboard(page: Page, height: number): number {
  const open = states.get(page)?.open;
  return open && open.mode !== 'content' ? height - open.height : height;
}
