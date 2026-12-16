import type { ElementHandle, JSHandle, Locator, Page } from 'playwright-core';
import { primaryModifier } from '../../platform.js';

export type CaretMode = 'end' | 'start' | 'keep';

export interface EditableSession {
  readonly isContentEditable: boolean;
  readonly beforeEmpty: boolean;
  ensureFocus(): Promise<void>;
  newlineKey(): Promise<'Enter' | 'Shift+Enter'>;
  reconcile(expected: string): Promise<{ repaired: boolean; previousLength?: number }>;
  dispose(): Promise<void>;
}

const NOOP_SESSION: EditableSession = {
  isContentEditable: false,
  beforeEmpty: false,
  ensureFocus: async () => undefined,
  newlineKey: async () => 'Enter',
  reconcile: async () => ({ repaired: false }),
  dispose: async () => undefined
};

function normalizeText(value: string, trimTrailingBrNewline = false): string {
  let clean = value.replace(/\r\n/g, '\n').replace(/\u00a0/g, ' ').replace(/\u200b|\ufeff/g, '');
  if (trimTrailingBrNewline && clean.endsWith('\n')) clean = clean.slice(0, -1);
  return clean;
}

/**
 * Inspect an editable ref before clicking it so we never center-click an already-focused or
 * multi-line non-empty editor and split existing rich-text tokens (#46).
 */
export async function inspectEditableBeforeClick(
  locator: Locator,
  caret: CaretMode,
  clear: boolean,
  timeoutMs: number
): Promise<{ alreadyFocused: boolean; visible: boolean; clickPoint?: { x: number; y: number } }> {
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
    let x = r.left + r.width * (0.35 + Math.random() * 0.3);
    let y = r.top + r.height * (0.35 + Math.random() * 0.3);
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
            return { alreadyFocused, visible: true, clickPoint: { x, y } };
          }
        } catch { /* fallback to bottom-right box */ }
      }
      x = r.left + Math.max(8, r.width - Math.min(24, r.width * 0.15));
      y = r.top + Math.max(8, r.height - Math.min(18, r.height * 0.2));
    } else if (!arg.clear && nonEmpty && arg.caret === 'start') {
      x = r.left + Math.min(16, r.width * 0.2);
      y = r.top + Math.min(16, r.height * 0.25);
    }
    return { alreadyFocused, visible: true, clickPoint: { x, y } };
  }, { caret, clear }, { timeout: timeoutMs });
}

/**
 * Bind to the live editable DOM target after clicking/focusing, with zero DOM attribute mutations (#14, #46).
 * Note: functions passed to `evaluate` / `evaluateHandle` intentionally avoid inner named function bindings so
 * tsx/esbuild `keepNames` never injects `__name(...)` helpers into the browser context.
 */
export async function prepareEditableSession(
  page: Page,
  options: { locator?: Locator; point?: { x: number; y: number }; clear: boolean; caret?: CaretMode; timeoutMs: number }
): Promise<EditableSession> {
  if (typeof page.evaluate !== 'function' || typeof page.evaluateHandle !== 'function') return NOOP_SESSION;
  const caret: CaretMode = options.caret ?? 'end';
  const candidate = options.locator ? await options.locator.elementHandle({ timeout: Math.min(800, options.timeoutMs) }).catch(() => null) : null;
  const handle = await resolveLiveEditable(page, candidate, options.point);
  if (candidate && candidate !== handle) await candidate.dispose().catch(() => undefined);
  if (!handle) {
    if (options.clear) { await page.keyboard.press(`${primaryModifier()}+a`); await page.keyboard.press('Backspace'); }
    return NOOP_SESSION;
  }

  const preserveInputCaret = !options.locator && !options.point && options.caret === undefined;
  const { meta, shield } = await initEditable(page, handle, options.clear, caret, preserveInputCaret);
  return {
    isContentEditable: meta.isContentEditable,
    beforeEmpty: meta.beforeEmpty,
    ensureFocus: () => guardFocus(handle, caret),
    newlineKey: () => meta.isContentEditable ? chooseNewlineKey(handle) : Promise.resolve('Enter'),
    reconcile: expected => (meta.beforeEmpty || options.clear) ? reconcileText(page, handle, meta, expected) : Promise.resolve({ repaired: false }),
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
  page: Page,
  candidate: ElementHandle<Node> | null,
  point?: { x: number; y: number }
): Promise<ElementHandle<HTMLElement> | null> {
  const jsHandle = await page.evaluateHandle(async ({ root, pt }: { root: Node | null; pt?: { x: number; y: number } }) => {
    const sel = '[contenteditable="true"], [contenteditable="plaintext-only"], [role="textbox"][contenteditable], textarea, input';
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

async function attachBlurShield(handle: ElementHandle<HTMLElement>): Promise<JSHandle<{ stop(): void }> | null> {
  return await handle.evaluateHandle(el => {
    const handler: EventListenerObject = {
      handleEvent() {
        if (!el.isConnected) return;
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
    return { stop() { el.removeEventListener('blur', handler); } };
  }).catch(() => null);
}

async function clearEditableContents(page: Page, handle: ElementHandle<HTMLElement>, isContentEditable: boolean): Promise<void> {
  for (let pass = 0; pass < 3; pass++) {
    await placeCaretInDom(handle, 'all');
    if (isContentEditable) await page.waitForTimeout(25);
    await page.keyboard.press('Backspace');
    if (!isContentEditable && pass === 0) {
      const rem = await handle.evaluate(el => (el as HTMLInputElement).value ?? '').catch(() => '');
      if (rem.length) {
        await page.keyboard.press(`${primaryModifier()}+a`);
        await page.keyboard.press('Backspace');
      }
    }
    const left = await handle.evaluate(el => el.isContentEditable ? (el.innerText ?? '') : ((el as HTMLInputElement).value ?? '')).catch(() => '');
    const remainingText = normalizeText(left, isContentEditable).trim();
    const hasChild = isContentEditable && await handle.evaluate(el => Boolean(el.querySelector('[contenteditable="false"]'))).catch(() => false);
    if (!remainingText && !hasChild) break;
  }
}

async function initEditable(
  page: Page,
  handle: ElementHandle<HTMLElement>,
  clear: boolean,
  caret: CaretMode,
  preserveInputCaret: boolean
): Promise<{ meta: { isContentEditable: boolean; beforeEmpty: boolean; maxLength: number }; shield: JSHandle<{ stop(): void }> | null }> {
  const shield = await attachBlurShield(handle);
  const info = await handle.evaluate(el => {
    const ce = el.isContentEditable;
    const active = document.activeElement;
    const focused = active === el || el.contains(active);
    if (!focused) el.focus({ preventScroll: true });
    const maxLen = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.maxLength : -1;
    const raw = ce ? (el.innerText ?? '') : ((el as HTMLInputElement).value ?? '');
    return { isContentEditable: ce, maxLength: maxLen, text: raw, wasFocused: focused };
  }).catch(() => ({ isContentEditable: false, maxLength: -1, text: '', wasFocused: false }));

  if (clear) {
    await clearEditableContents(page, handle, info.isContentEditable);
    return { meta: { isContentEditable: info.isContentEditable, beforeEmpty: true, maxLength: info.maxLength }, shield };
  }
  const applyCaret = info.isContentEditable || !preserveInputCaret || !info.wasFocused;
  if (applyCaret && caret !== 'keep') {
    await placeCaretInDom(handle, caret);
    if (info.isContentEditable) await page.waitForTimeout(25);
  }
  const clean = normalizeText(info.text, info.isContentEditable).trim();
  return { meta: { isContentEditable: info.isContentEditable, beforeEmpty: clean.length === 0, maxLength: info.maxLength }, shield };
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
  return await handle.evaluate(el => {
    const parent = el.closest('[role="combobox"], [aria-expanded="true"]');
    for (const node of [el, parent]) {
      if (!node) continue;
      if (node.getAttribute('aria-activedescendant')) return 'Shift+Enter' as const;
      if (node.getAttribute('aria-expanded') === 'true') {
        const id = node.getAttribute('aria-controls') || node.getAttribute('aria-owns');
        if (!id) return 'Shift+Enter' as const;
        const popup = document.getElementById(id);
        if (!popup) return 'Shift+Enter' as const;
        const r = popup.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) return 'Shift+Enter' as const;
      }
    }
    for (const lb of Array.from(document.querySelectorAll('[role="listbox"]'))) {
      const r = lb.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && lb.querySelector('[role="option"]')) return 'Shift+Enter' as const;
    }
    return 'Enter' as const;
  }).catch(() => 'Enter');
}

async function reconcileText(
  page: Page,
  handle: ElementHandle<HTMLElement>,
  meta: { isContentEditable: boolean; maxLength: number },
  expected: string
): Promise<{ repaired: boolean; previousLength?: number }> {
  if (!expected) return { repaired: false };
  const want = normalizeText(expected, false);
  if (meta.maxLength > 0 && want.length > meta.maxLength) return { repaired: false };
  const raw = await handle.evaluate(el => el.isContentEditable ? (el.innerText ?? '') : ((el as HTMLInputElement).value ?? '')).catch(() => want);
  const actual = normalizeText(raw, meta.isContentEditable && !want.endsWith('\n'));
  if (actual === want || actual.length >= want.length) return { repaired: false };

  await placeCaretInDom(handle, 'all');
  if (meta.isContentEditable) await page.waitForTimeout(25);
  await page.keyboard.press('Backspace');
  const lines = want.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]) await page.keyboard.insertText(lines[i]);
    if (i < lines.length - 1) {
      const nlKey = meta.isContentEditable ? await chooseNewlineKey(handle) : 'Enter';
      await page.keyboard.press(nlKey);
    }
  }
  return { repaired: true, previousLength: actual.length };
}
