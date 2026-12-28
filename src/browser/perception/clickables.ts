import { HIT_SOURCE } from './hitTest.js';

/** ARIA's widget roles: what an element says it is when it is a control. */
const WIDGET_ROLES = ['button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'switch', 'tab', 'combobox', 'option', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'treeitem', 'slider', 'spinbutton'];

/** Elements that are controls by their own declaration: HTML controls, widget roles and editing hosts of any value. */
export const CONTROL_SELECTOR = ['a[href]', 'button', 'input', 'textarea', 'select', 'summary', ...WIDGET_ROLES.map(role => `[role="${role}"]`), '[contenteditable]:not([contenteditable="false" i])', '[data-agent-challenge-handle]'].join(',');

/**
 * `findClickables(all, listed, heard)`: the controls that declare nothing (#71, #91). An element counts when it
 * - has a press listener of its own (`heard`: DevTools told; elsewhere only the onclick attribute can be seen),
 * - can be focused (tabindex >= 0) without naming another role, or
 * - is where the cursor turns into a pointer.
 * Then structure decides which element of a nest is the control: the innermost one with evidence, never one that only
 * wraps controls already listed, and the rows of a list rather than the panel that listens for them. Nothing here
 * looks at words, class names or sites.
 *
 * `listed` holds the elements already in the snapshot. Returns a map from each element to its text.
 */
export const CLICKABLE_SOURCE = `
    ${HIT_SOURCE}
    const closestComposed = (el, test) => { for (let n = composedParent(el); n; n = composedParent(n)) if (test(n)) return n; return null; };
    const areaOf = el => { const r = el.getBoundingClientRect(); return r.width * r.height; };
    // The text of el up to the first element of \`stops\` that follows some text.
    const ownText = (el, stops) => {
      let text = '', done = false;
      const walk = node => {
        for (const child of flatChildren(node)) {
          if (done) return;
          if (child.nodeType === 3) { text += child.data; continue; }
          if (child.nodeType !== 1 || /^(script|style|template|noscript)$/.test(child.localName)) continue;
          if (stops.has(child)) { done = Boolean(text.trim()); continue; }
          const display = getComputedStyle(child).display;
          if (display === 'none') continue;
          const gap = child.localName === 'br' || !/^(inline|contents)/.test(display) ? ' ' : '';
          text += gap; walk(child); text += gap;
        }
      };
      walk(el);
      return clean(text);
    };
    const NOTHING = new Set();
    const scrollsItself = (el, style) => /auto|scroll/.test(style.overflowX + style.overflowY) && (el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1);
    // A list whose panel takes the clicks for its rows: like elements, one under the other, each with text.
    const rowsOf = el => {
      let box = el;
      while (!box.shadowRoot && box.children.length === 1) box = box.firstElementChild;
      const rows = Array.from(box.children).filter(visible), [first] = rows;
      if (rows.length < 2 || Array.from(box.childNodes).some(n => n.nodeType === 3 && n.data.trim())) return [];
      const kind = Array.from(first.classList), look = getComputedStyle(first), height = first.getBoundingClientRect().height;
      let above;
      const alike = rows.every(row => {
        const r = row.getBoundingClientRect(), below = !above || r.top >= above.bottom - 1;
        above = r;
        return below && row.localName === first.localName && (kind.length ? kind.some(name => row.classList.contains(name)) : !row.classList.length)
          && Math.abs(r.height - height) <= 2 && getComputedStyle(row).fontSize === look.fontSize && ownText(row, NOTHING);
      });
      return alike ? rows : [];
    };
    // Something the cursor alone speaks for must also be there for the pointer: not wholly covered where it is in view.
    const reachable = el => {
      const r = el.getClientRects()[0] || el.getBoundingClientRect();
      const points = [[0.5, 0.5], [0.2, 0.5], [0.8, 0.5], [0.5, 0.2], [0.5, 0.8]].map(([x, y]) => [r.left + r.width * x, r.top + r.height * y])
        .filter(([x, y]) => x >= 0 && y >= 0 && x < innerWidth && y < innerHeight);
      return !points.length || points.some(([x, y]) => within(el, hitAt(x, y)));
    };
    const findClickables = (all, listed, heard) => {
      const evidence = [];
      for (const el of all) {
        if (listed.has(el) || !(el instanceof HTMLElement || el.localName === 'svg') || /^(html|body|iframe|frame|object|embed|option|optgroup)$/.test(el.localName)) continue;
        const style = getComputedStyle(el), parent = composedParent(el), role = el.getAttribute('role') || '';
        const pointer = style.cursor === 'pointer', edge = pointer && !(parent && getComputedStyle(parent).cursor === 'pointer');
        const own = heard.has(el) || el.hasAttribute('onclick');
        const focusable = el.hasAttribute('tabindex') && el.tabIndex >= 0 && /^(generic|none|presentation)?$/.test(role) && !scrollsItself(el, style);
        if ((own || focusable || edge) && style.pointerEvents !== 'none' && visible(el)) evidence.push({ el, own, focusable, pointer });
      }
      const held = new Map(), found = new Map(), view = innerWidth * innerHeight;
      const hold = el => { for (let n = composedParent(el); n; n = composedParent(n)) { const inside = held.get(n); if (inside) inside.add(el); else held.set(n, new Set([el])); } };
      const accept = (el, text) => { found.set(el, text); hold(el); };
      for (const el of listed) hold(el);
      for (const { el, own, focusable, pointer } of evidence.reverse()) {
        const text = ownText(el, NOTHING);
        // Part of a control that is listed: only another action in it (a listener on part of a card link) counts.
        const control = closestComposed(el, n => listed.has(n));
        if (control && (!(own || focusable) || /^(button|summary|select)$/.test(control.localName) || text === ownText(control, NOTHING))) continue;
        const label = el.localName === 'label' ? el : closestComposed(el, n => n.localName === 'label');
        if (label && label.control && (listed.has(label.control) || listed.has(label)) && (label === el || !own)) continue;
        const inside = held.get(el), large = areaOf(el) > view / 2;
        if (inside) {
          // Around other controls: a card that is an action of its own has a listener, the cursor and text besides theirs.
          const rest = own && pointer && !large ? ownText(el, inside) : '';
          if (rest) accept(el, rest);
          continue;
        }
        const rows = rowsOf(el);
        if (rows.length) { for (const row of rows) accept(row, ownText(row, NOTHING)); continue; }
        // A page-sized box is a mask or the application, and a long text without the cursor is reading matter.
        if (large && (!text || text.length > 120) || !pointer && text.length > 120) continue;
        if (own || focusable || reachable(el)) accept(el, text);
      }
      return found;
    };
    // For a control that shows no text: the text next to it, as a hint in parentheses.
    const beside = el => {
      for (let n = composedParent(el), up = 0; n && n !== document.body && up < 3; n = composedParent(n), up++) {
        const text = ownText(n, NOTHING);
        if (text) return text.length <= 80 ? '(beside: ' + text + ')' : '';
      }
      return '';
    };
    const describeClickable = (el, text, listed) => {
      const name = clean(el.getAttribute('aria-label')) || text;
      const label = name ? { name } : named(el);
      if (!label.name && !label.link) { const near = beside(el); if (near) Object.assign(label, { name: near, inferred: true }); }
      const boxes = Array.from(el.querySelectorAll('input[type="checkbox" i],input[type="radio" i]')).filter(box => !listed.has(box));
      const state = (boxes.length === 1 ? boxes[0].checked ? ' checked' : ' unchecked' : '') + stateOf(el)[0]
        + (el.getAttribute('aria-disabled') === 'true' || getComputedStyle(el).cursor === 'not-allowed' ? ' disabled' : '');
      return { role: 'clickable', ...label, state, stored: state };
    };`;

/** What an editing host is for and whether it holds text. Its text is a value: shown to the agent, never stored. */
export const EDITOR_SOURCE = `
    const isEditor = el => el.isContentEditable && el.hasAttribute('contenteditable');
    // Editors paint their placeholder with a pseudo-element of the host or of its first, empty block.
    const paintedText = node => {
      for (const pseudo of ['::before', '::after']) {
        const content = getComputedStyle(node, pseudo).content;
        const attr = /^attr\\(([\\w-]+)\\)$/.exec(content), quoted = /^"(.*)"$/.exec(content);
        const text = clean(attr ? node.getAttribute(attr[1]) : quoted ? quoted[1] : '');
        if (text) return text;
      }
      return '';
    };
    const describeEditor = el => {
      const text = (el.innerText || '').replace(/[\\u200b\\ufeff]/g, '').trim(), stable = stableNameOf(el);
      const hint = stable ? '' : clean(el.getAttribute('aria-placeholder') || el.getAttribute('data-placeholder')) || (text ? '' : paintedText(el) || (el.firstElementChild ? paintedText(el.firstElementChild) : ''));
      const label = stable ? { name: stable } : hint ? { name: '(placeholder: ' + hint + ')', inferred: true } : { name: text ? '' : beside(el), inferred: true };
      const state = !text ? ' empty' : secretField(el) ? ' filled (value hidden)' : ' filled value=' + shownValue(clean(text));
      return { role: el.getAttribute('role') || 'textbox', ...label, state, stored: text ? ' filled' : ' empty' };
    };`;
