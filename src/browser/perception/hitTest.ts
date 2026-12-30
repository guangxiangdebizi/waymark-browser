/** Containment and hit testing the way an event travels: through slots and open shadow roots. */
export const HIT_SOURCE = `
    const within = (outer, node) => { for (let n = node; n; n = n.assignedSlot || n.parentNode || (n instanceof ShadowRoot ? n.host : null)) if (n === outer) return true; return false; };
    const hitAt = (x, y) => {
      let hit = document.elementFromPoint(x, y);
      while (hit && hit.shadowRoot) {
        const inner = hit.shadowRoot.elementFromPoint(x, y);
        if (!inner || inner === hit) break;
        hit = inner;
      }
      return hit;
    };`;

/** What is pressed or filled itself, unlike a text that only stands there. */
export const CONTROLS = 'a[href],button,input,select,textarea,summary,label,[onclick],' + ['button', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'option', 'checkbox', 'radio', 'switch', 'treeitem', 'combobox', 'textbox', 'searchbox', 'slider', 'spinbutton'].map(role => `[role="${role}"]`).join(',');

/** What is ticked by a press, and what in a label keeps a press for itself: HTML passes it on to the field from anywhere else. */
export const TICKS = 'input[type="checkbox" i],input[type="radio" i],' + ['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio'].map(role => `[role="${role}"]`).join(',');
const KEEPS_PRESS = 'a[href],button,input,select,textarea,summary,iframe,audio[controls],video[controls],[contenteditable]:not([contenteditable="false" i]),' + ['button', 'link', 'menuitem', 'tab', 'option', 'treeitem', 'combobox', 'textbox', 'searchbox', 'slider', 'spinbutton'].map(role => `[role="${role}"]`).join(',');

/**
 * `takes(el, hit, came, exact)`: whether a click that lands on `hit` is one on `el`: on a part of it or of its label, on a link to
 * the same place, or on what `el` is in when that lets the pointer through. In a label and in a tick box a link or another
 * control is not a part of it, unless the caller gave the `exact` point. In a card it may also be what is spread over
 * the whole of it: the link over its text, a see-through field over what stands for it, and what only showed there when
 * the pointer `came`. Anything else lies over `el` and does something else. Needs HIT_SOURCE.
 */
export const TAKES_SOURCE = `
    const nearest = (node, fits) => { for (let n = node; n; n = n.assignedSlot || n.parentNode || (n instanceof ShadowRoot ? n.host : null)) if (n.nodeType === 1 && fits(n)) return n; return null; };
    const pageItself = n => n === document.body || n === document.documentElement;
    const leadsTo = node => { const link = nearest(node, n => n.matches('a[href]:not([href^="#"],[href^="javascript:" i])')); return link && link.href; };
    const spread = (el, hit) => {
      const over = nearest(hit, n => n.matches(${JSON.stringify(CONTROLS)})) || hit, card = nearest(over, n => within(n, el));
      if (!card || pageItself(card) || nearest(over, n => n === card || /fixed|sticky/.test(getComputedStyle(n).position)) !== card) return false;
      const b = card.getBoundingClientRect(), x = (b.left + b.right) / 2, y = (b.top + b.bottom) / 2;
      const edges = [[x, b.top + 3], [x, b.bottom - 3], [b.left + 3, y], [b.right - 3, y]].map(at => hitAt(...at)).filter(Boolean);
      return (b.width < innerWidth || b.height < innerHeight) && edges.filter(edge => within(over, edge)).length > edges.length / 2;
    };
    // The field that a press on a label or a tick box is for.
    const fieldFor = el => el.localName === 'label' ? el.control : el.matches(${JSON.stringify(TICKS)}) ? el : null;
    const keepsPress = n => n.matches(${JSON.stringify(KEEPS_PRESS)}) && !n.matches(${JSON.stringify(TICKS)});
    const otherIn = (el, hit) => { const field = fieldFor(el), first = field && nearest(hit, n => n === el || n === field || keepsPress(n)); return Boolean(first) && first !== el && first !== field; };
    const takes = (el, hit, came, exact) => {
      if (!hit) return false;
      if (within(el, hit)) return Boolean(exact) || !otherIn(el, hit);
      if ([fieldFor(el), ...Array.from(el.labels || [])].some(part => part && within(part, hit) && (exact || !otherIn(part, hit)))) return true;
      if (pageItself(hit)) return false;
      if (within(hit, el)) return getComputedStyle(el).pointerEvents === 'none';
      if (leadsTo(el) && leadsTo(el) === leadsTo(hit)) return true;
      const unseen = hit.matches('input,select') && getComputedStyle(hit).opacity < 0.1;
      return (came || unseen || !nearest(el, n => n.matches(${JSON.stringify(CONTROLS)}))) && spread(el, hit);
    };`;
