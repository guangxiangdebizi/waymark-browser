import { press, pressShortcut, insertText } from '../../capabilities/execution/CdpExecutor.js';
import type { ElementHandle, Frame, JSHandle, Locator, Page } from 'playwright-core';
import { limitMs } from '../../core/deadline.js';
import { pageSeed } from '../../core/experiment.js';
import { pageInput } from '../input/device.js';
import { compiled, MAX_JITTER_PX } from '../perception/aimPoint.js';
import { DEEP_DOM_SOURCE } from '../perception/deepDom.js';
import { SET_TYPES } from '../perception/fieldKind.js';
import { watchElement } from '../outcome/outcomeLog.js';
import { afterClick, noteSending } from '../session/dispatchLog.js';

export type CaretMode = 'end' | 'start' | 'keep';

export interface EditableSession {
  readonly isContentEditable: boolean;
  readonly beforeEmpty: boolean;
  /** Its value is set as a whole (fieldKind.ts). Known here for a field that is named by its focus, or becomes one when it gets the focus. */
  readonly whole: boolean;
  ensureFocus(): Promise<void>;
  newlineKey(): Promise<'Enter' | 'Shift+Enter'>;
  reconcile(expected: string): Promise<{ repaired: boolean; previousLength?: number }>;
  /** A question to the field, answered in its page; undefined when there is no field. */
  ask<T>(question: (el: HTMLElement) => T): Promise<T | undefined>;
  /** Installs what may lead on from this field to another one, see enterText.ts. */
  lead<T>(install: (el: HTMLElement, shield: BlurShield) => T): Promise<JSHandle<T> | undefined>;
  /** Another handle to the field, which outlives the session. */
  own(): Promise<ElementHandle<HTMLElement> | undefined>;
  /** Have the field read again when the action ends: what a site does to a value often comes later than the keys (#183). */
  watch(expected: string): Promise<void>;
  dispose(): Promise<void>;
}

/** Takes the focus back when something else takes it, unless `leads` knows that the page goes on to the next field (#250). */
export interface BlurShield { stop(): void; leads?: (event: FocusEvent) => boolean }

const NOOP_SESSION: EditableSession = {
  isContentEditable: false,
  beforeEmpty: false,
  whole: false,
  ensureFocus: async () => undefined,
  newlineKey: async () => 'Enter',
  reconcile: async () => ({ repaired: false }),
  watch: async () => undefined,
  ask: async () => undefined,
  lead: async () => undefined,
  own: async () => undefined,
  dispose: async () => undefined
};

function normalizeText(value: string, trimTrailingBrNewline = false): string {
  let clean = value.replace(/\r\n/g, '\n').replace(/\u00a0/g, ' ').replace(/\u200b|\ufeff/g, '');
  if (trimTrailingBrNewline && clean.endsWith('\n')) clean = clean.slice(0, -1);
  return clean;
}

/**
 * Inspect an editable ref before clicking it so we never center-click an already-focused or
 * multi-line non-empty editor and split existing rich-text tokens (#46). The point counts from the element's box, so
 * that it means the same in the page as in the frame the element is in.
 */
export async function inspectEditableBeforeClick(
  locator: Locator,
  caret: CaretMode,
  clear: boolean,
  timeoutMs: number
): Promise<{ alreadyFocused: boolean; visible: boolean; inside?: { x: number; y: number }; at?: { x: number; y: number }; target?: { width: number; height: number } }> {
  return await locator.evaluate((el, arg) => {
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    let active: Element | null = document.activeElement;
    while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
    const realActive = active && active !== document.body && active !== document.documentElement ? active : null;
    const isEditable = (el as HTMLElement).isContentEditable || el.tagName === 'TEXTAREA' || el.tagName === 'INPUT';
    const alreadyFocused = Boolean(isEditable && realActive && (realActive === el || el.contains(realActive)));
    const r = el.getBoundingClientRect();
    if (r.width <= 1 || r.height <= 1) return { alreadyFocused, visible: false };
    const isInput = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
    const raw = isInput ? (el.value || '') : ((el as HTMLElement).innerText || '').replace(/[\r\n\u200b\ufeff\s]+/g, '');
    const nonEmpty = raw.length > 0;
    const [across, down] = arg.drawn ?? [Math.random(), Math.random()];
    let x = r.left + r.width / 2 + (across * 2 - 1) * Math.min(arg.stray, r.width * 0.15);
    let y = r.top + r.height / 2 + (down * 2 - 1) * Math.min(arg.stray, r.height * 0.15);
    if (!arg.clear && nonEmpty && arg.caret === 'end') {
      if ((el as HTMLElement).isContentEditable) {
        try {
          const range = document.createRange();
          range.selectNodeContents(el);
          range.collapse(false);
          const cr = range.getBoundingClientRect();
          if (cr.height > 0 && cr.left >= r.left && cr.right <= r.right && cr.top >= r.top && cr.bottom <= r.bottom) {
            x = Math.min(r.right - 6, Math.max(r.left + 6, cr.right + 4));
            y = Math.min(r.bottom - 4, Math.max(r.top + 4, cr.top + cr.height * 0.5));
            return { alreadyFocused, visible: true, inside: { x: x - r.left, y: y - r.top }, at: { x, y }, target: { width: r.width, height: r.height } };
          }
        } catch { /* fallback to bottom-right box */ }
      }
      x = r.left + Math.max(8, r.width - Math.min(24, r.width * 0.15));
      y = r.top + Math.max(8, r.height - Math.min(18, r.height * 0.2));
    } else if (!arg.clear && nonEmpty && arg.caret === 'start') {
      x = r.left + Math.min(16, r.width * 0.2);
      y = r.top + Math.min(16, r.height * 0.25);
    }
    return { alreadyFocused, visible: true, inside: { x: x - r.left, y: y - r.top }, at: { x, y }, target: { width: r.width, height: r.height } };
  }, { caret, clear, stray: MAX_JITTER_PX, drawn: pageSeed() === undefined ? undefined : [Math.random(), Math.random()] as const }, { timeout: timeoutMs });
}

/**
 * Bind to the live editable DOM target after clicking/focusing, with zero DOM attribute mutations (#14, #46). `frame` is
 * the document the locator or the point belongs to; `point` counts in that document's viewport.
 * Note: functions passed to `evaluate` / `evaluateHandle` intentionally avoid inner named function bindings so
 * tsx/esbuild `keepNames` never injects `__name(...)` helpers into the browser context.
 */
export async function prepareEditableSession(
  page: Page,
  options: { handle?: ElementHandle<HTMLElement>; locator?: Locator; frame?: Frame; point?: { x: number; y: number }; clear: boolean; caret?: CaretMode; timeoutMs: number }
): Promise<EditableSession> {
  if (typeof page.evaluate !== 'function' || typeof page.evaluateHandle !== 'function') return NOOP_SESSION;
  await afterClick();
  const caret: CaretMode = options.caret ?? 'end';
  const candidate = options.locator ? await options.locator.elementHandle({ timeout: Math.min(800, options.timeoutMs) }).catch(() => null) : null;
  const handle = options.handle ?? await resolveLiveEditable(options.frame ?? page, candidate, options.point);
  if (candidate && candidate !== handle) await candidate.dispose().catch(() => undefined);
  if (!handle) {
    if (options.clear) throw new Error('No editable target found. Nothing cleared or typed. Focus the field and retry.');
    return NOOP_SESSION;
  }

  const preserveInputCaret = !options.locator && !options.point && options.caret === undefined;
  const { meta, shield } = await initEditable(page, handle, options.clear, caret, preserveInputCaret);
  return {
    isContentEditable: meta.isContentEditable,
    beforeEmpty: meta.beforeEmpty,
    whole: meta.whole,
    ensureFocus: () => guardFocus(handle, caret),
    newlineKey: () => meta.isContentEditable ? chooseNewlineKey(handle) : Promise.resolve('Enter'),
    reconcile: expected => (meta.beforeEmpty || options.clear) ? reconcileText(page, handle, meta, expected) : Promise.resolve({ repaired: false }),
    watch: expected => watchElement(handle, { check: 'text', want: expected, ...(meta.beforeEmpty || options.clear ? {} : { before: meta.beforeLength }) }),
    ask: question => handle.evaluate(question).catch(() => undefined) as Promise<never>,
    lead: async install => shield ? await handle.evaluateHandle(install as never, shield).catch(() => undefined) as never : undefined,
    own: async () => (await handle.evaluateHandle(el => el).catch(() => undefined))?.asElement() ?? undefined,
    dispose: async () => {
      if (shield) {
        await shield.evaluate(s => { s.stop(); }).catch(() => undefined);
        await shield.dispose().catch(() => undefined);
      }
      await handle.dispose().catch(() => undefined);
    }
  };
}

async function resolveLiveEditable(
  page: Page | Frame,
  candidate: ElementHandle<Node> | null,
  point?: { x: number; y: number }
): Promise<ElementHandle<HTMLElement> | null> {
  const frame = await candidate?.ownerFrame();
  const jsHandle = await (frame ?? page).evaluateHandle(async ({ root, pt }: { root: Node | null; pt?: { x: number; y: number } }) => {
    const sel = '[contenteditable]:not([contenteditable="false" i]), textarea, input';
    const badTypes = ['button', 'submit', 'reset', 'image', 'checkbox', 'radio', 'file', 'range', 'color', 'hidden'];
    const deadline = performance.now() + 240;
    for (let attempt = 0; ; attempt++) {
      let active: Element | null = document.activeElement;
      while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
      const candidates: Array<Element | null> = [];
      if (root instanceof Element && root.isConnected) {
        if (active && (root === active || root.contains(active))) candidates.push(active);
        candidates.push(root, root.querySelector(sel));
      }
      candidates.push(active);
      if (pt) {
        const hit = document.elementFromPoint(pt.x, pt.y);
        if (hit) candidates.push(hit.closest(sel), hit.querySelector(sel));
      }
      for (const el of candidates) {
        if (!el || !(el instanceof HTMLElement)) continue;
        if (el.isContentEditable) return el;
        if (el.tagName === 'TEXTAREA' && !(el as HTMLTextAreaElement).disabled && !(el as HTMLTextAreaElement).readOnly) return el;
        if (el.tagName === 'INPUT') {
          const inp = el as HTMLInputElement;
          if (!inp.disabled && !inp.readOnly && !badTypes.includes((inp.type || '').toLowerCase())) return el;
        }
      }
      if (attempt > 0 && performance.now() >= deadline) return null;
      await new Promise(r => setTimeout(r, 14));
    }
  }, { root: candidate, pt: point }).catch(() => null);
  const el = jsHandle?.asElement() as ElementHandle<HTMLElement> | null;
  if (!el) await jsHandle?.dispose().catch(() => undefined);
  return el ?? null;
}

async function placeContentEditableCaret(handle: ElementHandle<HTMLElement>, mode: CaretMode | 'all'): Promise<void> {
  await handle.evaluate((el, m) => {
    const sel = window.getSelection();
    if (!sel || m === 'keep') return;
    if (m === 'all') {
      const range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
      try { document.execCommand('selectAll', false); } catch { /* ignore */ }
      document.dispatchEvent(new Event('selectionchange'));
      return;
    }
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    let firstText: Text | null = null, firstVoid: Element | null = null;
    let lastText: Text | null = null, lastEmpty: Text | null = null, lastVoid: Element | null = null, lastBr: Element | null = null;
    let lastKind: 'text' | 'empty' | 'void' | 'br' | '' = '';
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      let inVoid = false;
      for (let p = node.parentElement; p && p !== el; p = p.parentElement) {
        if (p.getAttribute('contenteditable') === 'false') { inVoid = true; break; }
      }
      if (node.nodeType === 1) {
        const elem = node as Element;
        if (elem.getAttribute('contenteditable') === 'false' && !inVoid) { if (!firstVoid && !firstText) firstVoid = elem; lastVoid = elem; lastKind = 'void'; }
        else if (elem.tagName === 'BR' && !inVoid) { lastBr = elem; lastKind = 'br'; }
      } else if (node.nodeType === 3 && !inVoid) {
        const txt = node as Text;
        if (txt.data.replace(/[\u200b\ufeff]/g, '').length > 0) { if (!firstText) firstText = txt; lastText = txt; lastKind = 'text'; }
        else { lastEmpty = txt; lastKind = 'empty'; }
      }
    }
    const range = document.createRange();
    if (m === 'start') {
      if (firstText) { range.setStart(firstText, 0); range.collapse(true); }
      else if (firstVoid) { range.setStartBefore(firstVoid); range.collapse(true); }
      else { range.selectNodeContents(el); range.collapse(true); }
    } else if (lastKind === 'text' && lastText) { range.setStart(lastText, lastText.data.length); range.collapse(true); }
    else if (lastKind === 'empty' && lastEmpty) { range.setStart(lastEmpty, lastEmpty.data.length); range.collapse(true); }
    else if (lastKind === 'void' && lastVoid) { range.setStartAfter(lastVoid); range.collapse(true); }
    else if (lastKind === 'br' && lastBr?.parentElement && lastBr.parentElement !== el) { range.setStartBefore(lastBr); range.collapse(true); }
    else if (lastText) { range.setStart(lastText, lastText.data.length); range.collapse(true); }
    else { range.selectNodeContents(el); range.collapse(false); }
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
  }, mode).catch(() => undefined);
}

async function placeCaretInDom(handle: ElementHandle<HTMLElement>, mode: CaretMode | 'all'): Promise<void> {
  const isCe = await handle.evaluate((el, m) => {
    if (!el.isConnected) return false;
    if (document.activeElement !== el && !el.contains(document.activeElement)) el.focus({ preventScroll: true });
    if (el.isContentEditable) return true;
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      try {
        if (m === 'all') el.select();
        else if (m === 'end') { const len = el.value.length; el.setSelectionRange(len, len); }
        else if (m === 'start') el.setSelectionRange(0, 0);
      } catch { /* input type may disallow selection range */ }
    }
    return false;
  }, mode).catch(() => false);
  if (isCe) await placeContentEditableCaret(handle, mode);
}

async function attachBlurShield(handle: ElementHandle<HTMLElement>): Promise<JSHandle<BlurShield> | null> {
  return await handle.evaluateHandle(el => {
    const shield: BlurShield = { stop() { el.removeEventListener('blur', handler); } };
    const handler: EventListenerObject = {
      handleEvent(event) {
        if (!el.isConnected || shield.leads?.(event as FocusEvent)) return;
        if (document.activeElement !== el && !el.contains(document.activeElement)) {
          el.focus({ preventScroll: true });
          if (el.isContentEditable) {
            const s = window.getSelection();
            if (s) {
              const r = document.createRange();
              r.selectNodeContents(el);
              r.collapse(false);
              s.removeAllRanges();
              s.addRange(r);
            }
          } else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
            try { const len = el.value.length; el.setSelectionRange(len, len); } catch { /* ignore */ }
          }
        }
      }
    };
    el.addEventListener('blur', handler);
    return shield;
  }).catch(() => null);
}

async function clearEditableContents(page: Page, handle: ElementHandle<HTMLElement>, isContentEditable: boolean): Promise<void> {
  const touch = pageInput(page) === 'touch';
  let empty = false;
  const read = () => handle.evaluate(el => el.isContentEditable ? (el.innerText ?? '') : ((el as HTMLInputElement).value ?? '')).catch(() => '');
  for (let pass = 0; pass < 3 && !empty; pass++) {
    await placeCaretInDom(handle, 'all');
    if (isContentEditable) await page.waitForTimeout(25);
    await press(page, 'Backspace');
    let left = await read();
    // A phone has no such keys.
    if (!touch && !isContentEditable && pass === 0 && left.length) {
      await pressShortcut(page, 'a');
      await press(page, 'Backspace');
      left = await read();
    }
    const remainingText = normalizeText(left, isContentEditable).trim();
    const hasChild = isContentEditable && await handle.evaluate(el => Boolean(el.querySelector('[contenteditable="false"]'))).catch(() => false);
    empty = !remainingText && !hasChild;
  }
  if (touch && !empty) throw new Error('The editor refused to clear. Check the value before typing.');
}

async function initEditable(
  page: Page,
  handle: ElementHandle<HTMLElement>,
  clear: boolean,
  caret: CaretMode,
  preserveInputCaret: boolean
): Promise<{ meta: { isContentEditable: boolean; beforeEmpty: boolean; beforeLength: number; maxLength: number; whole: boolean }; shield: JSHandle<BlurShield> | null }> {
  const shield = await attachBlurShield(handle);
  const info = await handle.evaluate((el, types) => {
    const ce = el.isContentEditable;
    const active = document.activeElement;
    const focused = active === el || el.contains(active);
    if (!focused) el.focus({ preventScroll: true });
    const maxLen = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.maxLength : -1;
    const raw = ce ? (el.innerText ?? '') : ((el as HTMLInputElement).value ?? '');
    return { isContentEditable: ce, maxLength: maxLen, text: raw, wasFocused: focused, whole: el instanceof HTMLInputElement && types.includes(el.type) };
  }, SET_TYPES).catch(() => ({ isContentEditable: false, maxLength: -1, text: '', wasFocused: false, whole: false }));
  const { isContentEditable, maxLength, whole } = info;
  if (whole) return { meta: { isContentEditable, maxLength, whole, beforeEmpty: true, beforeLength: 0 }, shield };

  if (clear) {
    const populated = info.isContentEditable
      ? normalizeText(info.text, true).length > 0 || await handle.evaluate(el => Boolean(el.querySelector('[contenteditable="false"], img')))
      : info.text.length > 0;
    if (populated) {
      await noteSending();
      await clearEditableContents(page, handle, info.isContentEditable);
    }
    return { meta: { isContentEditable, maxLength, whole, beforeEmpty: true, beforeLength: 0 }, shield };
  }
  const applyCaret = info.isContentEditable || !preserveInputCaret || !info.wasFocused;
  if (applyCaret && caret !== 'keep') {
    await placeCaretInDom(handle, caret);
    if (info.isContentEditable) await page.waitForTimeout(25);
  }
  const clean = normalizeText(info.text, info.isContentEditable).trim();
  return { meta: { isContentEditable, maxLength, whole, beforeEmpty: clean.length === 0, beforeLength: clean.length }, shield };
}

async function guardFocus(handle: ElementHandle<HTMLElement>, caret: CaretMode): Promise<void> {
  const needPlace = await handle.evaluate((el, mode) => {
    if (!el.isConnected) return false;
    const active = document.activeElement;
    const focused = active === el || el.contains(active);
    if (!focused) el.focus({ preventScroll: true });
    if (el.isContentEditable) {
      const sel = window.getSelection();
      const atStart = sel && sel.isCollapsed && sel.anchorNode === el && sel.anchorOffset === 0 && (el.innerText || '').trim().length > 0;
      return !focused || (mode === 'end' && Boolean(atStart));
    }
    if (!focused && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) {
      try {
        const pos = mode === 'start' ? 0 : el.value.length;
        if (mode !== 'keep') el.setSelectionRange(pos, pos);
      } catch { /* ignore */ }
    }
    return false;
  }, caret).catch(() => false);
  if (needPlace && caret !== 'keep') await placeCaretInDom(handle, caret);
}

async function chooseNewlineKey(handle: ElementHandle<HTMLElement>): Promise<'Enter' | 'Shift+Enter'> {
  return await handle.evaluate(CHOICE_IS_OPEN).then(open => open ? 'Shift+Enter' as const : 'Enter' as const, () => 'Enter' as const);
}

/** Whether Enter would pick from a list of suggestions, which may be in an open shadow root (#164). */
const CHOICE_IS_OPEN = compiled<[Element], boolean>(`el => {${DEEP_DOM_SOURCE}
    const laidOut = n => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    for (const node of [el, closestDeep(el, '[role="combobox"], [aria-expanded="true"]')]) {
      if (!node) continue;
      if (node.getAttribute('aria-activedescendant')) return true;
      if (node.getAttribute('aria-expanded') !== 'true') continue;
      const id = node.getAttribute('aria-controls') || node.getAttribute('aria-owns'), popup = id && byId(node, id);
      if (!popup || laidOut(popup)) return true;
    }
    const options = deepAll(document, n => n.matches('[role="option"]'));
    return deepAll(document, n => n.matches('[role="listbox"]')).some(list => laidOut(list) && options.some(option => inside(list, option)));
  }`);

/** How long a control may take to show what was typed before it counts as missing. Formatting and search boxes set their value back late. */
const SETTLE_MS = 400;
const breaksIn = (text: string) => text.split('\n').length - 1;

/**
 * Enter text again of which the control kept only a part. That repeats an input, so it is done only when the page cannot
 * have acted on the first one: a line break that is not in the text was no line break. It sent the message, chose the
 * suggestion or submitted the form, and entering all of it again would do that a second time.
 */
async function reconcileText(
  page: Page,
  handle: ElementHandle<HTMLElement>,
  meta: { isContentEditable: boolean; maxLength: number },
  expected: string
): Promise<{ repaired: boolean; previousLength?: number }> {
  if (!expected) return { repaired: false };
  const want = normalizeText(expected, false);
  if (meta.maxLength > 0 && want.length > meta.maxLength) return { repaired: false };
  const read = async () => normalizeText(await handle.evaluate(el => el.isContentEditable ? (el.innerText ?? '') : ((el as HTMLInputElement).value ?? '')).catch(() => want), meta.isContentEditable && !want.endsWith('\n'));
  let actual = await read();
  const missing = () => actual !== want && actual.length < want.length;
  if (missing() && breaksIn(actual) < breaksIn(want)) return { repaired: false };
  for (const end = Date.now() + SETTLE_MS; missing() && Date.now() < end;) {
    await page.waitForTimeout(limitMs(50));
    actual = await read();
  }
  if (!missing() || breaksIn(actual) < breaksIn(want)) return { repaired: false };

  await noteSending();
  await placeCaretInDom(handle, 'all');
  if (meta.isContentEditable) await page.waitForTimeout(25);
  await press(page, 'Backspace');
  const lines = want.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]) await insertText(page, lines[i]);
    if (i < lines.length - 1) {
      const nlKey = meta.isContentEditable ? await chooseNewlineKey(handle) : 'Enter';
      await press(page, nlKey);
    }
  }
  return { repaired: true, previousLength: actual.length };
}
