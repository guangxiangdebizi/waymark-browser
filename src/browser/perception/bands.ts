import type { Cell, Look, Piece } from './scrollScripts.js';

/** The arithmetic of a walk through a scroller (walkThrough.ts): what one look covers, and what several beside each other say together. */

/** Of the window, what stays in view from one look to the next, so that the two can be put together. */
const SHARED = 0.2;
/** An empty stretch higher than this ends what is taken to be there already; what is below is gone to. */
const HOLE = 0.1;
/** An empty stretch that takes this much of the window means the page has not drawn it yet. */
const BLANK = 0.35;
const NEAR = 2;
const near = (a: number, b: number) => Math.abs(a - b) <= NEAR;
type Span = [from: number, to: number];

/** How far the spans reach from `from` on without a hole larger than `hole`. */
function reachOf(spans: readonly Span[], from: number, hole: number): number {
  let end = from;
  for (const [start, stop] of spans.filter(([, to]) => to > from).sort((a, b) => a[0] - b[0])) { if (start > end + hole) break; end = Math.max(end, stop); }
  return end;
}
/** The largest empty stretch between `from` and `to`. */
function holeIn(spans: readonly Span[], from: number, to: number): number {
  let end = from, most = 0;
  for (const [start, stop] of spans.filter(([a, b]) => b > from && a < to).sort((a, b) => a[0] - b[0])) { most = Math.max(most, start - end); end = Math.max(end, stop); }
  return Math.max(most, to - end);
}

const flows = (look: Look) => look.pieces.filter(piece => !piece.stuck && !piece.outside && !piece.starts);
const heights = (look: Look): Span[] => [...flows(look).map(({ y, h }): Span => [y, y + h]), ...look.solid];
const widths = (look: Look): Span[] => look.pieces.filter(piece => !piece.outside && piece.cells && piece.y < look.view.h && piece.y + piece.h > 0).flatMap(piece => piece.cells!.filter(cell => !cell.held).map(({ x, w }): Span => [x, x + w]));

/** Where to stand next: as far down as the content is there without a hole, less what the two looks have to share. undefined: at the bottom. */
export function nextDown(look: Look): number | undefined {
  const { at, reach, view } = look;
  if (at.y >= reach.bottom - 1) return undefined;
  return Math.min(reach.bottom, Math.floor(at.y + reachOf(heights(look), view.h, view.h * HOLE) - view.h * SHARED));
}

/** The same sideways. undefined: at the far side, or everything up to there is on the page already. */
export function nextAcross(look: Look): number | undefined {
  const { at, reach, view, size } = look, spans = widths(look);
  if (reach.left < 0) return at.x <= reach.left + 1 ? undefined : Math.max(reach.left, Math.ceil(at.x - view.w * (1 - SHARED)));
  if (at.x >= reach.right - 1 || !spans.length) return undefined;
  const end = reachOf(spans, view.w, view.w * SHARED);
  return at.x + end >= size.w - view.w * SHARED ? undefined : Math.min(reach.right, Math.floor(at.x + end - view.w * SHARED));
}

/** A good part of the window has nothing in it, so there may be more to come. `sideways`: columns can be missing as well. */
export function isBlank(look: Look, sideways: boolean): boolean {
  const { view, at, size, reach } = look, end = Math.min(view.h, size.h + reach.top - at.y), spans = sideways && size.w > view.w + 1 ? widths(look) : [];
  return holeIn(heights(look), 0, end) > view.h * BLANK || spans.length > 0 && holeIn(spans, 0, Math.min(view.w, size.w - Math.abs(at.x))) > view.w * BLANK;
}

/** What a person has at the top of the window: the first lines there, and how far down the first one is. */
export interface Mark { lines: string[]; top: number }
export function markOf(look: Look): Mark | undefined {
  const seen = flows(look).filter(({ y, h }) => y + h > 0 && y < look.view.h).slice(0, 3);
  return seen.length ? { lines: seen.map(wordsOf), top: seen[0].y } : undefined;
}
/** Where in the content those lines are in this look; of several places the one nearest to `close`. */
export function placeOf({ lines }: Mark, look: Look, close: number): number | undefined {
  const all = flows(look);
  return all.filter((_, i) => lines.every((line, n) => all[i + n] && wordsOf(all[i + n]) === line)).map(({ y }) => y + look.at.y).sort((a, b) => Math.abs(a - close) - Math.abs(b - close))[0];
}

const wordsOf = ({ text, cells }: Piece) => cells ? cells.map(cell => cell.text).join('\t') : text;
/** Two looks in a row are the same. A clock that ticks or one thing that moves does not count. */
export function alike(a: Look, b: Look): boolean {
  if (!near(a.at.y, b.at.y) || !near(a.at.x, b.at.x)) return false;
  const nameOf = (piece: Piece) => `${Math.round(piece.x)},${Math.round(piece.y)}|${wordsOf(piece)}`, before = new Set(a.pieces.map(nameOf));
  const other = b.pieces.filter(piece => !before.has(nameOf(piece))).length;
  return other + Math.max(0, a.pieces.length - b.pieces.length) <= Math.max(1, b.pieces.length * 0.05);
}

interface Placed extends Cell { /** Where on the screen it was seen, for what does not move sideways. */ seen: number; pinned?: boolean }
type Row = Omit<Piece, 'cells'> & { cells: Placed[] };

/**
 * One text for a band of rows that was looked at from left to right. Cells are the same when they stand in the same place of
 * the content. A row whose fixed cells are where they were is a pinned column; one whose cells have moved, as a header that is
 * scrolled along, has new ones. Rows of one table on one line belong together, wherever the component keeps them.
 */
export function unite(looks: readonly Look[]): Piece[] {
  const out: Piece[] = [], rowAt = (piece: Piece, table: boolean) => out.find(other => Boolean(other.cells) && near(other.y, piece.y) && near(other.h, piece.h) && Boolean(other.outside) === Boolean(piece.outside) && (!table || other.table === piece.table)) as Row | undefined;
  looks.forEach(({ pieces, at }, n) => {
    for (const piece of pieces) {
      if (!piece.cells) {
        if (n && (piece.starts || out.some(other => !other.cells && other.text === piece.text && near(other.y, piece.y) && (near(other.x, piece.x) || near(other.x, piece.x + at.x))))) continue;
        insert(out, { ...piece, x: piece.x + at.x }, n > 0);
        continue;
      }
      const row = rowAt(piece, !n), cells = piece.cells.map((cell): Placed => ({ ...cell, seen: cell.x }));
      if (!row) { insert(out, { ...piece, cells: cells.map(cell => ({ ...cell, x: cell.x + at.x })) }, n > 0); continue; }
      join(row, cells, at.x, n > 0);
    }
  });
  return out.map(piece => piece.cells ? { ...piece, text: lineOf(piece.cells as Placed[], looks[0].view.w) } : piece).filter(piece => piece.text.trim() || piece.starts);
}

function insert(out: Piece[], piece: Piece, late: boolean): void {
  const at = late ? out.findLastIndex(other => !other.starts && Boolean(other.outside) === Boolean(piece.outside) && other.y <= piece.y + NEAR) : -1;
  if (at < 0) out.push(piece); else out.splice(at + 1, 0, piece);
}

function join(row: Row, cells: Placed[], across: number, moved: boolean): void {
  const held = cells.filter(cell => cell.held), before = row.cells.filter(cell => cell.held);
  const stays = moved && held.every(cell => before.some(other => near(other.seen, cell.seen) && other.text === cell.text));
  for (const cell of cells) {
    if (cell.held && stays) { for (const other of before) if (near(other.seen, cell.seen)) other.pinned = true; continue; }
    const x = cell.x + across, same = row.cells.find(other => near(other.x, x) && near(other.w, cell.w));
    if (!same) row.cells.push({ ...cell, x });
    else { if (cell.text) same.text = cell.text; same.seen = cell.seen; }
  }
}

/** The cells of a row in one line, the pinned ones at the side they are pinned to. */
function lineOf(cells: readonly Placed[], width: number): string {
  const placeOf = ({ pinned, seen, x }: Placed) => pinned ? seen < width / 2 ? -1e9 + seen : 1e9 + seen : x;
  return cells.slice().sort((a, b) => placeOf(a) - placeOf(b)).map(({ text }) => text).join('\t');
}
