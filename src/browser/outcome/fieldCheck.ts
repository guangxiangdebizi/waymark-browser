import type { ElementHandle } from 'playwright-core';
import { compiled } from '../perception/aimPoint.js';
import { ACCESSIBLE_NAME_SOURCE, SECRET_FIELD_SOURCE } from '../perception/captureScript.js';
import { DEEP_DOM_SOURCE } from '../perception/deepDom.js';
import { VISIBLE_SOURCE } from '../perception/visibility.js';

/**
 * Whether a control holds what an action was asked to put there (#183). The page's own state is the evidence: that keys
 * and clicks were sent says nothing about what a site did with them.
 */
export type FieldWant =
  /** The whole value (fill), or text added to what was there (`before`: how long that was). */
  | { check: 'text'; want: string; before?: number }
  | { check: 'checked'; want: boolean }
  /** `want`: the name of the option that was chosen. `also`: other texts a control may show for it. `asked`: what the caller called it. */
  | { check: 'option'; want: string; also?: string[]; asked?: string };

/** What was read. A secret field is compared inside the page and its value never leaves it. */
export interface FieldReading { secret?: boolean; same?: boolean; length?: number; value?: string; checked?: boolean; options?: string[]; native?: boolean; /** Nobody sees the field itself: it takes the keys for an editor that draws the text elsewhere. */ unseen?: boolean }

export type FieldVerdict = 'verified' | 'reformatted' | 'failed' | 'unproven';
export interface FieldResult { verdict: FieldVerdict; check: FieldWant['check']; expected?: string; actual?: string; reason?: 'empty' | 'cut' | 'different' }

const SHOWN = 60;
const shown = (text: string) => text.length > SHOWN ? `${text.slice(0, SHOWN)}… (${text.length} characters)` : text;
const plain = (text: string) => text.replace(/\r\n/g, '\n').replace(/\u00a0/g, ' ').replace(/[\u200b\ufeff]/g, '').replace(/\n$/, '');
const bare = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
/** "1,234.50" and "¥1234.5" are one amount, and so is "1.234,50 €": a comma before one or two last digits is a decimal one. Only for text that is a number apart from its unit and separators. */
function amount(text: string): number | undefined {
  const figure = text.normalize('NFKC').replace(/[\s_'\p{Sc}%]/gu, ''), decimal = /^[+-]?(\d{1,3}(\.\d{3})+|\d+),\d{1,2}$/.test(figure);
  const digits = decimal ? figure.replace(/\./g, '').replace(',', '.') : figure.replace(/,/g, '');
  return /^[+-]?\d+(\.\d+)?$/.test(digits) ? Number(digits) : undefined;
}

function sameButForFormat(actual: string, want: string): boolean {
  if (!bare(want)) return false;
  // Signs and decimal points carry meaning in a number: "-5" is not "5", and "1.50" is not "150".
  const [a, b] = [amount(actual), amount(want)];
  if (a !== undefined && b !== undefined && !/^0\d|\d{7}/.test(want.trim())) return a === b;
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
    ${DEEP_DOM_SOURCE}${VISIBLE_SOURCE}
    ${ACCESSIBLE_NAME_SOURCE}${SECRET_FIELD_SOURCE}
    if (arg.check === 'checked') return { checked: 'checked' in el ? Boolean(el.checked) : el.getAttribute('aria-checked') === 'true' };
    if (el instanceof HTMLSelectElement) {
      const chosen = el.selectedOptions[0];
      return { native: true, options: chosen ? [chosen.label, chosen.text, chosen.value] : [] };
    }
    const value = el.isContentEditable || !('value' in el) ? el.innerText ?? '' : String(el.value ?? '');
    if (arg.check === 'option') {
      // A button has a value as well, which says nothing: what it shows is its text.
      const shown = el.matches('input,textarea') ? [] : [el.matches('button') ? '' : value, el.innerText ?? '', el.textContent ?? ''].filter(text => text.trim());
      return { native: false, options: shown.length ? shown : [el.matches('button') ? '' : value] };
    }
    const masked = !['', 'none'].includes(getComputedStyle(el).webkitTextSecurity || '') || el.type === 'password';
    if (!masked && !secretField(el)) return { value, ...(visible(el) ? {} : { unseen: true }) };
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
  // A line break often sends what was typed, and a comma makes a tag of it: the box is empty again, or holds the rest. That
  // is not a field that refused its text, and neither is one that only takes the keys for a terminal or an editor.
  if (!actual && (/\n/.test(want) || got.unseen) || want.endsWith(actual) && /[\n\t,;，；、]\s*$/.test(want.slice(0, want.length - actual.length))) return { verdict: 'unproven', check: 'text' };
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
  const low = wanted.want.trim().toLowerCase(), options = (got.options ?? []).map(text => plain(text).replace(/\s+/g, ' ').trim());
  const also = wanted.also?.map(text => text.trim().toLowerCase()) ?? [];
  // A control made of plain elements can show more than the choice.
  const holds = (text: string) => { const has = text.toLowerCase(); return has === low || also.includes(has) || !got.native && Boolean(low) && has.includes(low); };
  const chosen = wanted.asked === undefined || wanted.asked.trim().toLowerCase() === low ? {} : { actual: shown(wanted.want) };
  if (options.some(holds)) return { verdict: 'verified', check, ...chosen };
  // A control made of plain elements may show its choice somewhere else, so only a real <select> can be said to be wrong.
  return got.native ? { verdict: 'failed', check, reason: 'different', expected: shown(wanted.want), actual: shown(options[0] ?? '') } : { verdict: 'unproven', check, ...chosen };
}
