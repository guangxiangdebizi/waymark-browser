import { displayTitle } from '../../core/displayTitle.js';
import type { Captured, CapturedItem } from './captureScript.js';

/**
 * A snapshot as an agent reads it (#103, #185). The capture is always whole: refs, differences and the ledger come from
 * it. What a call gets is a view of it. When not everything fits, the view takes what matters most, an open dialog, then
 * what is on screen, then what is new since the last look, then the rest, and prints that in the order of the page.
 */
export interface SnapshotLine { ref: string; role: string; line: string; stored: string; onScreen: boolean; dialog: boolean; fresh?: boolean }
/** Lines that belong together: the page, a dialog of it, or a frame. `label` names the part where it is spoken of. */
export interface SnapshotPart { label: string; heading: string[]; lines: SnapshotLine[] }
export interface SnapshotParts { head: string[]; parts: SnapshotPart[] }
export interface ViewLimits { scope?: 'all' | 'viewport'; maxElements?: number }
/** `rest` fetches what was left out, from this same capture: the page is not looked at again. */
export interface LeftOut { listed: number; total: number; leftOut: string; rest: string }

export interface CapturedGroup { data: Pick<Captured, 'items' | 'headings' | 'dialogs'>; frame?: { frame: number; url: string; name: string; dialog?: boolean }; describe(item: CapturedItem): { line: string; stored: string } }

/** The parts in reading order. A dialog comes before the page it covers, and so does a frame inside a dialog. */
export function partsOf(place: { title: string; url: string; id: string }, groups: CapturedGroup[]): SnapshotParts {
  const front: SnapshotPart[] = [], back: SnapshotPart[] = [];
  let modal = false;
  for (const { data, frame, describe } of groups) {
    const lineOf = (item: CapturedItem): SnapshotLine => ({ ref: item.ref, role: item.role, ...describe(item), onScreen: item.onScreen !== false, dialog: item.dialog !== undefined || Boolean(frame?.dialog) });
    const where = frame ? `Frame ${frame.frame}` : 'the page';
    (data.dialogs ?? []).forEach((dialog, at) => {
      const lines = data.items.filter(item => item.dialog === at).map(lineOf);
      if (!lines.length && !dialog.modal) return;
      modal ||= dialog.modal;
      front.push({ label: `dialog ${JSON.stringify(dialog.name)}`, heading: ['', `[${dialog.modal ? 'modal dialog active' : 'dialog'}] ${JSON.stringify(dialog.name)}${frame ? ` in frame ${frame.frame}` : ''}`], lines });
    });
    const heading = frame ? ['', `Frame ${frame.frame}: ${frame.url}${frame.name ? ` (name ${JSON.stringify(frame.name)})` : ''}`, ...data.headings] : [...data.headings, ''];
    (frame?.dialog ? front : back).push({ label: where, heading, lines: data.items.filter(item => item.dialog === undefined).map(lineOf) });
  }
  // The header is for reading: the exact title is the result's `title` field (#165).
  const head = [`Page: ${displayTitle(place.title)}`, `URL: ${place.url}`, `Snapshot: ${place.id}`];
  if (front.length) { if (back.length) back[0].heading.unshift('', modal ? 'The page behind the dialog:' : 'The rest of the page:'); } else head.push('');
  return { head, parts: [...front, ...back] };
}

const textOf = ({ head, parts }: SnapshotParts, line: (item: SnapshotLine) => string) => [...head, ...parts.flatMap(part => [...part.heading, ...part.lines.map(line)])].join('\n');
export const fullText = (parts: SnapshotParts) => textOf(parts, item => item.line);
/** What the ledger keeps: never a field's value. */
export const storedText = (parts: SnapshotParts) => textOf(parts, item => item.stored);

/** Marks the lines a difference names, so that a view that has to choose prefers them. */
export function markFresh({ parts }: SnapshotParts, lines: Iterable<string>): void {
  const fresh = new Set(lines);
  if (fresh.size) for (const part of parts) for (const item of part.lines) if (fresh.has(item.line)) item.fresh = true;
}

function rank(item: SnapshotLine, scope: ViewLimits['scope']): number {
  if (scope === 'viewport') return (item.onScreen ? 0 : 3) + (item.dialog ? 0 : item.fresh ? 1 : 2);
  return item.dialog ? 0 : item.onScreen ? 1 : item.fresh ? 2 : 3;
}

/** "180 link, 20 button and 12 others in the page; 4 button in Frame 2": what is missing, in few words. */
function missing(parts: SnapshotPart[], shown: ReadonlySet<SnapshotLine>): string {
  return parts.flatMap(part => {
    const roles = new Map<string, number>();
    for (const item of part.lines) if (!shown.has(item)) roles.set(item.role, (roles.get(item.role) ?? 0) + 1);
    if (!roles.size) return [];
    const counted = [...roles].sort((a, b) => b[1] - a[1]), others = counted.slice(4).reduce((sum, [, count]) => sum + count, 0);
    return [`${counted.slice(0, 4).map(([role, count]) => `${count} ${role}`).join(', ')}${others ? ` and ${others} others` : ''} in ${part.label}`];
  }).join('; ');
}

/** From the line `from` on, in order of importance, as much as the limits and `budget` characters allow. */
export function viewOf(id: string, all: SnapshotParts, limits: ViewLimits & { from?: number; budget?: number } = {}): { text: string; refs: Set<string>; left?: LeftOut } {
  const { scope = 'all', from = 0, maxElements = Infinity, budget = Infinity } = limits;
  const total = all.parts.reduce((n, part) => n + part.lines.length, 0);
  // Walk the fixed priorities in page order. Only a continuation may go past the viewport.
  // Keep just the selected lines and the preceding ones needed for the missing counts.
  // A first viewport with no visible controls issues a continuation at offset zero.
  const priorities = scope === 'viewport' ? (limits.from === undefined ? 3 : 6) : 4;
  const shown = new Set<SnapshotLine>(), preceding = from ? new Set<SnapshotLine>() : undefined;
  const begun = new Set<SnapshotPart>(), refs = new Set<string>();
  const sizeOf = (text: string) => JSON.stringify(text).length;
  let used = sizeOf(all.head.join('\n'));
  select: for (let priority = 0; priority < priorities; priority++) {
    for (const part of all.parts) for (const item of part.lines) {
      if (rank(item, scope) !== priority) continue;
      if (preceding && preceding.size < from) { preceding.add(item); continue; }
      if (shown.size >= maxElements) break select;
      if (budget !== Infinity) {
        const cost = sizeOf(item.line) + (begun.has(part) ? 0 : sizeOf(part.heading.join('\n')));
        if (shown.size && used + cost > budget) break select;
        used += cost;
      }
      begun.add(part); shown.add(item); refs.add(item.ref);
    }
  }
  // A dialog without controls is said all the same: it is what the page waits for.
  const parts = all.parts.filter(part => begun.has(part) || !from && !part.lines.length).map(part => ({ ...part, lines: part.lines.filter(item => shown.has(item)) }));
  const next = from + shown.size;
  const text = fullText({ head: all.head, parts: parts.length || total ? parts : all.parts });
  if (next >= total) return { text, refs };
  if (preceding) for (const item of shown) preceding.add(item);
  return { text, refs, left: { listed: shown.size, total, leftOut: missing(all.parts, preceding ?? shown), rest: `${id}@${scope === 'viewport' ? 'v' : ''}${next}` } };
}

/** The handle that viewOf gives out, taken apart; undefined when it is none. */
export function restOf(handle: string): { id: string; scope: ViewLimits['scope']; from: number } | undefined {
  const [, id, scope, from] = /^([\w-]+)@(v?)(\d+)$/.exec(handle) ?? [];
  return id ? { id, scope: scope ? 'viewport' : 'all', from: Number(from) } : undefined;
}
