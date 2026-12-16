import type { Page } from 'playwright-core';
import type { KeyboardContext, TypingCadenceOptions, TypingSpeedTier } from '../core/options.js';
import { WaymarkError, usage } from '../errors.js';
import type { PointerInput } from './InputActor.js';
import type { ExpectSpec } from './Expect.js';
import { hasTargetQuery, mergeTargetQuery, resolveIsolatedTarget, type TargetQuery } from './perception/isolatedTarget.js';
import { pickOpenOption } from './actions/comboboxSelect.js';
import { prepareEditableSession, type CaretMode } from './actions/editableTarget.js';

export interface TargetedActInput extends TargetQuery {
  kind: 'click' | 'fill' | 'press' | 'scroll' | 'hover' | 'paste' | 'copy' | 'select' | 'type' | 'drag';
  ref?: string;
  value?: string;
  find?: TargetQuery;
  target?: TargetQuery;
  expect?: ExpectSpec;
  caret?: CaretMode;
  speed?: TypingSpeedTier;
  typing?: Partial<TypingCadenceOptions>;
}

export interface TargetDispatchCallbacks {
  timeoutMs: number;
  pointerInvoke(input: PointerInput): Promise<void>;
  pointerMove(input: PointerInput, purpose?: 'click' | 'hover' | 'ambient'): Promise<void>;
  typeText(page: Page, text: string, context?: KeyboardContext): Promise<void>;
  noteRepaired?(): void;
  writeClipboard(text: string): void | Promise<void>;
  readClipboard(): string | Promise<string>;
}

export { hasTargetQuery };

export async function resolveDownloadTargetUrl(page: Page, input: { url?: string; ref?: string } & TargetQuery, timeoutMs: number): Promise<string> {
  if (input.url) return input.url;
  const query = mergeTargetQuery(input);
  const hit = await resolveIsolatedTarget(page, query, timeoutMs);
  if (!hit.href) {
    throw new WaymarkError('TARGET_NOT_FOUND', `Matched element (${hit.label || hit.tag}) is not a link with an href.`, { query });
  }
  return hit.href;
}

export async function dispatchTargetedAct(page: Page, input: TargetedActInput, cb: TargetDispatchCallbacks): Promise<void> {
  const query = mergeTargetQuery(input);
  const hit = await resolveIsolatedTarget(page, query, cb.timeoutMs);
  if (input.kind === 'click') { await cb.pointerInvoke({ page, x: hit.x, y: hit.y }); return; }
  if (input.kind === 'hover') { await cb.pointerMove({ page, x: hit.x, y: hit.y }, 'hover'); return; }
  if (input.kind === 'type' || input.kind === 'fill') {
    const val = input.value ?? '';
    if (hit.type === 'checkbox' || hit.type === 'radio' || hit.role === 'checkbox' || hit.role === 'radio') {
      const want = hit.type === 'radio' || hit.role === 'radio' ? true : !/^(false|0|no|off|unchecked|)$/i.test(val.trim());
      if (want !== hit.checked) await cb.pointerInvoke({ page, x: hit.x, y: hit.y });
      return;
    }
    const clear = input.kind === 'fill';
    const caret: CaretMode = input.caret ?? 'end';
    let clickPt = { x: hit.x, y: hit.y };
    let skipClick = false;
    if (!clear) {
      const state = await page.evaluate(pt => {
        const hitEl = document.elementFromPoint(pt.x, pt.y);
        const ed = hitEl ? hitEl.closest('[contenteditable="true"],[contenteditable="plaintext-only"],[role="textbox"][contenteditable],textarea,input') : null;
        let active: Element | null = document.activeElement;
        while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
        const realActive = active && active !== document.body && active !== document.documentElement ? active : null;
        const alreadyFocused = Boolean(ed && realActive && (ed === realActive || ed.contains(realActive)));
        const txt = ed instanceof HTMLInputElement || ed instanceof HTMLTextAreaElement ? ed.value : ((ed as HTMLElement | null)?.innerText || '');
        return { alreadyFocused, nonEmpty: txt.replace(/[\r\n\u200b\ufeff\s]+/g, '').length > 0 };
      }, clickPt).catch(() => ({ alreadyFocused: false, nonEmpty: false }));
      skipClick = state.alreadyFocused;
      if (!skipClick && state.nonEmpty && caret === 'end') {
        clickPt = { x: hit.box.x + Math.max(8, hit.box.width - Math.min(24, hit.box.width * 0.15)), y: hit.box.y + Math.max(8, hit.box.height - Math.min(18, hit.box.height * 0.2)) };
      }
    }
    if (!skipClick) await cb.pointerInvoke({ page, x: clickPt.x, y: clickPt.y });
    const session = await prepareEditableSession(page, { point: clickPt, clear, caret, timeoutMs: cb.timeoutMs });
    try {
      await cb.typeText(page, val, { speed: input.speed, typing: input.typing, isContentEditable: session.isContentEditable, ensureFocus: () => session.ensureFocus(), newlineKey: () => session.newlineKey() });
      const check = await session.reconcile(val);
      if (check.repaired) cb.noteRepaired?.();
    } finally { await session.dispose(); }
    return;
  }
  if (input.kind === 'paste') { await cb.pointerInvoke({ page, x: hit.x, y: hit.y }); await page.keyboard.insertText(input.value ?? await cb.readClipboard()); return; }
  if (input.kind === 'copy') { await cb.writeClipboard(hit.label); return; }
  if (input.kind === 'select') {
    if (!input.value) throw usage('select needs value when targeting by selector/text/find.');
    await cb.pointerInvoke({ page, x: hit.x, y: hit.y });
    await page.waitForTimeout(150);
    await pickOpenOption(page, input.value, { timeoutMs: cb.timeoutMs, pointerInvoke: cb.pointerInvoke, typeText: cb.typeText });
    return;
  }
  throw usage(`Target query {selector, text, find} is not supported for action kind "${input.kind}".`);
}
