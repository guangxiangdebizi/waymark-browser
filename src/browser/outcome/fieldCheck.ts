import type { ElementHandle } from 'playwright-core';
import { compiled } from '../perception/aimPoint.js';
import { ACCESSIBLE_NAME_SOURCE, SECRET_FIELD_SOURCE } from '../perception/captureScript.js';
import { DEEP_DOM_SOURCE } from '../perception/deepDom.js';

/**
 * Whether a control holds what an action was asked to put there (#183). The page's own state is the evidence: that keys
 * and clicks were sent says nothing about what a site did with them.
 */
export type FieldWant =
  /** The whole value (fill), or text added to what was there (`before`: how long that was). */
  | { check: 'text'; want: string; before?: number }
  | { check: 'checked'; want: boolean }
  | { check: 'option'; want: string };

/** What was read. A secret field is compared inside the page and its value never leaves it. */
export interface FieldReading { secret?: boolean; same?: boolean; length?: number; value?: string; checked?: boolean; options?: string[]; native?: boolean }

export type FieldVerdict = 'verified' | 'reformatted' | 'failed' | 'unproven';
export interface FieldResult { verdict: FieldVerdict; check: FieldWant['check']; expected?: string; actual?: string; reason?: 'empty' | 'cut' | 'different' }

const SHOWN = 60;
const shown = (text: string) => text.length > SHOWN ? `${text.slice(0, SHOWN)}… (${text.length} characters)` : text;
const plain = (text: string) => text.replace(/\r\n/g, '\n').replace(/\u00a0/g, ' ').replace(/[\u200b\ufeff]/g, '').replace(/\n$/, '');
const bare = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
/** "1,234.50" and "¥1234.5" are one amount. Only for text that is a number apart from its unit and separators. */
function amount(text: string): number | undefined {
  const digits = text.normalize('NFKC').replace(/[\s,_\p{Sc}%]/gu, '');
  return /^[+-]?\d+(\.\d+)?$/.test(digits) ? Number(digits) : undefined;
}

function sameButForFormat(actual: string, want: string): boolean {
  if (!bare(want)) return false;
  // Signs and decimal points carry meaning in a number: "-5" is not "5", and "1.50" is not "150".
  const [a, b] = [amount(actual), amount(want)];
  if (a !== undefined && b !== undefined && !/^0|\d{7}/.test(want.trim())) return a === b;
  if (bare(actual) === bare(want)) return true;
  // A date in another order has the same parts; a telephone number may get its country code.
  const parts = (text: string) => (text.match(/\d+/g) ?? []).map(Number).sort((x, y) => x - y).join();
  if (/^\d+([-/. ]\d+){2}$/.test(want.trim()) && /^\D*\d+(\D+\d+){2}\D*$/.test(actual) && parts(actual) === parts(want)) return true;
  const digits = actual.replace(/\D/g, '');
  return /^\d{7,15}$/.test(want.trim()) && /^[+\d\s().-]+$/.test(actual) && digits.endsWith(want.trim()) && digits.length - want.trim().length <= 3;
}

/** Runs in the page. What counts as a secret is what a snapshot hides as well. */
export const READ_FIELD_SOURCE = `(el, arg) => {
    if (!el.isConnected) return undefined;
    ${DEEP_DOM_SOURCE}
    ${ACCESSIBLE_NAME_SOURCE}${SECRET_FIELD_SOURCE}
    const role = el.getAttribute('role');
    if (arg.check === 'checked') return { checked: 'checked' in el ? Boolean(el.checked) : el.getAttribute('aria-checked') === 'true' };
    if (el instanceof HTMLSelectElement) {
      const chosen = el.selectedOptions[0];
      return { native: true, options: chosen ? [chosen.label, chosen.text, chosen.value] : [] };
    }
    const value = el.isContentEditable || !('value' in el) ? el.innerText ?? '' : String(el.value ?? '');
    if (arg.check === 'option') return { native: false, options: [value, ...(role === 'combobox' && !('value' in el) ? [el.textContent ?? ''] : [])] };
    const masked = !['', 'none'].includes(getComputedStyle(el).webkitTextSecurity || '') || el.type === 'password';
    if (!masked && !secretField(el)) return { value };
    // A number that the page sets in groups is the same number. A password is the same only to the letter.
    const bare = text => masked ? text : text.normalize('NFKC').toLowerCase().replace(/[^\\p{L}\\p{N}]+/gu, '') || text;
    const want = String(arg.want), same = arg.before === undefined ? bare(value) === bare(want) : value.length >= arg.before + want.length && bare(value).includes(bare(want));
    return { secret: true, same, length: value.length };
  }`;
const READ_FIELD = compiled<[Element, FieldWant], FieldReading | undefined>(READ_FIELD_SOURCE);

/** Reads one control. */
export async function readField(handle: ElementHandle, want: FieldWant): Promise<FieldReading | undefined> {
  return await (handle as ElementHandle<Element>).evaluate(READ_FIELD, want);
}

function judgeText(want: string, before: number | undefined, got: FieldReading): FieldResult {
  if (got.secret) {
    return got.same ? { verdict: 'verified', check: 'text' }
      : { verdict: 'failed', check: 'text', reason: got.length ? 'different' : 'empty', expected: `${want.length} characters`, actual: `${got.length ?? 0} characters` };
  }
  const asked = plain(want), actual = plain(got.value ?? '');
  // A line break often sends what was typed, and the box is empty again: that is not a field that refused its text.
  if (!actual && /\n/.test(want)) return { verdict: 'unproven', check: 'text' };
  const lines = actual.includes('\n') ? asked : asked.replace(/\n+/g, '');
  const holds = before === undefined ? actual === asked || actual === lines : actual.length >= before + lines.length && (actual.includes(asked) || actual.includes(lines));
  if (holds) return { verdict: 'verified', check: 'text' };
  if (before === undefined && sameButForFormat(actual, asked)) return { verdict: 'reformatted', check: 'text', expected: shown(asked), actual: shown(actual) };
  const reason = !actual ? 'empty' : before === undefined && asked.startsWith(actual) ? 'cut' : 'different';
  return { verdict: 'failed', check: 'text', reason, expected: shown(asked), actual: shown(actual) };
}

export function judgeField(wanted: FieldWant, got: FieldReading | undefined): FieldResult {
  const { check } = wanted;
  if (!got) return { verdict: 'unproven', check };
  if (wanted.check === 'checked') {
    return got.checked === wanted.want ? { verdict: 'verified', check } : { verdict: 'failed', check, reason: 'different', expected: String(wanted.want), actual: String(Boolean(got.checked)) };
  }
  if (wanted.check === 'text') return judgeText(wanted.want, wanted.before, got);
  const low = wanted.want.trim().toLowerCase(), options = (got.options ?? []).map(text => plain(text).trim());
  if (low && options.some(text => text.toLowerCase().includes(low)) || !low && options.includes('')) return { verdict: 'verified', check };
  // A control made of plain elements may show its choice somewhere else, so only a real <select> can be said to be wrong.
  return got.native ? { verdict: 'failed', check, reason: 'different', expected: shown(wanted.want), actual: shown(options[0] ?? '') } : { verdict: 'unproven', check };
}
