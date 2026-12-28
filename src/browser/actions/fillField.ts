import type { ElementHandle, Page } from 'playwright-core';
import type { PointerInput } from '../../core/options.js';
import { usage } from '../../errors.js';
import { pageInput } from '../input/device.js';
import type { FieldWant } from '../outcome/fieldCheck.js';
import { readField } from '../outcome/fieldCheck.js';
import { outcomeLogs, watchElement } from '../outcome/outcomeLog.js';
import type { FieldFacts } from '../perception/fieldKind.js';
import type { ViewportPoint } from '../session/actTypes.js';
import { noteSending } from '../session/dispatchLog.js';
import { comboboxSelect, type ComboboxDeps } from './comboboxSelect.js';
import { acceptedValue, putValue } from './setValue.js';

/** A field as the caller named it: by the ref of a snapshot, or by what a query finds. */
export interface NamedField {
  facts: FieldFacts;
  /** Where to point at it, in view. */
  point(): Promise<ViewportPoint & Pick<PointerInput, 'target'>>;
  /** A handle to the field itself, not to its label. */
  control(): Promise<ElementHandle<Element>>;
  /** Types into it with keys, after a click. */
  enterText(): Promise<void>;
}
export interface FillDeps extends ComboboxDeps { pointerMove(input: PointerInput): Promise<void> }

/** Types a tap on which gives the field the focus. On a colour it opens the browser's own window, on a slider it moves the thumb. */
const TAPPED = ['date', 'time', 'datetime-local', 'month', 'week'];
const OFF = /^(false|0|no|off|unchecked|)$/i;

/**
 * Fills a field by its kind (#270). How it was named, by ref, selector, role and name or in a script, makes no difference,
 * and neither does touch, except in how it is pointed at. `clear`: `fill`; without it (`type`), text is added to the text
 * that is there, also in a box with suggestions.
 */
export async function fillField(page: Page, field: NamedField, value: string, clear: boolean, deps: FillDeps): Promise<void> {
  const { kind, type, role, tag, checked } = field.facts;
  if (kind === 'file') throw usage('File inputs need an upload action; fill cannot set files.');
  if (kind === 'text' || kind === 'choice' && !clear && tag !== 'SELECT') return await field.enterText();
  const control = await field.control();
  try {
    if (kind === 'choice') {
      await comboboxSelect(page, control, value, deps);
      return await watchElement(control, { check: 'option', want: value });
    }
    if (kind === 'tick') {
      const want = type === 'radio' || role === 'radio' || !OFF.test(value.trim());
      if (want !== checked) await deps.pointerInvoke({ page, ...await field.point() });
      return await watchField(field, control, { check: 'checked', want });
    }
    const accepted = await acceptedValue(control, value), touch = pageInput(page) === 'touch';
    const point = await field.point();
    if (!touch) await deps.pointerMove({ page, ...point });
    else if (TAPPED.includes(type)) await deps.pointerInvoke({ page, ...point });
    await noteSending();
    await putValue(page, control, accepted, deps.timeoutMs);
    await watchField(field, control, { check: 'text', want: accepted });
  } finally { await control.dispose().catch(() => undefined); }
}

/** Has the field read when the action ends. A page that drew it anew meanwhile is asked for it once more. */
async function watchField(field: NamedField, control: ElementHandle<Element>, want: FieldWant): Promise<void> {
  const log = outcomeLogs.getStore();
  if (!log) return;
  const own = (await control.evaluateHandle(el => el).catch(() => undefined))?.asElement();
  log.watch(want, async () => {
    const read = own && await readField(own, want).catch(() => undefined);
    if (read) return read;
    const again = await field.control();
    try { return await readField(again, want); } finally { await again.dispose().catch(() => undefined); }
  }, async () => { await own?.dispose(); });
}
