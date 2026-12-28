/**
 * Browser-side: one text that a page takes in several fields, such as the six boxes of a code, or a card number in four
 * parts (#250). Only structure decides: how much each field takes, how they look and stand, never a word or a name.
 * Needs DEEP_DOM_SOURCE.
 *
 * - `limitOf(field)`: how many characters it takes; a box as wide as it is high takes one, whatever its markup says.
 * - `partAfter(field)`: the next field of the same text, or null: the one that follows it in its form, or in the smallest
 *   part of the page that has several, and is of the same kind and height and limited too.
 * - `codeBox(field)`: one of the four to ten one-character boxes in a line that a code is entered in. What it holds is
 *   a part of a secret.
 */
export const SPLIT_FIELD_SOURCE = `
      const NO_TEXT = ['button', 'submit', 'reset', 'image', 'checkbox', 'radio', 'file', 'range', 'color', 'hidden', 'date', 'time', 'datetime-local', 'month', 'week'];
      const lineField = n => n.localName === 'input' && !NO_TEXT.includes(n.type) && n.getClientRects().length > 0;
      const boxy = n => { const r = n.getBoundingClientRect(); return r.width <= r.height * 1.6; };
      const alike = (a, b) => a.type === b.type && Math.abs(a.getBoundingClientRect().height - b.getBoundingClientRect().height) <= 2;
      const fieldGroup = field => {
        const form = closestDeep(field, 'form');
        let box = form || composedParent(field), fields = [];
        for (; box; box = composedParent(box)) { fields = deepAll(box, lineField); if (form || fields.length > 1) break; }
        return fields;
      };
      const partAfter = field => {
        if (!lineField(field)) return null;
        const fields = fieldGroup(field), next = fields[fields.indexOf(field) + 1];
        return next && !next.disabled && !next.readOnly && alike(field, next) && (next.maxLength > 0 || boxy(next)) && (field.maxLength > 0 || boxy(field)) ? next : null;
      };
      // The first box of a code may say that it takes all of it, for one who pastes.
      const limitOf = field => boxy(field) && partAfter(field)?.maxLength === 1 ? 1 : field.maxLength > 0 ? field.maxLength : boxy(field) && partAfter(field) ? 1 : Infinity;
      const codeBox = field => {
        if (!lineField(field) || !boxy(field)) return false;
        const at = n => n.getBoundingClientRect(), one = at(field);
        const line = deepAll(document, lineField).filter(n => boxy(n) && alike(field, n) && Math.abs(at(n).top - one.top) <= 2);
        if (line.length < 4 || line.length > 10) return false;
        return line.some(n => n.maxLength === 1) || line.every((n, i) => (n === field || n.value.length <= 1) && !n.labels.length && (!i || Math.abs(at(n).left - at(line[i - 1]).left) <= one.width * 2));
      };
`;
