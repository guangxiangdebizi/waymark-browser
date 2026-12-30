import { DEEP_DOM_SOURCE, DEEP_TEXT_SOURCE } from './deepDom.js';
import { CONTROLS } from './hitTest.js';
import { LABEL_SOURCE } from './labelText.js';
import { VISIBLE_SOURCE } from './visibility.js';
export { HIT_SOURCE } from './hitTest.js';

/**
 * Browser-side sources that decide which element a text query or a point means. They are strings because the action
 * executor and the safety gate evaluate the same text in an isolated world, so the element that is assessed is the
 * element that is acted on.
 */

/**
 * `controlOf(el)`: the control that `el` is a piece of (the button around an icon or a <span>), or `el` itself. A
 * link, role or onclick container whose label is mostly other text is a card, not a control: what is inside it can do
 * something else, so the inner element keeps its own identity. Needs DEEP_DOM_SOURCE and DEEP_TEXT_SOURCE.
 */
export const CONTROL_SOURCE = `
    const CONTROLS = ${JSON.stringify(CONTROLS)};
    const shownText = el => deepText(el).replace(/\\s+/g, ' ').trim();
    const controlOf = el => {
      const control = closestDeep(el, CONTROLS);
      if (!control || control === el) return el;
      const own = shownText(el).length;
      return control.tagName === 'BUTTON' || !own || shownText(control).length <= own * 2 ? control : el;
    };`;

/**
 * Turns a target query into its ordered candidate list: same visibility filter, same exact-label preference, same
 * 0-based nth for every caller. `el` is the element the query names, `aim` the part of it to point at.
 *
 * A text query without a selector means the innermost visible elements that carry the text, whatever their tag (#251),
 * and the controls that an attribute names so. Wrappers around one text are one target, not several: text inside a
 * control stands for the control, and a label stands for its field. What is left over are separate elements, which stay
 * ambiguous.
 *
 * Open shadow roots are part of the page (#71): text is looked for in all of them, and a selector is matched within the
 * document and within each root, as in querySelectorAll on that root.
 *
 * A snapshot also names things by an icon, a picture or the text beside them, and knows what listens for clicks.
 * `registry.look` looks again the way the last snapshot did, so what it named is found by that name: where nothing else
 * is found, or where the same text stands in other places too. Only the world the refs live in has it, see `evalQuery`.
 */
export const TARGET_POOL_SOURCE = `(Q => {
    ${DEEP_DOM_SOURCE}
    ${DEEP_TEXT_SOURCE}
    ${LABEL_SOURCE}${VISIBLE_SOURCE}
    const norm = s => String(s || '').replace(/\\s+/g, ' ').trim();
    const there = el => {
      const st = getComputedStyle(el), r = boundsOf(el);
      return st.display !== 'none' && st.visibility !== 'hidden' && parseFloat(st.opacity) !== 0 && r.width > 1 && r.height > 1;
    };
    const roleOf = el => {
      const explicit = (el.getAttribute('role') || '').toLowerCase();
      if (explicit) return explicit;
      const tag = el.tagName.toLowerCase();
      if (tag === 'a' && el.hasAttribute('href')) return 'link';
      if (tag === 'button' || (tag === 'input' && ['button', 'submit', 'reset'].includes((el.type || '').toLowerCase()))) return 'button';
      if (tag === 'select') return 'combobox';
      if (tag === 'textarea') return 'textbox';
      if (tag === 'input') {
        const t = (el.type || 'text').toLowerCase();
        return t === 'checkbox' ? 'checkbox' : t === 'radio' ? 'radio' : 'textbox';
      }
      return tag;
    };
    const namesOf = el => (el.getAttribute('aria-labelledby') || '').split(/\\s+/).map(id => id && byId(el, id)).filter(Boolean);
    // Accessible roles of inputs that count as a textbox here as well.
    const INPUT_ROLES = { range: 'slider', number: 'spinbutton', search: 'searchbox' };
    const hasRole = el => roleOf(el) === wantedRole || el.localName === 'input' && !el.getAttribute('role') && INPUT_ROLES[el.type] === wantedRole;
    const labelOf = el => {
      const given = norm(el.getAttribute('aria-label')) || labelledBy(el);
      if (given) return given;
      const title = el.getAttribute('title') || el.getAttribute('placeholder') || el.getAttribute('alt');
      if (title) return norm(title);
      return norm(deepText(el) || el.textContent || el.value || '');
    };
    ${CONTROL_SOURCE}
    const COMMON = 'a[href],button,input,select,textarea,[role],[onclick],div,span,li,label';
    const NAMED = ['aria-label', 'aria-labelledby', 'title', 'placeholder', 'alt'].map(name => ':is(' + COMMON + ')[' + name + ']').join(',') + ',input,select,textarea';
    const wantedText = norm(Q.name || Q.text || '').toLowerCase();
    const wantedRole = Q.role ? String(Q.role).toLowerCase() : '';
    const byText = !Q.selector && !wantedRole && Boolean(wantedText);
    if (!Q.selector) knowLabels(deepAll(document, el => el.localName === 'label'));
    const hits = [];
    const offer = (el, lbl) => {
      const low = lbl.toLowerCase(), exactHit = !wantedText || low === wantedText;
      return (exactHit || !Q.exact && low.includes(wantedText)) && there(el) ? [{ el, aim: el, lbl, exactHit }] : [];
    };
    // Text that stands between blocks or controls has no place of its own to point at.
    const between = el => flatChildren(el).some(child => child.nodeType === 1 && (child.matches(CONTROLS) || !/^(inline|contents|none)/.test(getComputedStyle(child).display) || between(child)));
    // Quick, before the text is laid out: what an element shows has the letters it holds, in their order, and maybe fewer.
    const letters = Array.from(wantedText.toUpperCase().replace(/\\s+/g, ''));
    const mayShow = el => {
      if (joined.has(el)) return true;
      const held = el.textContent.toUpperCase();
      let at = 0;
      return letters.every(letter => { const next = held.indexOf(letter, at); at = next + letter.length; return next >= 0; });
    };
    // Only what holds the text is walked into; an element is meant itself when none of its parts carries it.
    const carriersIn = (el, known) => {
      if (/^(script|style|template|noscript)$/.test(el.localName) || !known && !mayShow(el)) return [];
      const text = known || shownText(el), low = text.toLowerCase();
      if (!low.includes(wantedText)) return [];
      const children = flatChildren(el).filter(child => child.nodeType === 1 || child.nodeType === 3 && child.data.trim());
      const inner = children.length === 1 && children[0].nodeType === 1 && !joined.has(el) ? carriersIn(children[0], text) : children.flatMap(child => child.nodeType === 1 ? carriersIn(child) : []);
      return inner.length || !there(el) || !el.matches(COMMON) && low !== wantedText && between(el) ? inner : [{ el, text }];
    };
    if (byText) {
      const carriers = carriersIn(document.body || document.documentElement), carrying = new Set(carriers.map(({ el }) => el));
      const roots = openRoots(document), listed = selector => roots.flatMap(root => Array.from(root.querySelectorAll(selector))).filter(el => !carrying.has(el));
      for (const { el, text } of carriers) hits.push(...offer(el, text));
      // A control may be named by an attribute or its value; something else with that name stands for the text inside it.
      for (const el of listed(NAMED)) for (const hit of offer(el, labelOf(el))) {
        const inner = el.matches(CONTROLS) ? [] : carriers.filter(part => inside(el, part.el));
        hits.push(...inner.length ? inner.map(part => ({ ...hit, el: part.el, aim: part.el, lbl: part.text })) : [hit]);
      }
      // Last, by text that it holds and does not show, as the title of an icon.
      if (!hits.some(h => h.exactHit)) for (const el of listed(COMMON)) if (mayShow(el)) hits.push(...offer(el, labelOf(el)));
    } else for (const el of deepAll(document, el => el.matches(Q.selector || COMMON))) {
      if ((!wantedRole || hasRole(el)) && there(el)) hits.push(...offer(el, labelOf(el)));
    }
    // The menu for small screens, folded away, is not meant where the same thing is on show. What only shows under the pointer
    // can still be found, and a selector says itself what it means.
    const shown = Q.selector ? [] : hits.filter(h => visible(h.el)), meant = shown.length ? shown : hits, exacts = meant.filter(h => h.exactHit);
    let pool = exacts.length ? exacts : meant;
    if (byText) {
      const seen = new Set();
      pool = pool.map(h => {
        const el = controlOf(h.el);
        return el === h.el ? h : { ...h, el, aim: el.localName === 'label' || shownText(el) === shownText(h.el) ? el : h.el };
      }).filter(h => !seen.has(h.el) && seen.add(h.el));
      const names = pool.filter(h => h.el.matches(CONTROLS)).flatMap(h => namesOf(h.el).map(name => ({ name, of: h.el })));
      pool = pool.filter(h => {
        const label = closestDeep(h.el, 'label'), field = label && label.control;
        if (names.some(({ name, of }) => of !== h.el && inside(name, h.el))) return false;
        return !(field && field !== h.el && seen.has(field) && (h.el === label || !h.el.matches(CONTROLS)));
      });
      // A heading or a cell that says the same as a control is not what is meant by it.
      const pressed = h => h.el.matches(CONTROLS) || getComputedStyle(h.el).cursor === 'pointer';
      if (exacts.length && pool.some(pressed)) pool = pool.filter(h => pressed(h) || h.el.matches(COMMON));
    }
    if (!Q.selector && wantedText && pool.length > 1) {
      const around = new Set();
      for (const h of pool) for (let n = composedParent(h.el); n && !around.has(n); n = composedParent(n)) around.add(n);
      pool = pool.filter(h => !around.has(h.el));
      const at = new Map(deepAll(document).map((el, index) => [el, index]));
      pool.sort((a, b) => at.get(a.el) - at.get(b.el));
    }
    const look = !Q.selector && wantedText && (!pool.length || pool.length > 1 && Q.nth === undefined) && globalThis[Symbol.for('waymark.refs')]?.look;
    if (look) {
      const listed = look().filter(item => !wantedRole || item.role === wantedRole).flatMap(item => offer(item.el, item.name));
      const same = pool.filter(h => listed.some(item => item.exactHit && (inside(item.el, h.el) || inside(h.el, item.el))));
      if (!pool.length) pool = listed; else if (same.length === 1) pool = same;
    }
    return pool.map(({ el, aim, lbl, exactHit }) => {
      const r = aim.getBoundingClientRect();
      return { el, aim, box: { x: r.x, y: r.y, width: r.width, height: r.height }, tag: el.tagName, type: String(el.type || '').toLowerCase(), role: roleOf(el), href: el.closest('a[href],area[href]')?.href || undefined, label: lbl.slice(0, 120), exactHit };
    });
  })`;
