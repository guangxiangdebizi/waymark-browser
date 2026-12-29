// Drawing again under somebody's hands. What is shown changes while a person presses, types, marks words or goes on
// with the keyboard. So only what is different is touched, and whatever still is what it was stays the same element: the
// button under the finger, the field with the focus, the picture that is loaded, the place in a list.
(function (root) {
  'use strict';

  function nodeOf(html) {
    const box = document.createElement('template');
    box.innerHTML = html.trim();
    return box.content.firstElementChild;
  }

  const said = button => [button.textContent, button.title, button.getAttribute('aria-label')].join('\n').replace(/\d+/g, '');
  const holds = node => Boolean(node.firstElementChild?.drawn);
  /** A press that begins on one thing must not end on another, so a button is the same only if it says and does the same
   *  (how many of them there are may change). */
  const same = (a, b) => a.nodeName === b.nodeName
    && [...a.attributes, ...b.attributes].every(({ name }) => !/^(data-|href$|id$)/.test(name) || a.getAttribute(name) === b.getAttribute(name))
    && (a.localName !== 'button' || said(a) === said(b)) && (!holds(a) || a.className === b.className);

  /** An answer that grows is added to: writing a text anew takes away what somebody has marked in it. */
  const write = (node, text) => { if (text.startsWith(node.data)) { if (text !== node.data) node.appendData(text.slice(node.data.length)); } else node.data = text; };

  /** Makes `node` what `fresh` is, in place where it still is the same thing. Returns what stands there now. */
  function morph(node, fresh) {
    if (node.nodeType === Node.TEXT_NODE && fresh.nodeType === Node.TEXT_NODE) { write(node, fresh.data); return node; }
    if (node.nodeType !== Node.ELEMENT_NODE || !same(node, fresh)) { node.replaceWith(fresh); return fresh; }
    if (node.matches('input,select,textarea')) {
      // A word that is being typed stays; any other field shows what it is told.
      const typing = node === document.activeElement && !node.matches('select,[type=checkbox],[type=radio]');
      if (node.isEqualNode(fresh) && (typing || node.value === fresh.value && node.checked === fresh.checked)) return node;
      node.replaceWith(fresh);
      return fresh;
    }
    for (const { name } of [...node.attributes]) if (!fresh.hasAttribute(name) && !(name === 'open' && node.localName === 'details')) node.removeAttribute(name);
    for (const { name, value } of fresh.attributes) if (node.getAttribute(name) !== value) node.setAttribute(name, value);
    if (holds(node)) return node; // its rows are drawn by a patch of their own
    const have = [...node.childNodes], wanted = [...fresh.childNodes];
    wanted.forEach((child, index) => { if (have[index]) morph(have[index], child); else node.append(child); });
    for (const rest of have.slice(wanted.length)) rest.remove();
    return node;
  }

  /** Brings the children of `host` to `items` ({ key, html }). An event elsewhere must not move where the person is. */
  function patch(host, items) {
    const active = document.activeElement, inside = active && active !== host && host.contains(active);
    const child = inside ? [...host.children].find(node => node.contains(active)) : undefined;
    const at = child && { key: child.dataset.key, f: active.dataset.f, index: [...host.children].indexOf(child) };
    const wanted = new Set(items.map(({ key }) => String(key))), have = new Map();
    for (const node of [...host.children]) if (wanted.has(node.dataset.key) && !have.has(node.dataset.key)) have.set(node.dataset.key, node); else node.remove();
    let next = host.firstElementChild;
    for (const { key: name, html } of items) {
      const key = String(name);
      let node = have.get(key);
      have.delete(key);
      // One that goes further down is moved itself, and not all that stood below it: what is moved loses a press.
      if (node && node !== next && node === next?.nextElementSibling) { const lower = next; next = node; host.append(lower); }
      if (!node || node.drawn !== html) {
        const fresh = nodeOf(html);
        fresh.dataset.key = key;
        const now = node ? morph(node, fresh) : fresh;
        if (node && next === node) next = now;
        node = now;
        node.drawn = html;
      }
      if (node === next) next = next.nextElementSibling;
      else host.insertBefore(node, next);
    }
    if (!at || !at.f || document.activeElement === active) return;
    // The same control of the same row; if the row is gone, of the one that took its place.
    const row = [...host.children].find(node => node.dataset.key === at.key) || host.children[Math.min(at.index, host.children.length - 1)];
    (row?.dataset.f === at.f ? row : row?.querySelector(`[data-f="${CSS.escape(at.f)}"]`))?.focus({ preventScroll: true });
  }

  root.WaymarkPatch = { patch, nodeOf };
})(window);
