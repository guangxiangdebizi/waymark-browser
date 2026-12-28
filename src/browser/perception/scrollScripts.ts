import type { Clip } from './captureScript.js';
import { DEEP_DOM_SOURCE } from './deepDom.js';
import { REF_SOURCE, REGISTRY_SOURCE } from './refRegistrySource.js';
import { HIT_SOURCE } from './targetPool.js';
import { VISIBLE_SOURCE } from './visibility.js';

/**
 * What the walk through a page asks of its document (walkThrough.ts). Every script looks and changes nothing, except the
 * one that sets a scroll position. They run in the world of the refs, so a scroller is named by its ref.
 */

/** Where a scroller can stand: a list that fills from below, or from the right, counts from zero down. */
export interface Reach { top: number; bottom: number; left: number; right: number }
/**
 * `fit`: how much of what a person sees it is, and how much it holds beyond that. `partly`: for more
 * than a window's height there is no text at all, as in a list that holds only what is in view. `side`: the ref of what scrolls sideways within it.
 */
export interface ScrollerInfo { ref: string; fit: number; screens: number; partly: boolean; name: string }

/**
 * A line of text as it stands on the page. `x`, `y` count from the corner of the scroller's window. `gap`: line breaks
 * before it. `cells`: the parts of a table row, `held` ones stay where they are when the rest moves sideways. `stuck`: it
 * keeps to an edge while the rest scrolls. `outside`: it is not in the scroller, which `starts` where the piece of that
 * name stands. `table`: the table a row belongs to.
 */
export interface Piece { text: string; x: number; y: number; w: number; h: number; gap: number; cells?: Cell[]; stuck?: boolean; outside?: boolean; starts?: boolean; table?: number }
export interface Cell { text: string; x: number; w: number; held?: boolean }
export interface Look {
  at: { x: number; y: number }; reach: Reach; view: { w: number; h: number }; size: { w: number; h: number };
  pieces: Piece[];
  /** From where to where pictures, fields and the like stand, from the top of the window. */
  solid: Array<[top: number, bottom: number]>;
  /** The share of the window that is a canvas: what is drawn there is no text. */
  canvas: number;
}

const SCROLL_SOURCE = `
    const root = document.scrollingElement || document.documentElement;
    const overflowOf = el => {
      // What html, or else body, says about overflow counts for the window and not for the element itself.
      const html = getComputedStyle(document.documentElement), body = document.body && getComputedStyle(document.body);
      const given = /visible/.test(html.overflowY) && /visible/.test(html.overflowX);
      if (el === root) { const own = given && body ? body : html; return { x: own.overflowX === 'visible' ? 'auto' : own.overflowX, y: own.overflowY === 'visible' ? 'auto' : own.overflowY }; }
      if (el === document.body && given || el === document.documentElement) return { x: 'visible', y: 'visible' };
      const own = getComputedStyle(el);
      return { x: own.overflowX, y: own.overflowY };
    };
    const rolls = value => /auto|scroll|overlay/.test(value);
    const reachOf = el => {
      const style = getComputedStyle(el), down = Math.max(0, el.scrollHeight - el.clientHeight), across = Math.max(0, el.scrollWidth - el.clientWidth);
      const up = /flex/.test(style.display) && style.flexDirection === 'column-reverse', rtl = style.direction === 'rtl';
      return { top: up ? -down : 0, bottom: up ? 0 : down, left: rtl ? -across : 0, right: rtl ? 0 : across };
    };
    const scrollsDown = el => el.scrollHeight > el.clientHeight + 1 && rolls(overflowOf(el).y);
    const scrollsAcross = el => el.scrollWidth > el.clientWidth + 1 && rolls(overflowOf(el).x);
    const cornerOf = el => { if (el === root) return { left: 0, top: 0 }; const r = el.getBoundingClientRect(); return { left: r.left + el.clientLeft, top: r.top + el.clientTop }; };
    const windowOf = el => { const { left, top } = cornerOf(el); return { left: Math.max(0, left), top: Math.max(0, top), right: Math.min(innerWidth, left + el.clientWidth), bottom: Math.min(innerHeight, top + el.clientHeight) }; };`;

/**
 * The scrollers of a document that a person can see, the likeliest first. `near`: the ref or the selector of an element;
 * then only the one that belongs to it: itself, one in it (unless `outwards`), or the one around it.
 */
export const scrollersScript = (after: number, clip: Clip | undefined, near?: { ref?: string; selector?: string; outwards?: boolean }) => `(() => {
    ${DEEP_DOM_SOURCE}${VISIBLE_SOURCE}${HIT_SOURCE}${REF_SOURCE}${SCROLL_SOURCE}
    registry.seq = Math.max(registry.seq, ${after});
    const clip = ${JSON.stringify(clip ?? null)} || { left: 0, top: 0, right: innerWidth, bottom: innerHeight }, near = ${JSON.stringify(near ?? null)};
    // Nobody reads a page for a box lower than this, unless it is named. What is in a low box is lower still, so it is not looked at.
    const lowest = near ? 0 : 100, boxes = [];
    const visit = parent => {
      for (let el = parent.firstElementChild; el; el = el.nextElementSibling) {
        const { clientHeight, scrollHeight } = el;
        // An element in a line of text has no height of its own, whatever is in it.
        if (clientHeight && clientHeight < lowest && scrollHeight < lowest && !el.shadowRoot) continue;
        if (el !== root && clientHeight >= lowest && (scrollHeight > clientHeight + 1 || el.scrollWidth > el.clientWidth + 1)) boxes.push(el);
        if (el.shadowRoot) visit(el.shadowRoot);
        if (el.firstElementChild) visit(el);
      }
    };
    visit(document);
    const all = [root, ...boxes].filter(el => (scrollsDown(el) || scrollsAcross(el)) && (el === root || visible(el)));
    const facts = el => {
      const box = windowOf(el), left = Math.max(box.left, clip.left), top = Math.max(box.top, clip.top), w = Math.min(box.right, clip.right) - left, h = Math.min(box.bottom, clip.bottom) - top;
      if (w <= 0 || h <= 0) return { ref: refFor(el), fit: 0, screens: 0, partly: false, name: '' };
      // What lies under a dialog or a banner is not what a person has before them.
      let open = 0;
      for (const fx of [0.15, 0.5, 0.85]) for (const fy of [0.15, 0.5, 0.85]) { const hit = hitAt(left + w * fx, top + h * fy); if (hit && within(el, hit)) open++; }
      const reach = reachOf(el), down = scrollsDown(el) ? (reach.bottom - reach.top) / Math.max(1, el.clientHeight) : 0, across = scrollsAcross(el) ? (reach.right - reach.left) / Math.max(1, el.clientWidth) : 0;
      // Text that is nowhere for more than a window, though the content goes on: it is made, or laid out, when it comes into view.
      let end = 0, hole = 0;
      if (down > 1) {
        const corner = cornerOf(el).top - el.scrollTop - reach.top, spans = [];
        // Only what is higher than the window can have such a gap in it, so the rest is taken as it is.
        const collect = parent => {
          for (const child of flatChildren(parent)) {
            if (child.nodeType === 3) { if (child.data.trim()) { const r = parent.getBoundingClientRect(); spans.push([r.top - corner, r.bottom - corner]); } continue; }
            if (child.nodeType !== 1 || /^(script|style|template|noscript)$/.test(child.localName) || child.checkVisibility && !child.checkVisibility({ contentVisibilityAuto: true })) continue;
            const r = child.getBoundingClientRect(), whole = !child.shadowRoot && r.height > 0 && Math.max(r.height, child.scrollHeight) <= el.clientHeight;
            // Its content is not laid out while it is out of view (content-visibility).
            if (whole && child.firstElementChild?.checkVisibility && !child.firstElementChild.checkVisibility({ contentVisibilityAuto: true }) && child.firstElementChild.checkVisibility()) continue;
            if (!whole) collect(child); else if (child.textContent.trim()) spans.push([r.top - corner, r.bottom - corner]);
          }
        };
        collect(el === root ? document.body : el);
        spans.sort((a, b) => a[0] - b[0]);
        for (const [from, to] of spans) { hole = Math.max(hole, from - end); end = Math.max(end, to); }
        if (spans.length) hole = Math.max(hole, el.scrollHeight - end);
      }
      return { ref: refFor(el), fit: w * h * open / 9 * Math.log2(1 + down + across / 4), screens: Math.round(down + 1), partly: hole > el.clientHeight, name: (el.getAttribute('aria-label') || el.id || el.localName).slice(0, 80) };
    };
    let chosen = all;
    if (near) {
      const at = near.ref ? registry.at.get(near.ref)?.deref() : openRoots(document).flatMap(part => Array.from(part.querySelectorAll(near.selector))).find(el => visible(el));
      if (!at || !at.isConnected) return { seq: registry.seq, found: false, list: [] };
      const inner = near.outwards ? [] : all.filter(el => el !== at && inside(at, el));
      let around = at;
      while (around && !all.includes(around)) around = composedParent(around);
      chosen = all.includes(at) ? [at] : inner.length ? inner : [around || root];
    }
    return { list: chosen.map(facts).sort((a, b) => b.fit - a.fit), found: true, seq: registry.seq };
  })()`;

/** Which of the elements around and in a scroller moves its content sideways: the one that covers most of it. */
export const sidewaysScript = (ref: string) => `(() => {
    ${DEEP_DOM_SOURCE}${VISIBLE_SOURCE}${REF_SOURCE}${SCROLL_SOURCE}
    const el = registry.at.get(${JSON.stringify(ref)})?.deref();
    if (!el || !el.isConnected) return { seq: registry.seq };
    const own = windowOf(el), size = box => Math.max(0, box.right - box.left) * Math.max(0, box.bottom - box.top);
    const shared = other => { const box = windowOf(other); return size({ left: Math.max(own.left, box.left), top: Math.max(own.top, box.top), right: Math.min(own.right, box.right), bottom: Math.min(own.bottom, box.bottom) }); };
    const around = [];
    for (let n = composedParent(el); n; n = composedParent(n)) around.push(n);
    const found = scrollsAcross(el) ? el : [...deepAll(el, item => item.scrollWidth > item.clientWidth + 1), ...around].filter(item => scrollsAcross(item) && shared(item) >= size(own) * 0.4).sort((a, b) => shared(b) - shared(a))[0];
    return { side: found && refFor(found), seq: registry.seq };
  })()`;

/** Puts a scroller somewhere at once, whatever its `scroll-behavior` says. null: it is no longer in the document. */
export const scrollToScript = (ref: string, to: { x?: number; y?: number }) => `(() => {
    ${REGISTRY_SOURCE}
    const el = registry.at.get(${JSON.stringify(ref)})?.deref();
    if (!el || !el.isConnected) return null;
    el.scrollTo({ ...${JSON.stringify({ left: to.x, top: to.y })}, behavior: 'instant' });
    return { x: el.scrollLeft, y: el.scrollTop };
  })()`;

/**
 * The text of a document in pieces with their places, in the order in which it is read. That is the order of the
 * document, but where a component places its rows itself (a list that uses its elements again) it is the order on the page.
 */
const PIECES_SOURCE = `
    const ROW = '[role="row" i]', CELL = 'td,th,[role="cell" i],[role="gridcell" i],[role="columnheader" i],[role="rowheader" i]', TABLE = 'table,[role="table" i],[role="grid" i],[role="treegrid" i]';
    const NOTHING = /^(script|style|template|title|desc|metadata|defs|noscript)$/, SOLID = /^(img|svg|video|canvas|iframe|object|embed|picture|input|textarea|select|button|audio)$/;
    const range = document.createRange(), tables = new Map(), half = scroller.clientHeight / 2, solid = [];
    let pieces = [], line = '', box = null, gap = 0, stuck = false, within = scroller === root;
    const round = n => Math.round(n * 10) / 10;
    const placeOf = r => ({ x: round(r.left - corner.left), y: round(r.top - corner.top), w: round(r.right - r.left), h: round(r.bottom - r.top) });
    const end = count => {
      const text = line.replace(/[ \\t\\n]+$/, '').replace(/^\\n+/, '');
      if (text) { pieces.push({ text, ...placeOf(box || corner), gap, ...(stuck ? { stuck } : {}), ...(within ? {} : { outside: true }) }); gap = count; } else gap = Math.max(gap, count);
      line = ''; box = null;
    };
    const say = (node, style) => {
      if (style.visibility !== 'visible') return;
      const kept = /^(pre|break-spaces)/.test(style.whiteSpace), given = kept ? node.data : node.data.replace(/\\s+/g, ' ');
      const text = !kept && /^ /.test(given) && (!line || /\\s$/.test(line)) ? given.slice(1) : given;
      if (!text) return;
      line += style.textTransform === 'uppercase' ? text.toUpperCase() : style.textTransform === 'lowercase' ? text.toLowerCase() : style.textTransform === 'capitalize' ? text.replace(/(^|[\\s\\p{P}])(\\p{L})/gu, (_, before, letter) => before + letter.toUpperCase()) : text;
      if (!text.trim()) return;
      range.selectNodeContents(node);
      const r = range.getBoundingClientRect();
      if (r.width || r.height) box = box ? { left: Math.min(box.left, r.left), top: Math.min(box.top, r.top), right: Math.max(box.right, r.right), bottom: Math.max(box.bottom, r.bottom) } : { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    };
    /** The pieces of one element on their own. */
    const apart = (el, style) => {
      const before = [pieces, line, box, gap];
      pieces = []; line = ''; box = null; gap = 0;
      walk(el, style); end(1);
      const own = pieces;
      [pieces, line, box, gap] = before;
      return own;
    };
    /** One line for a row of cells, or false when it is no row of a table but a frame for whole texts. */
    const sayRow = (cells, r, table, most) => {
      if (!cells.length || r.bottom - r.top > half || cells.some(({ el }) => el.querySelector('tr,' + ROW) || most === 1 && el.getElementsByTagName('*').length > 20)) return false;
      const parts = cells.map(({ el, style }) => ({ el, style, own: apart(el, style), r: el.getBoundingClientRect() }));
      if (parts.some(({ own }) => own.length > most || own.some(piece => piece.cells))) return false;
      end(1);
      if (parts.some(({ own }) => own.length)) {
        const said = parts.map(({ el, style, own, r }) => ({ text: own.map(({ text }) => text.replace(/\\s*\\n\\s*/g, ' ')).join(' '), x: round(r.left - corner.left), w: round(r.width), ...(style.position === 'sticky' || side && !inside(side, el) ? { held: true } : {}) }));
        pieces.push({ text: '', cells: said, ...placeOf(r), gap, table, ...(stuck ? { stuck } : {}), ...(within ? {} : { outside: true }) });
        gap = 1;
      }
      return true;
    };
    const shownStyle = el => { const style = getComputedStyle(el); return style.display === 'none' || style.display !== 'contents' && el.checkVisibility && !el.checkVisibility() ? null : style; };
    const cellsOfRow = row => {
      const own = deepAll(row, el => el.matches(CELL)).filter(cell => { for (let n = composedParent(cell); n && n !== row; n = composedParent(n)) if (n.matches(CELL) || n.matches(ROW)) return false; return true; });
      return (own.length ? own : flatChildren(row).filter(child => child.nodeType === 1)).map(el => ({ el, style: shownStyle(el) })).filter(({ style }) => style);
    };
    /** Children in reading order. Those a component has placed itself are taken from top to bottom, and side by side as one row. */
    const inOrder = (node, style) => {
      const list = [];
      for (const child of flatChildren(node)) {
        if (child.nodeType === 3) list.push({ child });
        else if (child.nodeType === 1 && !NOTHING.test(child.localName)) { const own = shownStyle(child); if (own) list.push({ child, own, placed: own.position === 'absolute' || own.transform !== 'none' && own.position !== 'fixed' || Boolean(own.translate) && own.translate !== 'none' }); }
      }
      if (/flex/.test(style.display) && /reverse/.test(style.flexDirection)) list.reverse();
      const placed = list.filter(item => item.placed);
      if (placed.length < 2) return list;
      for (const item of placed) item.r = item.child.getBoundingClientRect();
      const sorted = placed.slice().sort((a, b) => Math.abs(a.r.top - b.r.top) > 1 ? a.r.top - b.r.top : a.r.left - b.r.left), lines = [];
      for (const item of sorted) {
        const last = lines[lines.length - 1], before = last && last[last.length - 1];
        if (before && Math.abs(before.r.top - item.r.top) <= 1 && Math.abs(before.r.height - item.r.height) <= 1 && item.r.left >= before.r.right - 1 && item.r.height > 0) last.push(item); else lines.push([item]);
      }
      const spots = list.map((item, i) => item.placed ? i : -1).filter(i => i >= 0), out = list.map(item => item.placed ? null : item);
      lines.forEach((items, i) => { out[spots[i]] = items.length > 1 ? { row: items } : items[0]; });
      return out.filter(Boolean);
    };
    const walk = (node, style) => {
      if (node.localName === 'details' && !node.open) { for (const el of node.children) if (el.localName === 'summary') { walk(el, getComputedStyle(el)); break; } return; }
      for (const { child, own, row } of inOrder(node, style)) {
        if (row) {
          const r = { left: Math.min(...row.map(item => item.r.left)), right: Math.max(...row.map(item => item.r.right)), top: row[0].r.top, bottom: row[0].r.bottom };
          if (node.matches && !row[0].child.matches(ROW) && sayRow(row.map(item => ({ el: item.child, style: item.own })), r, tableOf(node), 1)) continue;
          for (const item of row) enter(item.child, item.own);
        } else if (child.nodeType === 3) say(child, style); else enter(child, own);
      }
    };
    const tableOf = el => { const table = closestDeep(el, TABLE) || el; if (!tables.has(table)) tables.set(table, tables.size + 1); return tables.get(table); };
    const enter = (child, own) => {
      if (child.localName === 'br') { line += '\\n'; return; }
      const block = !/^(inline|contents|table-cell)/.test(own.display), sticks = own.position === 'sticky' || own.position === 'fixed', held = [stuck, within];
      if (from !== null && within && block && !sticks) { const r = child.getBoundingClientRect(); if (r.height && Math.max(r.bottom, r.top + child.scrollHeight) - corner.top + scroller.scrollTop < from) return; }
      if (within && SOLID.test(child.localName)) { const r = child.getBoundingClientRect(); if (r.height > 8 && r.height < scroller.clientHeight * 2) solid.push([round(r.top - corner.top), round(r.bottom - corner.top)]); }
      const turns = sticks && !stuck || child === scroller && !within;
      if (block || turns) end(child.localName === 'p' ? 2 : 1);
      if (child === scroller && !within) pieces.push({ text: '', x: 0, y: 0, w: 0, h: 0, gap: 0, starts: true });
      stuck = stuck || sticks; within = within || child === scroller;
      const r = own.display === 'table-row' || child.matches(ROW) ? child.getBoundingClientRect() : null, cells = r && cellsOfRow(child);
      if (r && !r.height && cells.length) { const parts = cells.map(({ el }) => el.getBoundingClientRect()); if (sayRow(cells, { left: r.left, right: r.right, top: Math.min(...parts.map(p => p.top)), bottom: Math.max(...parts.map(p => p.bottom)) }, tableOf(child), 6)) { [stuck, within] = held; return; } }
      if (!r || !sayRow(cells, r, tableOf(child), 6)) walk(child, own);
      if (block || turns) end(child.localName === 'p' ? 2 : 1); else if (own.display === 'table-cell') line += '\\t';
      [stuck, within] = held;
    };`;

/**
 * One look at the scroller. `from`: only what reaches below this place in its content is needed. `around`: the text of
 * the document outside the scroller too. null: it is no longer in the document.
 */
export const lookScript = (ref: string, { side, from, around }: { side?: string; from?: number; around?: boolean }) => `(() => {
    ${DEEP_DOM_SOURCE}${REGISTRY_SOURCE}${SCROLL_SOURCE}
    const scroller = registry.at.get(${JSON.stringify(ref)})?.deref(), side = registry.at.get(${JSON.stringify(side ?? '')})?.deref() || null, from = ${JSON.stringify(from ?? null)};
    if (!scroller || !scroller.isConnected || !document.body) return null;
    const corner = cornerOf(scroller), across = side || scroller;
    ${PIECES_SOURCE}
    const start = ${around ? 'document.body' : 'scroller === root ? document.body : scroller'};
    if (start === scroller) within = true;
    walk(start, getComputedStyle(start)); end(1);
    const seen = windowOf(scroller), size = Math.max(1, (seen.right - seen.left) * (seen.bottom - seen.top)), reach = reachOf(scroller), sideways = reachOf(across);
    let canvas = 0;
    for (const el of deepAll(start, item => item.localName === 'canvas')) { const r = el.getBoundingClientRect(); canvas = Math.max(canvas, Math.max(0, Math.min(r.right, seen.right) - Math.max(r.left, seen.left)) * Math.max(0, Math.min(r.bottom, seen.bottom) - Math.max(r.top, seen.top)) / size); }
    return { at: { x: across.scrollLeft, y: scroller.scrollTop }, reach: { ...reach, left: sideways.left, right: sideways.right }, view: { w: across.clientWidth, h: scroller.clientHeight }, size: { w: across.scrollWidth, h: scroller.scrollHeight }, pieces, solid, canvas };
  })()`;
