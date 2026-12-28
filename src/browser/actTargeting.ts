import { insertText } from '../capabilities/execution/CdpExecutor.js';
import { watchElement } from './outcome/outcomeLog.js';
import type { Page } from 'playwright-core';
import type { KeyboardContext, PointerButton, TypingCadenceOptions, TypingSpeedTier } from '../core/options.js';
import { WaymarkError, usage } from '../errors.js';
import type { PointerInput } from './InputActor.js';
import type { ExpectSpec } from './Expect.js';
import type { Point } from './perception/aimPoint.js';
import { hasTargetQuery, mergeTargetQuery, resolveIsolatedTarget, type IsolatedTargetMatch, type TargetQuery } from './perception/isolatedTarget.js';
import { comboboxSelect } from './actions/comboboxSelect.js';
import { prepareEditableSession, type CaretMode } from './actions/editableTarget.js';
import { typeIntoFields } from './actions/enterText.js';
import { clearOfKeyboard } from './input/phoneKeyboard.js';
import { fillField } from './actions/fillField.js';
import { choiceControlOf, fieldOfQuery } from './actions/queryLocator.js';
import { noteSending } from './session/dispatchLog.js';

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
  offset?: Point;
  button?: PointerButton;
}

export interface TargetDispatchCallbacks {
  timeoutMs: number;
  pointerInvoke(input: PointerInput): Promise<void>;
  pointerMove(input: PointerInput, purpose?: 'click' | 'hover' | 'ambient'): Promise<void>;
  typeText(page: Page, text: string, context?: KeyboardContext): Promise<void>;
  /** Runs when the point is known and in view, before the pointer goes there. */
  beforePointer?(): Promise<void>;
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
  const hit = await clearOfKeyboard(page, () => resolveIsolatedTarget(page, query, cb.timeoutMs, { offset: input.offset }));
  const aimed = { x: hit.x, y: hit.y, target: { width: hit.box.width, height: hit.box.height } };
  if (input.kind === 'click' || input.kind === 'hover') await cb.beforePointer?.();
  if (input.kind === 'click') { await cb.pointerInvoke({ page, ...aimed, ...(input.button === 'right' ? { button: input.button } : {}) }); return; }
  if (input.kind === 'hover') { await cb.pointerMove({ page, ...aimed }, 'hover'); return; }
  if (input.kind === 'type' || input.kind === 'fill') {
    const clear = input.kind === 'fill', value = input.value ?? '';
    await fillField(page, { facts: hit.field, point: async () => aimed, control: () => fieldOfQuery(page, query), enterText: () => typeAt(page, input, hit, value, clear, cb) }, value, clear, cb);
    return;
  }
  if (input.kind === 'paste') { await cb.pointerInvoke({ page, ...aimed }); const text = input.value ?? await cb.readClipboard(); await noteSending(); await insertText(page, text); return; }
  if (input.kind === 'copy') { await cb.writeClipboard(hit.label); return; }
  if (input.kind === 'select') {
    if (!input.value) throw usage('select needs value when targeting by selector/text/find.');
    const control = await choiceControlOf(page, query);
    try { await comboboxSelect(page, control, input.value, { timeoutMs: cb.timeoutMs, pointerInvoke: cb.pointerInvoke, typeText: cb.typeText }); await watchElement(control, { check: 'option', want: input.value }); }
    finally { await control.dispose().catch(() => undefined); }
    return;
  }
  throw usage(`Target query {selector, text, find} is not supported for action kind "${input.kind}".`);
}

/** Types a text into what a query found: a click, the caret where it is wanted, the keys, and a look at what came of it. */
async function typeAt(page: Page, input: TargetedActInput, hit: IsolatedTargetMatch, value: string, clear: boolean, cb: TargetDispatchCallbacks): Promise<void> {
  const caret: CaretMode = input.caret ?? 'end';
  const { frame } = hit.own;
  let clickPt = { x: hit.x, y: hit.y }, inside = { x: hit.own.x, y: hit.own.y };
  let skipClick = false;
  if (!clear) {
    const state = await frame.evaluate(pt => {
      const hitEl = document.elementFromPoint(pt.x, pt.y);
      const ed = hitEl ? hitEl.closest('[contenteditable]:not([contenteditable="false" i]),textarea,input') : null;
      let active: Element | null = document.activeElement;
      while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
      const realActive = active && active !== document.body && active !== document.documentElement ? active : null;
      const alreadyFocused = Boolean(ed && realActive && (ed === realActive || ed.contains(realActive)));
      const txt = ed instanceof HTMLInputElement || ed instanceof HTMLTextAreaElement ? ed.value : ((ed as HTMLElement | null)?.innerText || '');
      return { alreadyFocused, nonEmpty: txt.replace(/[\r\n\u200b\ufeff\s]+/g, '').length > 0 };
    }, inside).catch(() => ({ alreadyFocused: false, nonEmpty: false }));
    skipClick = state.alreadyFocused;
    if (!skipClick && state.nonEmpty && caret === 'end') {
      clickPt = { x: hit.box.x + Math.max(8, hit.box.width - Math.min(24, hit.box.width * 0.15)), y: hit.box.y + Math.max(8, hit.box.height - Math.min(18, hit.box.height * 0.2)) };
      inside = { x: inside.x + clickPt.x - hit.x, y: inside.y + clickPt.y - hit.y };
    }
  }
  if (!skipClick) await cb.pointerInvoke({ page, target: { width: hit.box.width, height: hit.box.height }, ...clickPt, instant: input.speed === 'instant' });
  const session = await prepareEditableSession(page, { frame, point: inside, clear, caret, timeoutMs: cb.timeoutMs });
  try {
    const check = await typeIntoFields(page, session, value, cb.timeoutMs, (text, field) => cb.typeText(page, text, { speed: input.speed, typing: input.typing, ...field }));
    if (check.repaired) cb.noteRepaired?.();
  } finally { await session.dispose(); }
}
