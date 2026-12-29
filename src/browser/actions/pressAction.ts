import { enterText, press, pressShortcut, insertText } from '../../capabilities/execution/CdpExecutor.js';
import type { ElementHandle, Locator, Page } from 'playwright-core';
import { usage, WaymarkError } from '../../errors.js';
import { pageInput } from '../input/device.js';
import { compiled } from '../perception/aimPoint.js';
import { DEEP_DOM_SOURCE, DEEP_TEXT_SOURCE } from '../perception/deepDom.js';
import { FOCUSED_SOURCE, TAKES_TEXT_SOURCE } from '../perception/fieldKind.js';
import { resolveIsolatedTarget, type TargetQuery } from '../perception/isolatedTarget.js';
import { CONTROL_SOURCE } from '../perception/targetPool.js';
import { noteSending } from '../session/dispatchLog.js';
import { prepareEditableSession, type CaretMode } from './editableTarget.js';
import { elementOfQuery } from './queryLocator.js';

export interface PressActionOptions {
  locator?: Locator;
  targetQuery?: TargetQuery;
  caret?: CaretMode;
  timeoutMs: number;
  assertTypingTarget: (page: Page) => Promise<void>;
  countKeystroke?: () => void;
}

const MOD_ALIASES: Record<string, string> = {
  ctrl: 'Control', control: 'Control', cmd: 'Meta', command: 'Meta', meta: 'Meta',
  opt: 'Alt', option: 'Alt', alt: 'Alt', shift: 'Shift', controlormeta: 'ControlOrMeta'
};

/** The main modifier, whichever it is. */
const MAIN = 'ControlOrMeta+';

/** Keys that activate the focused control, and so can open a file picker. */
export function canPressOpenPicker(key: string): boolean {
  return key === ' ' || ['Enter', 'NumpadEnter', 'Space'].includes(key.split('+').pop()!);
}

/**
 * Normalize keyboard modifier chords: map aliases and lowercase trailing `[A-Z]` when Shift is absent
 * so `'Control+A'` dispatches physical lowercase `'a'` matching Slate/ProseMirror `is-hotkey` bindings (#46).
 */
export function normalizeKeyChord(rawKey: string): { chord: string; isSelectAll: boolean } {
  const parts = rawKey.split('+');
  if (parts.length < 2) return { chord: rawKey, isSelectAll: false };
  const mods = parts.slice(0, -1).map(m => MOD_ALIASES[m.toLowerCase()] ?? m);
  const tail = parts[parts.length - 1];
  const hasShift = mods.includes('Shift');
  const normTail = !hasShift && /^[A-Z]$/.test(tail) ? tail.toLowerCase() : tail;
  const hasPrimary = mods.some(m => m === 'Control' || m === 'Meta' || m === 'ControlOrMeta');
  return { chord: [...mods, normTail].join('+'), isSelectAll: !hasShift && hasPrimary && normTail === 'a' };
}

type FocusTook = 'field' | 'own' | 'around' | 'none' | 'kept';
/**
 * Gives the focus to the control that `el` is or is a piece of, or whose label it is; else, as a click there would, to the
 * nearest thing around it that takes the focus, or to nothing. A key goes to whatever has the focus, so a field that had
 * it before must not keep it. `field`: a text goes in there. `kept`: the page has given the focus back to somebody else.
 */
const FOCUS_ON = compiled<[Element, boolean], FocusTook>(`(el, presses) => {${DEEP_DOM_SOURCE}${DEEP_TEXT_SOURCE}${CONTROL_SOURCE}${FOCUSED_SOURCE}${TAKES_TEXT_SOURCE}
    const give = n => { if (n && n.focus && focused() !== n) n.focus({ preventScroll: true }); return focused(); };
    const label = closestDeep(el, 'label');
    for (const n of [el, label && label.control, controlOf(el)]) {
      const now = n && give(n);
      if (now && inside(n, now)) return takesText(now) ? 'field' : 'own';
    }
    // Enter or Space would press something else, so the focus stays where it is.
    if (presses) return 'none';
    for (let n = composedParent(el); n && n !== document.body && n !== document.documentElement; n = composedParent(n)) if (give(n) === n) return 'around';
    const left = focused();
    if (left) left.blur(); else window.focus();
    return focused() ? 'kept' : 'none';
  }`);

/** The focus goes to what is named, and the caret of a field to where it is wanted. */
async function focusPressTarget(page: Page, key: string, options: PressActionOptions): Promise<void> {
  const { locator, targetQuery: query, timeoutMs, caret = 'end' } = options;
  if (!locator && !query) return;
  // Says what is wrong with a query that names nothing, or several things.
  if (query && !locator) await resolveIsolatedTarget(page, query, timeoutMs);
  const target = locator ? await locator.elementHandle({ timeout: timeoutMs }) : await elementOfQuery(page, query!, '(el => el)');
  if (!target) throw new WaymarkError('TARGET_NOT_FOUND', 'The target went away before the key was pressed. Nothing was sent; take a fresh snapshot.');
  try {
    const took = await (target as ElementHandle<Element>).evaluate(FOCUS_ON, canPressOpenPicker(key));
    if (took === 'field') {
      const session = await prepareEditableSession(page, { target: target as ElementHandle<Element>, clear: false, caret, timeoutMs });
      return await session.dispose();
    }
    if (took === 'kept') throw usage(`The page keeps the focus on another field, where ${key} would go. Nothing was pressed.`);
    if (took !== 'own' && canPressOpenPicker(key)) throw usage(`This element takes no focus, so ${key} cannot reach it. Nothing was pressed. Click it instead.`, { kind: 'click', ref: 'e12' });
  } finally { await target.dispose().catch(() => undefined); }
}

async function isNonBodyFocused(page: Page): Promise<boolean> {
  return await page.evaluate(() => {
    let el: Element | null = document.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    return Boolean(el && el !== document.body && el !== document.documentElement);
  }).catch(() => true);
}

async function pressSingleAsciiChar(page: Page, key: string, options: PressActionOptions): Promise<void> {
  if (await isNonBodyFocused(page)) {
    await noteSending();
    try { await press(page, key); } catch {
      await options.assertTypingTarget(page);
      await insertText(page, key);
    }
    options.countKeystroke?.();
    return;
  }
  const tracker = await page.evaluateHandle(() => {
    const state = {
      prevented: false, mutated: false, beforeUrl: location.href,
      hadEditable: Boolean(document.querySelector('input:not([type="hidden"]),textarea,[contenteditable="true"],[contenteditable="plaintext-only"],[role="textbox"]'))
    };
    const listener: EventListenerObject = { handleEvent(e: Event) { if (e.defaultPrevented) state.prevented = true; } };
    const obs = new MutationObserver(() => { state.mutated = true; });
    window.addEventListener('keydown', listener);
    window.addEventListener('keypress', listener);
    if (document.body) obs.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
    return {
      finish() {
        window.removeEventListener('keydown', listener);
        window.removeEventListener('keypress', listener);
        obs.disconnect();
        const active = document.activeElement;
        const focusMoved = Boolean(active && active !== document.body && active !== document.documentElement);
        return { ...state, focusMoved, urlChanged: location.href !== state.beforeUrl };
      }
    };
  }).catch(() => null);
  await noteSending();
  await press(page, key);
  await page.waitForTimeout(20);
  const outcome = tracker ? await tracker.evaluate(t => t.finish()).catch(() => null) : null;
  await tracker?.dispose().catch(() => undefined);
  if (outcome && outcome.hadEditable && !outcome.prevented && !outcome.mutated && !outcome.focusMoved && !outcome.urlChanged) {
    throw usage(`Nothing was focused to receive "${key}", and the page did not handle it as a shortcut. Pass ref (e.g. {"kind": "press", "ref": "e1", "key": "${key}"}) or use kind "type".`, {
      kind: 'press', ref: 'e1', key
    });
  }
  options.countKeystroke?.();
}

async function ensureSelectAllIfCollapsed(page: Page, chord: string): Promise<void> {
  const needsFallback = async () => await page.evaluate(() => {
    let el: Element | null = document.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    if (!(el instanceof HTMLElement)) return false;
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      return el.value.length > 0 && el.selectionStart === el.selectionEnd;
    }
    if (!el.isContentEditable) return false;
    const text = (el.innerText || '').replace(/[\r\n\u200b\ufeff\s]+/g, '');
    if (!text.length && !el.querySelector('[contenteditable="false"]')) return false;
    const sel = window.getSelection();
    return !sel || sel.isCollapsed;
  }).catch(() => false);

  await page.waitForTimeout(15);
  if (!await needsFallback()) return;
  const alt = chord.startsWith('Control+') ? chord.replace(/^Control\+/, 'Meta+') : chord.startsWith('Meta+') ? chord.replace(/^Meta\+/, 'Control+') : undefined;
  if (alt) {
    await press(page, alt);
    await page.waitForTimeout(15);
    if (!await needsFallback()) return;
  }
  await page.evaluate(() => {
    let el: Element | null = document.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) { try { el.select(); } catch {} return; }
    if (el instanceof HTMLElement && el.isContentEditable) {
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      try { document.execCommand('selectAll', false); } catch {}
      document.dispatchEvent(new Event('selectionchange'));
    }
  }).catch(() => undefined);
}

/**
 * Execute `act` `kind: "press"` with optional target focusing, non-ASCII Unicode fallback,
 * unfocused silent-noop guard, and cross-OS / Slate SelectAll normalization (#46).
 */
export async function executePressAction(page: Page, key: string, options: PressActionOptions): Promise<void> {
  if (pageInput(page) === 'touch' && key.length > 1 && key.includes('+')) {
    throw usage('Keyboard shortcuts are unavailable on touch. Tap a control or use text entry.');
  }
  await focusPressTarget(page, key, options);
  const chars = [...key];
  if (chars.length === 1 && key.codePointAt(0)! > 0x7f) {
    try { await options.assertTypingTarget(page); } catch (err) {
      throw usage(err instanceof Error ? err.message : String(err), { kind: 'type', ref: 'e1', value: key });
    }
    await noteSending();
    await enterText(page, key);
    options.countKeystroke?.();
    return;
  }
  if (chars.length === 1 && key !== ' ') {
    await pressSingleAsciiChar(page, key, options);
    return;
  }
  const { chord, isSelectAll } = normalizeKeyChord(key);
  if (chars.length > 1 && !/^([A-Z][A-Za-z0-9]*|F\d+)(\+([A-Z][A-Za-z0-9]*|.))*$/.test(chord)) {
    throw usage('press takes a key name such as Enter, Tab, ArrowDown or ControlOrMeta+A; to enter text use kind "type" or "fill"', {
      kind: 'press', key: 'Enter'
    });
  }
  await noteSending();
  await (chord.startsWith(MAIN) ? pressShortcut(page, chord.slice(MAIN.length)) : press(page, chord));
  if (isSelectAll) await ensureSelectAllIfCollapsed(page, chord);
}
