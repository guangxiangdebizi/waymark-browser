import type { ElementHandle } from 'playwright-core';
import { compiled } from './aimPoint.js';
import { DEEP_DOM_SOURCE } from './deepDom.js';

/** Input types whose value is set as a whole. A person picks it, or enters it part by part in the order of their language (#270). */
export const SET_TYPES = ['date', 'time', 'datetime-local', 'month', 'week', 'color', 'range'];

/**
 * How a field is filled (#270): `text` by keys, `set` as a whole, `tick` by a click when its state is another one,
 * `choice` by picking an option, `file` not at all.
 */
export type FieldKind = 'text' | 'set' | 'tick' | 'choice' | 'file';
export interface FieldFacts { kind: FieldKind; tag: string; type: string; role: string; checked: boolean }

/** Browser-side. `isTextField(el)`: a field that keys write into. `takesText(el)`: it does now, as also an editor that keeps its text itself (EditContext) does. */
export const TAKES_TEXT_SOURCE = `
    const NOT_WRITTEN = ['button', 'submit', 'reset', 'image', 'checkbox', 'radio', 'file', 'range', 'color', 'hidden'];
    const isTextField = el => el.localName === 'textarea' || el.localName === 'input' && !NOT_WRITTEN.includes(el.type);
    const takesText = el => el instanceof HTMLElement && (el.isContentEditable || Boolean(el.editContext) || isTextField(el) && !el.disabled && !el.readOnly);`;
/** Browser-side. `focused()`: what has the focus in this document, in whatever open shadow root; null when it is nothing but the page. */
export const FOCUSED_SOURCE = `
    const focused = () => { let el = document.activeElement; while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement; return el && el !== document.body && el !== document.documentElement ? el : null; };`;

/**
 * Browser-side; the one answer to which field an element stands for and how that is filled, however the caller named it.
 * Needs DEEP_DOM_SOURCE.
 *
 * - `fieldOf(el)`: the field it is or is a part of; the field its label names, for a styled box shows only its label; the
 *   only field it holds, where that is set without being pointed at. `el` itself when there is none.
 * - `fieldFacts(el)`: FieldFacts of that field.
 */
export const FIELD_SOURCE = `
    const SET_WHOLE = ${JSON.stringify(['select', ...SET_TYPES.map(type => `input[type="${type}" i]`)].join(','))};
    const FIELDS = 'input:not([type="hidden" i],[type="button" i],[type="submit" i],[type="reset" i],[type="image" i]),textarea,select,[contenteditable]:not([contenteditable="false" i]),[aria-haspopup="listbox" i],'
      + ['textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch'].map(role => '[role="' + role + '" i]').join(',');
    const fieldOf = el => {
      const own = closestDeep(el, FIELDS), label = !own && closestDeep(el, 'label');
      if (own) return own;
      if (label && label.control) return label.control;
      const held = deepAll(el, n => n.matches(FIELDS) && n.getClientRects().length);
      return held.length === 1 && held[0].matches(SET_WHOLE) ? held[0] : el;
    };
    const fieldKind = (field, type, role) => {
      const input = field.localName === 'input';
      if (field.localName === 'select') return 'choice';
      if (input && type === 'file') return 'file';
      if (input && field.matches(SET_WHOLE)) return 'set';
      if (input && /^(checkbox|radio)$/.test(type) || /^(checkbox|radio|switch)$/.test(role)) return 'tick';
      const text = (input || field.localName === 'textarea') && !field.readOnly || field.isContentEditable;
      return !text && (role === 'combobox' || (field.getAttribute('aria-haspopup') || '').toLowerCase() === 'listbox') ? 'choice' : 'text';
    };
    const fieldFacts = el => {
      const field = fieldOf(el), type = String(field.type || '').toLowerCase(), role = (field.getAttribute('role') || '').toLowerCase();
      return { kind: fieldKind(field, type, role), tag: field.tagName, type, role, checked: 'checked' in field ? Boolean(field.checked) : field.getAttribute('aria-checked') === 'true' };
    };`;
const FIELD_OF = compiled<[Element], Element>(`el => {${DEEP_DOM_SOURCE}${FIELD_SOURCE} return fieldOf(el); }`);

/** The field an element stands for, in place of the handle that is given. */
export async function fieldOfHandle(own: ElementHandle): Promise<ElementHandle<Element>> {
  try { return await (own as ElementHandle<Element>).evaluateHandle(FIELD_OF) as ElementHandle<Element>; } finally { await own.dispose().catch(() => undefined); }
}
