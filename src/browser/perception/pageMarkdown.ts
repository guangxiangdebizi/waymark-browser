import { DEEP_DOM_SOURCE } from './deepDom.js';
import { FURNITURE_SOURCE } from './pageFurniture.js';

/** Browser-side: how text is put down. `flat`: on one line and without marks, for what stands in a heading or a cell. */
const WRITING = `
    let out = '', mark = '', indent = '', flat = false;
    const counted = new WeakMap(), fold = text => text.replace(/[\\u200b\\u2060\\ufeff]/g, '').replace(/\\s+/g, ' ').trim();
    const line = count => { out = out.replace(/[ \\t]+$/, ''); const has = /\\n*$/.exec(out)[0].length; if (out && has < count) out += '\\n'.repeat(count - has); };
    const say = text => {
      const start = !out || out.endsWith('\\n'), folded = text.replace(/\\s+/g, ' '), kept = start || out.endsWith(' ') ? folded.replace(/^ /, '') : folded;
      if (!kept) return;
      if (start) { out += mark || indent; mark = ''; }
      out += kept;
    };
    const text = (data, style) => {
      if (style.visibility !== 'visible') return;
      if (/^(pre|break-spaces)/.test(style.whiteSpace)) data.split('\\n').forEach((part, i) => { if (i) line(1); say(part); }); else say(data);
    };
    /** What is in it, on one line and without marks. */
    const inOne = (el, style) => {
      const kept = [out, mark, indent, flat];
      [out, mark, indent, flat] = ['', '', '', true];
      walk(el, style);
      const said = fold(out);
      [out, mark, indent, flat] = kept;
      return said;
    };`;

/** Browser-side: headings, tables and the items of a list. */
const SHAPES = `
    const rank = el => Number(/^h([1-6])$/.exec(el.localName)?.[1]) || (el.getAttribute('role') === 'heading' ? Math.min(6, Math.max(1, Number(el.getAttribute('aria-level')) || 2)) : 0);
    const shown = (el, style) => style.display !== 'none' && (style.display === 'contents' || !el.checkVisibility || el.checkVisibility());
    /** Tables that only lay out a page have tables in them or a single column. */
    const holdsData = el => el.localName === 'table' && !/^(presentation|none)$/.test(el.getAttribute('role') || '') && !el.querySelector('table') && Array.from(el.rows).some(row => row.cells.length > 1);
    const table = el => {
      line(2);
      if (el.caption) { visit(el.caption); line(1); }
      let first = true, section = null, down = [];
      for (const row of el.rows) {
        if (row.parentElement !== section) { section = row.parentElement; down = []; }
        if (!shown(row, getComputedStyle(row))) continue;
        const cells = [];
        // A cell that covers several rows or columns stands in each of them, or what follows it would slip under another heading.
        const carry = () => { for (let held; (held = down[cells.length]); cells.push(held.said)) if (!--held.left) delete down[cells.length]; };
        for (const cell of row.cells) {
          const style = getComputedStyle(cell);
          if (!shown(cell, style)) continue;
          carry();
          const said = inOne(cell, style).replace(/\\|/g, '\\\\|'), alone = row.cells.length === 1, deep = cell.rowSpan || el.rows.length;
          for (let i = 0; i < cell.colSpan; i++) { if (deep > 1) down[cells.length] = { said, left: deep - 1 }; cells.push(i && alone ? '' : said); }
        }
        carry();
        if (!cells.some(Boolean)) continue;
        out += '| ' + cells.join(' | ') + ' |\\n';
        if (first) out += '|' + ' --- |'.repeat(cells.length) + '\\n';
        first = mark = '';
      }
      line(2);
    };
    const item = (el, style) => {
      const list = el.parentElement, ordered = list && list.localName === 'ol', step = ordered && list.reversed ? -1 : 1, outer = indent;
      const from = () => counted.has(list) ? counted.get(list) + step : list.hasAttribute('start') || step > 0 ? list.start : Array.from(list.children).filter(n => n.localName === 'li').length;
      const number = ordered ? el.hasAttribute('value') ? el.value : from() : undefined;
      if (ordered) counted.set(list, number);
      line(1);
      mark = outer + (ordered ? number + '. ' : '- ');
      indent = outer + '  ';
      walk(el, style);
      line(1);
      [mark, indent] = ['', outer];
    };`;

/** Browser-side: one element after the other, as they are laid out. Needs `bare`. */
const WALK = `
    const visit = el => {
      if (/^(script|style|template|noscript|title|desc|metadata|defs|textarea|datalist)$/.test(el.localName)) return;
      if (el.localName === 'br') { if (flat) say(' '); else line(1); return; }
      const style = getComputedStyle(el);
      if (!shown(el, style)) return;
      if (bare && furniture(el)) return;
      if (bare && el.localName === 'a' && (el.getAttribute('href') || '').startsWith('#')) {
        // “Skip to content” waits outside of the page or is a point in it.
        const at = el.getBoundingClientRect();
        if (at.width <= 1 || at.height <= 1 || at.right + scrollX <= 0 || at.bottom + scrollY <= 0) return;
      }
      if (el.localName === 'select') { say(' ' + (el.selectedOptions[0]?.text ?? '') + ' '); return; }
      const level = flat ? 0 : rank(el);
      if (level) {
        const said = inOne(el, style);
        if (said) { line(2); out += '#'.repeat(level) + ' ' + said; mark = ''; line(2); }
        return;
      }
      if (!flat && el.localName === 'pre') {
        const code = String(el.innerText || '').replace(/\\s+$/, '');
        if (code) { line(2); out += '\`\`\`\\n' + code + '\\n\`\`\`'; mark = ''; line(2); }
        return;
      }
      if (!flat && holdsData(el)) { table(el); return; }
      if (!flat && el.localName === 'li') { item(el, style); return; }
      // Boxes that stand beside each other are words of their own, unless each is one letter of a word.
      const beside = /^(inline-|table-cell)/.test(style.display) && fold(el.textContent || '').length > 1, block = !/^(inline|contents|ruby|table-cell)/.test(style.display), gap = el.localName === 'p' ? 2 : 1;
      if (block) { if (flat) say(' '); else line(mark ? 1 : gap); } else if (beside) say(' ');
      walk(el, style);
      if (block) { if (flat) say(' '); else line(gap); } else if (beside) say(' ');
    };
    const walk = (node, style) => {
      const folded = node.localName === 'details' && !node.open;
      for (const child of folded ? Array.from(node.children).filter(el => el.localName === 'summary').slice(0, 1) : flatChildren(node)) {
        if (child.nodeType === 3) text(child.data, style); else if (child.nodeType === 1) visit(child);
      }
    };`;

/**
 * Runs in the page: what a person can see there as Markdown (#340). Headings, lists, tables and code keep their shape and
 * every other block has a line of its own. A link is what it says; where it leads is for `fields` and `snapshot`.
 * `bare`: without the menus, the header and the footer, unless there is nothing else.
 */
export const markdownScript = (bare: boolean) => `(() => {${DEEP_DOM_SOURCE}${FURNITURE_SOURCE}
    let bare = ${bare};${WRITING}${SHAPES}${WALK}
    const all = () => { [out, mark, indent] = ['', '', '']; walk(document.body, getComputedStyle(document.body)); return out.replace(/[ \\t]+$/gm, '').replace(/\\n{3,}/g, '\\n\\n').trim(); };
    if (!document.body) return '';
    const said = all();
    if (said || !bare) return said;
    bare = false;
    return all();
  })()`;
