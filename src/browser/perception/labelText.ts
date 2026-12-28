/**
 * Browser-side; the one answer to what a label calls its control, for the names in a snapshot, for finding by name, for
 * reading fields and for the safety gate. Needs DEEP_DOM_SOURCE.
 *
 * - `labelText(label, own)`: the text of a label without the control `own` that it names (#279). Around its own choice or
 *   text area, a label's `innerText` holds all options and lines of it. Another choice in the label says what is chosen, as
 *   accessible names have it. Another text field says nothing: what somebody typed there is no name, it changes, and names
 *   go to the ledger, which never holds what is typed.
 * - `labelledBy(el)`: what the page's labels call `el`: aria-labelledby, its own labels, or the label around a field that
 *   HTML itself gives none, such as an editor. A link or a button in a label keeps its own text.
 */
export const LABEL_SOURCE = `
      const oneLine = text => (text || '').replace(/\\s+/g, ' ').trim();
      // textContent as laid out: what a slot shows and what a host's shadow root holds count too.
      const flatText = node => node.nodeType === 3 ? node.data : /^(style|script)$/.test(node.localName) ? '' : flatChildren(node).map(child => child.nodeType === 1 || child.nodeType === 3 ? flatText(child) : '').join('');
      const HOLDERS = 'input,textarea,select,[contenteditable]:not([contenteditable="false" i]),' + ['textbox', 'searchbox', 'listbox', 'spinbutton', 'slider'].map(role => '[role="' + role + '" i]').join(',');
      const labelText = (label, own) => {
        if (!label) return '';
        const left = deepAll(label, n => n === own || n.matches(HOLDERS));
        // An input shows no text of its own, so there is nothing to leave out.
        if (left.every(n => n.localName === 'input')) return oneLine(label.innerText) || oneLine(flatText(label));
        const say = hidden => {
          let out = '';
          const walk = node => {
            for (const child of flatChildren(node)) {
              if (child.nodeType === 3) { if (hidden || getComputedStyle(child.parentElement || node).visibility === 'visible') out += child.data; continue; }
              if (child.nodeType !== 1 || /^(script|style|template|noscript)$/.test(child.localName)) continue;
              const { display } = getComputedStyle(child);
              if (display === 'none' && !hidden) continue;
              const apart = child.localName === 'br' || !/^(inline|contents)$/.test(display);
              if (left.includes(child)) { out += child === own || child.localName !== 'select' ? ' ' : ' ' + (child.selectedOptions[0]?.label || '') + ' '; continue; }
              if (apart) out += ' ';
              walk(child);
              if (apart) out += ' ';
            }
          };
          walk(label);
          return oneLine(out);
        };
        return say(false) || say(true);
      };
      const labelledBy = el => {
        const by = (el.getAttribute('aria-labelledby') || '').split(/\\s+/).map(id => id && labelText(byId(el, id), el)).filter(Boolean).join(' ');
        if (by) return by;
        if (el.labels && el.labels.length) return oneLine(Array.from(el.labels, label => labelText(label, el)).join(' '));
        return el.matches(HOLDERS) || el.matches('[role="combobox" i],[role="checkbox" i],[role="radio" i],[role="switch" i]') ? labelText(closestDeep(el, 'label'), el) : '';
      };`;
