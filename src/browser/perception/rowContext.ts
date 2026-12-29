/**
 * Browser-side: which row a control stands in. A page that keeps its rows and puts other data into them (a list without
 * keys, one that draws only what is in view) leaves the button "Delete" where it was, now beside somebody else. Its name
 * says nothing then; what stands in its row does. Needs DEEP_DOM_SOURCE and REGISTRY_SOURCE.
 *
 * - `noteRows(items, fresh)`: for controls that share role and name (`key`), what the largest part of the page says that
 *   holds this one and no other of them. `fresh`: the caller gets to see the page now. Without it only controls that are
 *   new are noted: what the others stood in is what the caller knows.
 * - `otherRow(el)`: `{ was, now }` when that part holds something else than it did.
 * - `toldRow(el)`: the caller has been told what it is beside by now.
 *
 * The texts stay in the page.
 */
export const ROW_SOURCE = `
    const LONGEST_ROW = 600;
    // A word tells more than a short number, which counts up while its row stays the same, and an address tells more than both.
    const weightOf = word => word.startsWith('/') ? 2 : /^\\p{N}{1,3}$/u.test(word) ? 0.5 : 1;
    const rowSays = row => {
      const text = String(row.innerText || '').replace(/\\s+/g, ' ').trim();
      if (text.length > LONGEST_ROW) return null;
      const links = [row, ...deepAll(row)].filter(n => n.localName === 'a' && n.href && n.protocol !== 'javascript:' && !(n.getAttribute('href') || '').startsWith('#')).slice(0, 8);
      return { text, words: new Set([...(text.toLowerCase().match(/[\\p{L}\\p{M}]+|\\p{N}+/gu) || []), ...links.map(link => '/' + link.href)]) };
    };
    const noteRows = (items, fresh) => {
      const groups = new Map();
      for (const { el, key } of items) { const group = groups.get(key); if (group) group.push(el); else groups.set(key, [el]); }
      if (fresh || !registry.rows) { registry.rows = new WeakMap(); registry.said = new Map(); }
      for (const [key, group] of groups) {
        if (group.length < 2 || group.every(el => registry.rows.has(el))) continue;
        const holds = new Map(), said = registry.said.get(key) || [];
        for (const el of group) for (let n = el; n; n = composedParent(n)) holds.set(n, (holds.get(n) || 0) + 1);
        for (const el of group) {
          if (registry.rows.has(el)) continue;
          let row = el;
          for (let up = composedParent(el); up && holds.get(up) === 1; up = composedParent(up)) row = up;
          const says = rowSays(row);
          registry.rows.set(el, { key, row: new WeakRef(row), says });
          if (says) said.push(says);
        }
        registry.said.set(key, said);
      }
    };
    const toldRow = el => { const note = registry.rows && registry.rows.get(el), row = note && note.row.deref(), says = row && rowSays(row); if (says) { registry.said.get(note.key).push(says); note.says = says; } };
    const otherRow = el => {
      const note = registry.rows && registry.rows.get(el), row = note && note.row.deref(), was = note && note.says;
      if (!was || !row || !row.isConnected || !inside(row, el)) return undefined;
      const now = rowSays(row), all = registry.said.get(note.key);
      if (!now || now.text === was.text) return undefined;
      // What every row says, such as the names of its buttons, tells none from the others.
      const own = ({ words }) => new Set([...words].filter(word => !all.every(other => other.words.has(word))));
      const like = (a, b) => { let both = 0, any = 0; for (const word of new Set([...a, ...b])) { any += weightOf(word); if (a.has(word) && b.has(word)) both += weightOf(word); } return any ? both / any : 0; };
      const seen = own(now), known = own(was), same = like(known, seen), tells = words => [...words].some(word => weightOf(word) >= 1);
      if (!seen.size || !known.size) return undefined;
      const another = all.some(other => other !== was && like(own(other), seen) >= 0.8 && like(own(other), seen) > same);
      return another || !same && tells(known) && tells(seen) ? { was: was.text.slice(0, 80), now: now.text.slice(0, 80) } : undefined;
    };`;
