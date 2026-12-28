/**
 * Browser-side DOM access that does not stop at open shadow roots: the tree a person sees.
 * - `composedParent(el)`: the parent an element is laid out in: its slot, its parent, or the host of its shadow root.
 * - `flatChildren(node)`: the child nodes laid out in it: assigned nodes of a slot, the shadow tree of a host.
 * - `deepAll(root, keep)`: the elements under `root` in document order, a host's shadow tree before its light children.
 * - `openRoots(root)`: `root` and every open shadow root under it, for queries whose order does not matter.
 * - `inside(outer, el)`, `closestDeep(el, selector)`: contains and closest in that tree.
 * - `byId(el, id)`: an id reference, which counts in the element's own tree.
 */
export const DEEP_DOM_SOURCE = `
    const composedParent = el => el.assignedSlot || el.parentElement || (el.parentNode instanceof ShadowRoot ? el.parentNode.host : null);
    const flatChildren = node => {
      const assigned = node.localName === 'slot' ? node.assignedNodes({ flatten: true }) : [];
      return assigned.length ? assigned : Array.from((node.shadowRoot || node).childNodes);
    };
    const deepAll = (root, keep) => {
      const found = [];
      const visit = parent => {
        for (let el = parent.firstElementChild; el; el = el.nextElementSibling) {
          if (!keep || keep(el)) found.push(el);
          if (el.shadowRoot) visit(el.shadowRoot);
          if (el.firstElementChild) visit(el);
        }
      };
      if (root.shadowRoot) visit(root.shadowRoot);
      visit(root);
      return found;
    };
    const openRoots = root => [root, ...(root.shadowRoot ? [root.shadowRoot] : []), ...deepAll(root, el => el.shadowRoot).map(el => el.shadowRoot)];
    const inside = (outer, el) => { for (let n = el; n; n = composedParent(n)) if (n === outer) return true; return false; };
    const closestDeep = (el, selector) => { for (let n = el; n; n = composedParent(n)) if (n.matches(selector)) return n; return null; };
    const byId = (el, id) => (el.getRootNode().getElementById ? el.getRootNode() : document).getElementById(id);`;

/**
 * `deepText(el)`: innerText as if shadow trees were part of the document. Whatever holds no shadow root or slot is
 * innerText itself; only the elements around one are put together here, by the same rules: text in layout order,
 * a line break around blocks, nothing that is not rendered. Needs DEEP_DOM_SOURCE.
 */
export const DEEP_TEXT_SOURCE = `
    const joined = new WeakSet();
    const markJoined = root => { for (const el of deepAll(root, el => el.shadowRoot || el.localName === 'slot')) for (let n = el; n && !joined.has(n); n = composedParent(n)) joined.add(n); };
    markJoined(document);
    const deepText = root => {
      if (!joined.has(root)) return String(root.innerText || '');
      let out = '';
      const line = count => { out = out.replace(/[ \\t]+$/, ''); const has = /\\n*$/.exec(out)[0].length; if (out && has < count) out += '\\n'.repeat(count - has); };
      const say = (text, style) => {
        if (style.visibility !== 'visible') return;
        const kept = /^(pre|break-spaces)/.test(style.whiteSpace) ? text : text.replace(/\\s+/g, ' ');
        out += /^ /.test(kept) && (!out || /\\s$/.test(out)) ? kept.slice(1) : kept;
      };
      const walk = (node, style) => {
        const folded = node.localName === 'details' && !node.open;
        for (const child of folded ? Array.from(node.children).filter(el => el.localName === 'summary').slice(0, 1) : flatChildren(node)) {
          if (child.nodeType === 3) { say(child.data, style); continue; }
          if (child.nodeType !== 1 || /^(script|style|template|title|desc|metadata|defs)$/.test(child.localName)) continue;
          if (child.localName === 'br') { out += '\\n'; continue; }
          const own = getComputedStyle(child), plain = /^(inline|contents)$/.test(own.display);
          if (own.display === 'none' || own.display !== 'contents' && child.checkVisibility && !child.checkVisibility()) continue;
          const gap = child.localName === 'p' ? 2 : 1, apart = !/^(inline|contents|table-cell)/.test(own.display);
          if (apart) line(gap);
          if (joined.has(child) || plain || typeof child.innerText !== 'string') walk(child, own); else out += child.innerText;
          if (apart) line(gap); else if (own.display === 'table-cell') out += '\\t';
        }
      };
      walk(root, getComputedStyle(root));
      return out.replace(/[ \\t]+$/, '').replace(/^\\n+|\\n+$/g, '');
    };`;
