/**
 * Browser-side; the one answer to what a label calls its control, for the names in a snapshot, for finding by name, for
 * reading fields and for the safety gate. Needs DEEP_DOM_SOURCE.
 *
 * - `flatText(el)`: the text of a control as it is laid out, on one line: what is not rendered is no part of it, and what
 *   stands in blocks of its own or on a new line is parted by a space, "2 rooms" from "12 beds" and a price from what is left.
 * - `labelText(label, own)`: the text of a label without the control `own` that it names (#279). Around its own choice or
 *   text area, a label's `innerText` holds all options and lines of it. Another choice in the label says what is chosen, as
 *   accessible names have it. Another text field says nothing: what somebody typed there is no name, it changes, and names
 *   go to the ledger, which never holds what is typed.
 * - `knowLabels(all)`: asks the labels once whose they are. A control looks through the whole document for its labels, so a
 *   look at every control of a page with thousands of buttons took seconds.
 * - `labelledBy(el)`: what the page's labels call `el`: aria-labelledby, its own labels, or the label around a field that
 *   HTML itself gives none, such as an editor. A link or a button in a label keeps its own text.
 */
export const LABEL_SOURCE = `
      const oneLine = text => (text || '').replace(/\\s+/g, ' ').trim();
      // \`left\`: controls in it that are no part of the text; a choice says what is chosen. \`hidden\`: what is not rendered counts as well.
      const textIn = (root, left, own, hidden) => {
        let out = '';
        const apart = () => { if (/\\S$/.test(out)) out += ' '; };
        const walk = (node, seen) => {
          for (const child of flatChildren(node)) {
            if (child.nodeType === 3) { if (seen) out += child.data; continue; }
            if (child.nodeType !== 1 || /^(script|style|template|noscript)$/.test(child.localName)) continue;
            if (child.localName === 'br') { apart(); continue; }
            if (left.includes(child)) { apart(); if (child !== own && child.localName === 'select') out += (child.selectedOptions[0]?.label || '') + ' '; continue; }
            const { display, visibility } = getComputedStyle(child);
            if (display === 'none' && !hidden) continue;
            const block = !/^(inline|contents|none)/.test(display);
            if (block) apart();
            walk(child, hidden || visibility === 'visible');
            if (block) apart();
          }
        };
        walk(root, hidden || root.nodeType !== 1 || getComputedStyle(root).visibility === 'visible');
        return oneLine(out);
      };
      let labelled = null;
      const knowLabels = all => { labelled = new Map(); for (const label of all) { const control = label.localName === 'label' && label.control; if (control) labelled.set(control, [...labelled.get(control) || [], label]); } };
      const labelsOf = el => labelled ? labelled.get(el) || [] : Array.from(el.labels || []);
      const flatText = el => textIn(el, [], null, false) || textIn(el, [], null, true);
      const HOLDERS = 'input,textarea,select,[contenteditable]:not([contenteditable="false" i]),' + ['textbox', 'searchbox', 'listbox', 'spinbutton', 'slider'].map(role => '[role="' + role + '" i]').join(',');
      const labelText = (label, own) => {
        if (!label) return '';
        const left = deepAll(label, n => n === own || n.matches(HOLDERS));
        // An input shows no text of its own, so there is nothing to leave out.
        if (left.every(n => n.localName === 'input')) return oneLine(label.innerText) || flatText(label);
        return textIn(label, left, own, false) || textIn(label, left, own, true);
      };
      const labelledBy = el => {
        const by = (el.getAttribute('aria-labelledby') || '').split(/\\s+/).map(id => id && labelText(byId(el, id), el)).filter(Boolean).join(' ');
        if (by) return by;
        const own = labelsOf(el);
        if (own.length) return oneLine(own.map(label => labelText(label, el)).join(' '));
        return el.matches(HOLDERS) || el.matches('[role="combobox" i],[role="checkbox" i],[role="radio" i],[role="switch" i]') ? labelText(closestDeep(el, 'label'), el) : '';
      };`;
