import { ACCESSIBLE_NAME_SOURCE, SECRET_FIELD_SOURCE } from './captureScript.js';
import { DEEP_DOM_SOURCE } from './deepDom.js';
import type { FieldMark, FieldSpec, ItemSpec, SeenItem } from './extractSpec.js';
import { REF_SOURCE } from './refWorld.js';

/** Implicit roles (HTML-AAM) of the elements lists and records are made of; any other element has its tag as role. */
const ROLES = { a: 'link', article: 'article', button: 'button', h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading', h5: 'heading', h6: 'heading', img: 'img', li: 'listitem', option: 'option', td: 'cell', th: 'columnheader', tr: 'row', time: 'time', figure: 'figure', dt: 'term', dd: 'definition' };

/**
 * `textOf(el)`: the text of an element as shown, on one line; what belongs to an item inside it is left out. Hidden parts
 * say nothing, parts in blocks of their own are apart. `shown(el)`: it is laid out and not hidden.
 */
const TEXT_SOURCE = `
    const one = text => String(text || '').replace(/\\s+/g, ' ').trim();
    const shown = el => el.getClientRects().length > 0 && (!el.checkVisibility || el.checkVisibility({ visibilityProperty: true, checkVisibilityCSS: true }));
    const textOf = el => {
      let out = '';
      const walk = node => {
        for (const child of flatChildren(node)) {
          if (child.nodeType === 3) { if (getComputedStyle(child.parentElement || node).visibility === 'visible') out += child.data; continue; }
          if (child.nodeType !== 1 || /^(script|style|template|noscript|title|desc|metadata|defs)$/.test(child.localName) || child !== el && items.has(child)) continue;
          if (child.localName === 'br') { out += ' '; continue; }
          const { display } = getComputedStyle(child);
          if (display === 'none') continue;
          const apart = !/^(inline|contents)$/.test(display);
          if (apart) out += ' ';
          walk(child);
          if (apart) out += ' ';
        }
      };
      walk(el);
      return one(out);
    };`;

/**
 * `columnsOf(row)`: the cell each column has in this row and what the columns are called. A cell that spans rows is in
 * all of them, so a value never slips into the column beside it.
 */
const TABLE_SOURCE = `
    const TABLES = 'table,[role="table" i],[role="grid" i],[role="treegrid" i]', ROWS = 'tr,[role="row" i]', CELLS = 'td,th,[role="cell" i],[role="gridcell" i],[role="columnheader" i],[role="rowheader" i]';
    const isHeader = cell => (cell.getAttribute('role') || (cell.localName === 'th' && cell.scope !== 'row' ? 'columnheader' : '')).toLowerCase() === 'columnheader';
    const tables = new Map();
    // A grid that puts its cells in place itself uses them again for other columns: then they count as they stand.
    const asPlaced = cells => cells.length < 2 || cells[0].hasAttribute('aria-colindex') || !cells.some(cell => getComputedStyle(cell).position === 'absolute') ? cells
      : cells.map(cell => [cell, cell.getBoundingClientRect()]).filter(([, r]) => r.width).sort((a, b) => a[1].left - b[1].left).map(([cell]) => cell);
    const readTable = table => {
      const rows = new Map(), names = [], headers = new Set();
      let carried = [], section = null;
      for (const row of deepAll(table, el => el.matches(ROWS)).filter(row => closestDeep(row, TABLES) === table)) {
        const cells = asPlaced(deepAll(row, el => el.matches(CELLS)).filter(cell => closestDeep(cell, ROWS) === row)), at = [], next = [];
        if (row.parentElement !== section) { section = row.parentElement; carried = []; }
        let column = 0;
        const carry = () => { while (carried[column]) { at[column] = carried[column].cell; if (carried[column].left > 1) next[column] = { cell: at[column], left: carried[column].left - 1 }; column++; } };
        for (const cell of cells) {
          const index = Number(cell.getAttribute('aria-colindex'));
          if (index > 0 && cell.localName !== 'td' && cell.localName !== 'th') column = index - 1;
          carry();
          const wide = cell.colSpan || Number(cell.getAttribute('aria-colspan')) || 1, deep = cell.rowSpan === 0 ? 1e6 : cell.rowSpan || 1;
          for (let i = 0; i < wide; i++, column++) { at[column] = cell; if (deep > 1) next[column] = { cell, left: deep - 1 }; }
        }
        carry();
        while (column < carried.length) if (carried[column]) carry(); else column++;
        carried = next;
        rows.set(row, at);
        if (cells.length && (cells.every(isHeader) || row.parentElement.localName === 'thead')) {
          headers.add(row);
          at.forEach((cell, i) => { const said = textOf(cell) || nameOf(cell); if (said && !(names[i] || []).includes(said)) (names[i] ||= []).push(said); });
        }
      }
      return { rows, headers, names: Array.from(names, parts => (parts || []).join(' ')) };
    };
    const tableOf = row => {
      const table = closestDeep(row, TABLES);
      if (!table) return null;
      if (!tables.has(table)) tables.set(table, readTable(table));
      return tables.get(table);
    };
    const nameOfColumn = el => { const cell = closestDeep(el, CELLS), row = cell && closestDeep(cell, ROWS), table = row && tableOf(row); return table ? table.names[(table.rows.get(row) || []).indexOf(cell)] || '' : ''; };
    const cellFor = (item, wanted) => {
      const row = item.matches(ROWS) ? item : null, table = row && tableOf(row);
      if (!table) return { why: 'column needs each to be the rows of a table' };
      const low = wanted.toLowerCase(), same = table.names.flatMap((name, i) => name.toLowerCase() === low ? [i] : []);
      const at = same.length ? same : table.names.flatMap((name, i) => name.toLowerCase().includes(low) ? [i] : []);
      if (at.length !== 1) return { why: at.length ? at.length + ' columns are called ' + JSON.stringify(wanted) : 'no column ' + JSON.stringify(wanted) + ' among ' + JSON.stringify(table.names.filter(Boolean).slice(0, 20)) };
      const cells = table.rows.get(row) || [], cell = cells[at[0]];
      if (!cell) return { why: 'the row has no cell in that column' };
      return cells.filter(other => other === cell).length > 1 ? { why: 'one cell spans several columns' } : { cell };
    };`;

/** Finds the elements a spec names under `root`, in document order. */
const FIND_SOURCE = `
    const roleOf = el => (el.getAttribute('role') || '').trim().toLowerCase().split(/\\s+/)[0] || (el.localName === 'a' && !el.hasAttribute('href') ? 'a' : ROLES[el.localName] || el.localName);
    const find = (root, { selector, role, name, text }) => {
      let found = selector ? openRoots(root).flatMap(part => Array.from(part.querySelectorAll(selector))) : deepAll(root, el => !/^(script|style|template|noscript)$/.test(el.localName));
      if (role) found = found.filter(el => roleOf(el) === role.toLowerCase());
      if (name) { const low = one(name).toLowerCase(), named = found.filter(el => nameOf(el).toLowerCase().includes(low)), exact = named.filter(el => nameOf(el).toLowerCase() === low); found = exact.length ? exact : named; }
      if (text) { const low = one(text).toLowerCase(); found = found.filter(el => textOf(el).toLowerCase().includes(low)); }
      // Without a selector or role, what surrounds the text matches as well: the innermost element is meant.
      if (!selector && !role) found = found.filter(el => !found.some(other => other !== el && inside(el, other)));
      if (found.length < 2 || !root.shadowRoot && !openRoots(root)[1]) return found;
      const order = new Map(deepAll(root).map((el, i) => [el, i]));
      return found.sort((a, b) => order.get(a) - order.get(b));
    };`;

const VALUE_SOURCE = `
    const MAX = 4000, LINKS = /^(href|src|action|poster|data-src)$/;
    /** What a field has in an element: [value] or [null, why not]. */
    const valueOf = (el, { attr }) => {
      // The state of a box or a radio button is one question, what it stands for another (#272).
      const box = el.localName === 'input' && /^(checkbox|radio)$/.test(el.type);
      if (box && (!attr || attr === 'checked')) return [el.checked];
      if (box && attr === 'value') return [el.value.slice(0, MAX)];
      if ('value' in el && /^(input|textarea|select)$/.test(el.localName) && (!attr || attr === 'value')) {
        if (secretField(el)) return [null, 'its value is never shown'];
        const value = el.localName === 'select' ? Array.from(el.selectedOptions, option => one(option.label)).join(', ') : el.value;
        return value ? [value.slice(0, MAX)] : [null, 'the field is empty'];
      }
      if (attr) {
        const given = el.getAttribute(attr);
        if (given === null) return [null, 'no attribute ' + attr];
        if (!LINKS.test(attr)) return [given.slice(0, MAX)];
        try { return [new URL(given, el.baseURI).href.slice(0, MAX)]; } catch { return [given.slice(0, MAX)]; }
      }
      if (!shown(el)) return [null, 'hidden'];
      const said = textOf(el);
      return said ? [said.length > MAX ? said.slice(0, MAX) + '…' : said] : [null, 'no text'];
    };
    /** Coarse, for telling that a selector now meets something of another kind. */
    const shapeOf = value => /^\\s*[^\\p{L}\\d]{0,3}[\\d][\\d.,\\s]*\\s*(%|\\p{Sc}|\\p{L}{1,4})?\\s*$/u.test(value) ? 'n' : /^[a-z][a-z0-9+.-]*:/i.test(value) ? 'u' : 't';
    const readField = (item, field) => {
      let within = item;
      if (field.column) { const { cell, why } = cellFor(item, field.column); if (!cell) return { why }; within = cell; }
      const own = !field.selector && !field.role && !field.name && !field.text;
      const all = own ? [within] : find(within, field).filter(el => ownerOf(el) === item);
      if (!all.length) return { why: 'nothing matches' };
      const read = all.map(el => [el, ...valueOf(el, field)]), good = read.filter(([, value]) => value !== null);
      if (!good.length) return { why: read[0][2] };
      const list = field.all ? good : good.slice(0, 1);
      return { value: field.all ? good.map(([, value]) => value) : good[0][1], from: list.map(([el]) => refFor(el)), many: !field.all && new Set(good.map(([, value]) => value)).size > 1, el: good[0][0] };
    };`;

/** `place`: where an item stands in the content of the scroller that is gone through. `several`: the fields that had more than one value. */
export interface PassItem extends SeenItem { place?: { x: number; y: number; top: number; w: number }; several?: string[] }
/** `elsewhere`: items outside that scroller. */
export interface ExtractPass { matched: number; hidden: number; skipped: number; elsewhere: number; items: PassItem[]; many: Record<string, number>; marks: Record<string, FieldMark>; seq: number }
/** Only what is in this scroller, and of that only what reaches below `from` in its content. */
export interface ExtractPart { ref: string; from?: number }

/** Reads the items of one document. It changes nothing in it: refs live in the world this runs in (#103). */
export const extractScript = (after: number, each: ItemSpec | undefined, fields: Record<string, FieldSpec>, limit: number, part?: ExtractPart) => `(() => {
    ${DEEP_DOM_SOURCE}
    ${ACCESSIBLE_NAME_SOURCE}
    ${SECRET_FIELD_SOURCE}
    ${REF_SOURCE}
    const ROLES = ${JSON.stringify(ROLES)}, fields = Object.entries(${JSON.stringify(fields)}), each = ${JSON.stringify(each ?? null)}, items = new Set();
    ${TEXT_SOURCE}
    ${TABLE_SOURCE}
    ${FIND_SOURCE}
    ${VALUE_SOURCE}
    registry.seq = Math.max(registry.seq, ${after});
    const part = ${JSON.stringify(part ?? null)}, holder = part && registry.at.get(part.ref)?.deref(), page = holder === (document.scrollingElement || document.documentElement);
    const corner = holder && !page ? holder.getBoundingClientRect() : { left: 0, top: 0 }, down = holder ? holder.scrollTop : 0;
    knowLabels(deepAll(document, el => el.localName === 'label'));
    const every = each ? find(document, each) : document.body ? [document.body] : [];
    const all = !holder || page ? every : every.filter(el => inside(holder, el)), elsewhere = every.length - all.length;
    const found = all.filter(el => !each || shown(el)).filter(el => !each || !el.matches(ROWS) || !tableOf(el)?.headers.has(el)).filter(el => !part || part.from === undefined || el.getBoundingClientRect().bottom - corner.top + down >= part.from);
    for (const el of found) items.add(el);
    // What is in a nested item is that item's, and not also of the one around it.
    const ownerOf = el => { for (let n = el; n; n = composedParent(n)) if (items.has(n)) return n; return null; };
    const out = [], many = {}, seen = {};
    let skipped = 0;
    for (const item of found.slice(0, ${limit})) {
      const values = {}, from = {}, missing = {}, several = [];
      for (const [name, field] of fields) {
        const read = readField(item, field);
        if (read.value === undefined) { values[name] = null; missing[name] = read.why; continue; }
        values[name] = read.value;
        from[name] = field.all ? read.from : read.from[0];
        if (read.many) { many[name] = (many[name] || 0) + 1; several.push(name); }
        const first = field.all ? read.value[0] : read.value;
        (seen[name] ||= []).push([read.el.localName + '|' + nameOfColumn(read.el), shapeOf(String(first))]);
      }
      if (each && !Object.keys(from).length) { skipped++; continue; }
      const r = part && item.getBoundingClientRect();
      out.push({ ref: refFor(item), values, from, ...(Object.keys(missing).length ? { missing } : {}), ...(r ? { place: { x: r.left - corner.left, y: r.top - corner.top + down, top: r.top - corner.top, w: r.width }, several } : {}) });
    }
    // What a field was read from, where four in five items agree: the kind of value, the tag, the column.
    const mostly = list => {
      const count = new Map();
      for (const one of list) count.set(one, (count.get(one) || 0) + 1);
      const [most, times] = Array.from(count).sort((a, b) => b[1] - a[1])[0];
      return times >= list.length * 0.8 ? most : '*';
    };
    const marks = Object.fromEntries(Object.entries(seen).map(([name, list]) => [name, [list.length > 2 ? mostly(list.map(([, shape]) => shape)) : '*', mostly(list.map(([place]) => place))]]));
    return { matched: found.length, hidden: part ? 0 : all.length - found.length, skipped, elsewhere, items: out, many, marks, seq: registry.seq };
  })()`;
