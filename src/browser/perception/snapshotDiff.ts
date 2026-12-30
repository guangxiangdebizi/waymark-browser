import { createHash } from 'node:crypto';
import type { SnapshotResult } from '../../types.js';
import type { SnapshotParts } from './snapshotView.js';

/** `silent`: the frames that did not answer this capture. What they held before is not known to be gone. */
export interface SnapshotLines { text: string; document: string; silent?: readonly number[] }

/** The lines of some frames in a snapshot, as partsOf in snapshotView.ts lays them out: a part begins with an empty line and its name. */
function linesOfFrames(text: string, frames: readonly number[]): Set<string> {
  const lines = new Set<string>();
  let within = false, begins = false;
  for (const line of text.split('\n')) {
    if (begins) { const [, a, b] = /^Frame (\d+): |^\[(?:modal dialog active|dialog)\] .* in frame (\d+)$/.exec(line) ?? []; within = frames.includes(Number(a ?? b)); }
    begins = !line;
    if (within && line) lines.add(line);
  }
  return lines;
}

// Capturing the same page gives it a new id. Ignore only a Snapshot header in line three,
// exactly as visitLines does. Never equate refs across different documents.
function sameContents(before: string, after: string): boolean {
  if (before === after) return true;
  const first = before.indexOf('\n'), second = before.indexOf('\n', first + 1);
  if (first < 0 || second < 0 || !before.startsWith('Snapshot: ', second + 1) || !after.startsWith('Snapshot: ', second + 1)) return false;
  if (before.slice(0, second + 1) !== after.slice(0, second + 1)) return false;
  const a = before.indexOf('\n', second + 1), b = after.indexOf('\n', second + 1);
  return a < 0 || b < 0 ? a === b : before.slice(a) === after.slice(b);
}

function visitLines(snapshot: SnapshotLines, visit: (key: string, line: string) => void) {
  const counts = new Map<string, number>();
  for (const [i, line] of snapshot.text.split('\n').entries()) {
    if (!line || i === 2 && line.startsWith('Snapshot: ')) continue;
    const ref = /^\[ref=(e\d+)\]/.exec(line)?.[1];
    const key = ref ? `${snapshot.document}:${ref}`
      : i < 2 ? `header:${i}` : `line:${line}`;
    const count = counts.get(key) ?? 0;
    counts.set(key, count + 1);
    visit(`${key}\0${count}`, line);
  }
}

// An empty delta can also mean that lines moved. Only identical content may share a comparison
// baseline: the order of the old lines determines the order of future removals.
function compare(before: SnapshotLines, after: SnapshotLines) {
  const added: string[] = [], changed: string[] = [];
  if (before.document === after.document && sameContents(before.text, after.text)) return { same: true, delta: { added, removed: [], changed } };
  const previous = new Map<string, string>();
  visitLines(before, (key, line) => previous.set(key, line));
  // Each occurrence has a distinct key. Consume matches in the new order, leaving removals in the old order.
  visitLines(after, (key, line) => {
    const old = previous.get(key);
    if (old === undefined) added.push(line);
    else {
      if (old !== line) changed.push(line);
      previous.delete(key);
    }
  });
  const unknown = after.silent?.length ? linesOfFrames(before.text, after.silent) : undefined;
  return { same: false, delta: { added, removed: [...previous.values()].filter(line => !unknown?.has(line)), changed } };
}

export function compareSnapshotLines(before: SnapshotLines, after: SnapshotLines) {
  return compare(before, after).delta;
}

function lineCount(text: string): number {
  let count = 1;
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) count++;
  return count;
}

/** 12-hex-char SHA-256 content tag for `read {ifNoneMatch}` conditional caching. */
export function shortTextHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 12);
}

/** Snapshots whose rest can still be fetched, over all sessions. One can be 100 KB. */
const KEPT_PARTS = 24;

interface SnapshotEntry { snapshotId: string; url: string; lines: SnapshotLines }

/**
 * Per-(session × page) baseline cache enabling `snapshot {since}` incremental deltas
 * and `read {ifNoneMatch}` 304-style empty-body responses without cross-session leakage.
 */
export class SessionPerceptionCache {
  private lastSnap = new Map<string, SnapshotEntry>();
  private byId = new Map<string, SnapshotEntry>();
  private lastRead = new Map<string, string>();
  private kept = new Map<string, { saved: SnapshotResult; parts: SnapshotParts }>();

  private key(sessionKey: string, pageId: number): string {
    return `${sessionKey}\0${pageId}`;
  }

  diffSnapshot(sessionKey: string, pageId: number, saved: SnapshotResult, current: SnapshotLines, since?: string) {
    const slot = this.key(sessionKey, pageId), key = `${slot}\0${saved.id}`;
    const prev = this.lastSnap.get(slot);
    const next: SnapshotEntry = { snapshotId: saved.id, url: saved.url, lines: current };
    this.lastSnap.set(slot, next);
    this.byId.set(key, next);
    if (this.byId.size > 128) {
      const oldest = this.byId.keys().next().value;
      if (oldest) this.byId.delete(oldest);
    }

    const fullLines = lineCount(saved.text);
    const baseline = !since || since === 'last' ? prev : this.byId.get(`${slot}\0${since}`);
    const result = baseline && baseline.lines.document === current.document && (!since || baseline.url === saved.url)
      ? compare(baseline.lines, current) : undefined;
    // The latest capture and each continuation keep their original headers. Only by-id comparisons
    // can reuse the text, and replacing a value in this map leaves its eviction order intact.
    if (result?.same && baseline?.url === saved.url) {
      const shared = this.byId.get(`${slot}\0${baseline.snapshotId}`) ?? baseline;
      this.byId.set(key, { ...next, lines: shared.lines });
    }
    if (!since) {
      const replaces = prev && prev.url === saved.url ? prev.snapshotId : undefined;
      const fresh = result && !result.same ? [...result.delta.added, ...result.delta.changed] : undefined;
      return { mode: 'full' as const, savedChars: 0, fullLines, linesShown: fullLines, replaces, before: prev?.lines, fresh };
    }
    if (!baseline || !result) {
      return { mode: 'full' as const, basisSnapshotId: baseline?.snapshotId, savedChars: 0, fullLines, linesShown: fullLines };
    }
    const { delta } = result;
    if (!delta.added.length && !delta.removed.length && !delta.changed.length) {
      return { mode: 'unchanged' as const, basisSnapshotId: baseline.snapshotId, delta, savedChars: saved.text.length, fullLines, linesShown: 1 };
    }
    if (delta.added.length > 80) {
      return { mode: 'full' as const, basisSnapshotId: baseline.snapshotId, note: `${delta.added.length} lines appeared; full snapshot follows`, savedChars: 0, fullLines, linesShown: fullLines };
    }
    // Count the separators between lines without building a second copy of the delta.
    let deltaChars = -1;
    for (const group of [delta.added, delta.changed, delta.removed]) for (const line of group) deltaChars += line.length + 1;
    return {
      mode: 'delta' as const,
      basisSnapshotId: baseline.snapshotId,
      delta,
      removedRefs: delta.removed.flatMap(line => /^\[ref=(e\d+)\]/.exec(line)?.[1] ?? []),
      savedChars: Math.max(0, saved.text.length - deltaChars),
      fullLines, linesShown: Math.max(1, delta.added.length + delta.changed.length)
    };
  }

  keepParts(sessionKey: string, pageId: number, saved: SnapshotResult, parts: SnapshotParts): void {
    this.kept.set(`${this.key(sessionKey, pageId)}\0${saved.id}`, { saved, parts });
    while (this.kept.size > KEPT_PARTS) this.kept.delete(this.kept.keys().next().value!);
  }

  partsOf(sessionKey: string, pageId: number, id: string): { saved: SnapshotResult; parts: SnapshotParts } | undefined {
    return this.kept.get(`${this.key(sessionKey, pageId)}\0${id}`);
  }

  checkRead(sessionKey: string, pageId: number, readKey: string, clipped: string, ifNoneMatch?: string) {
    const slot = `${this.key(sessionKey, pageId)}\0${readKey}`;
    const prev = this.lastRead.get(slot);
    const hash = shortTextHash(clipped);
    this.lastRead.set(slot, hash);
    const matched = Boolean(ifNoneMatch && (ifNoneMatch === hash || (ifNoneMatch === 'last' && prev === hash)));
    return { hash, unchanged: matched, text: matched ? '' : clipped, savedChars: matched ? clipped.length : 0 };
  }

  forgetPage(pageId: number): void {
    const token = `\0${pageId}`;
    for (const k of [...this.lastSnap.keys()]) if (k.endsWith(token)) this.lastSnap.delete(k);
    for (const k of [...this.byId.keys()]) if (k.includes(`${token}\0`)) this.byId.delete(k);
    for (const map of [this.lastRead, this.kept]) for (const k of [...map.keys()]) if (k.includes(`${token}\0`)) map.delete(k);
  }
}

export function buildIncrementalSnapshotReply(
  saved: SnapshotResult,
  diff: ReturnType<SessionPerceptionCache['diffSnapshot']>,
  opts: { since?: string; echo: Record<string, unknown>; note?: string; unasked?: string; framesCount: number; frames: unknown[]; idle: Record<string, unknown> }
) {
  if (diff.mode === 'unchanged') {
    return { id: saved.id, pageId: saved.pageId, url: saved.url, title: saved.title, hash: saved.hash, unchanged: true, basisSnapshotId: diff.basisSnapshotId, text: '', refs: {}, ...opts.echo, ...(opts.unasked ? { note: [opts.echo.note, opts.unasked].filter(Boolean).join(' ') } : {}), ...opts.idle };
  }
  if (diff.mode === 'delta') {
    return {
      id: saved.id, pageId: saved.pageId, url: saved.url, title: saved.title, hash: saved.hash, unchanged: false, basisSnapshotId: diff.basisSnapshotId,
      added: diff.delta.added, changed: diff.delta.changed, removed: diff.removedRefs, removedLines: diff.delta.removed,
      text: [...diff.delta.added, ...diff.delta.changed].join('\n'), refs: saved.refs, ...opts.echo, ...(opts.unasked ? { note: [opts.echo.note, opts.unasked].filter(Boolean).join(' ') } : {}),
      ...(opts.frames.length ? { frames: opts.frames } : {}), ...opts.idle
    };
  }
  const fullNote = [opts.note, diff.note].filter(Boolean).join(' ');
  return {
    ...saved, ...(diff.replaces ? { replaces: diff.replaces } : {}), ...opts.echo, ...(fullNote ? { note: fullNote } : {}), ...(opts.frames.length ? { frames: opts.frames } : {}),
    ...(opts.since ? { unchanged: false, ...(diff.basisSnapshotId ? { basisSnapshotId: diff.basisSnapshotId } : {}) } : {}),
    ...opts.idle
  };
}
