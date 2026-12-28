import type { ElementHandle, Page } from 'playwright-core';
import { press } from '../../capabilities/execution/CdpExecutor.js';
import { usage } from '../../errors.js';
import { noteSending } from '../session/dispatchLog.js';

/** How the value of a field that is set as a whole is written, whatever the page's language shows. */
const FORMS: Record<string, string> = {
  date: '2026-12-31', time: '18:30', 'datetime-local': '2026-12-31T18:30', month: '2026-12', week: '2026-W53', color: '#ff8800'
};

/** The value as the browser writes it, asked of a field that is not in the page. One it does not know is refused before anything is sent. */
export async function acceptedValue(control: ElementHandle<Element>, value: string): Promise<string> {
  const { type, took, min, max, step } = await control.evaluate((el, given) => {
    const { type, min, max, step } = el as HTMLInputElement, probe = document.createElement('input');
    Object.assign(probe, { type, min, max, step });
    probe.value = given;
    return { type, min, max, step, took: probe.value };
  }, value.trim());
  // A slider takes any number for the nearest one it has, and a colour that is none is black.
  const same = type === 'range' ? value.trim() !== '' && Number(took) === Number(value) : type === 'color' ? value.trim() !== '' && (took !== '#000000' || /^(#0{3}(0{3})?|black)$/i.test(value.trim())) : Boolean(took) === Boolean(value.trim());
  if (same) return took;
  const takes = type === 'range' ? `a number from ${min || 0} to ${max || 100}${step === 'any' ? '' : ` in steps of ${step || 1}`}` : `a value such as ${FORMS[type]}`;
  // The value itself is not repeated: errors go to the ledger, which never holds what is filled in.
  throw usage(`This ${type} field takes ${takes}. What was given is not one; the field was not changed.`);
}

/** Sets the value as a person's choice does: the page gets `input` and `change` once each. */
export async function putValue(page: Page, control: ElementHandle<Element>, accepted: string, timeoutMs: number): Promise<void> {
  // A page may open the browser's picker on a click. Left open, it would take the keys that are meant for the page.
  if (await control.evaluate(el => CSS.supports('selector(:open)') && el.matches(':open')).catch(() => false)) {
    await noteSending();
    await press(page, 'Escape');
  }
  await noteSending();
  await control.fill(accepted, { timeout: timeoutMs });
}
