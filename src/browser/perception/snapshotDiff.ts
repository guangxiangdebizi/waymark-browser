import { createHash } from 'node:crypto';
import type { SnapshotResult } from '../../types.js';

export interface SnapshotLines { text: string; document: string }

function indexLines(snapshot: SnapshotLines) {
  const counts = new Map<string, number>();
  const indexed = new Map<string, string>();
  for (const [i, line] of snapshot.text.split('\n').entries()) {
    if (!line || i === 2 && line.startsWith('Snapshot: ')) continue;
    const ref = /^\[ref=(e\d+)\]/.exec(line)?.[1];
    const key = ref ? `${snapshot.document}:${ref}`
      : i < 2 ? `header:${i}` : `line:${line}`;
    const count = counts.get(key) ?? 0;
    counts.set(key, count + 1);
    indexed.set(`${key}\0${count}`, line);
  }
  return indexed;
}

export function compareSnapshotLines(before: SnapshotLines, after: SnapshotLines) {
  const previous = indexLines(before);
  const current = indexLines(after);
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  for (const [key, line] of current) {
    if (!previous.has(key)) added.push(line);
    else if (previous.get(key) !== line) changed.push(line);
  }
  for (const [key, line] of previous) if (!current.has(key)) removed.push(line);
  return { added, removed, changed };
}

/** 12-hex-char SHA-256 content tag for `read {ifNoneMatch}` conditional caching. */
export function shortTextHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 12);
}

interface SnapshotEntry { snapshotId: string; url: string; lines: SnapshotLines }

/**
 * Per-(session × page) baseline cache enabling `snapshot {since}` incremental deltas
 * and `read {ifNoneMatch}` 304-style empty-body responses without cross-session leakage.
 */
export class SessionPerceptionCache {
  private lastSnap = new Map<string, SnapshotEntry>();
  private byId = new Map<string, SnapshotEntry>();
  private lastRead = new Map<string, string>();

  private key(sessionKey: string, pageId: number): string {
    return `${sessionKey}\0${pageId}`;
  }

  diffSnapshot(sessionKey: string, pageId: number, saved: SnapshotResult, current: SnapshotLines, since?: string) {
    const slot = this.key(sessionKey, pageId);
    const prev = this.lastSnap.get(slot);
    const next: SnapshotEntry = { snapshotId: saved.id, url: saved.url, lines: current };
    this.lastSnap.set(slot, next);
    this.byId.set(`${slot}\0${saved.id}`, next);
    if (this.byId.size > 128) {
      const oldest = this.byId.keys().next().value;
      if (oldest) this.byId.delete(oldest);
    }
    const fullLines = saved.text.split('\n').length;
    if (!since) return { mode: 'full' as const, savedChars: 0, linesShown: fullLines };
    const baseline = since === 'last' ? prev : this.byId.get(`${slot}\0${since}`);
    if (!baseline || baseline.url !== saved.url || baseline.lines.document !== current.document) {
      return { mode: 'full' as const, basisSnapshotId: baseline?.snapshotId, savedChars: 0, linesShown: fullLines };
    }
    const delta = compareSnapshotLines(baseline.lines, current);
    if (!delta.added.length && !delta.removed.length && !delta.changed.length) {
      return { mode: 'unchanged' as const, basisSnapshotId: baseline.snapshotId, delta, savedChars: saved.text.length, linesShown: 1 };
    }
    if (delta.added.length > 80) {
      return { mode: 'full' as const, basisSnapshotId: baseline.snapshotId, note: `${delta.added.length} lines appeared; full snapshot follows`, savedChars: 0, linesShown: fullLines };
    }
    const deltaChars = [...delta.added, ...delta.changed, ...delta.removed].join('\n').length;
    return {
      mode: 'delta' as const,
      basisSnapshotId: baseline.snapshotId,
      delta,
      removedRefs: delta.removed.flatMap(line => /^\[ref=(e\d+)\]/.exec(line)?.[1] ?? []),
      savedChars: Math.max(0, saved.text.length - deltaChars),
      linesShown: Math.max(1, delta.added.length + delta.changed.length)
    };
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
    for (const k of [...this.lastRead.keys()]) if (k.includes(`${token}\0`)) this.lastRead.delete(k);
  }
}

export function buildIncrementalSnapshotReply(
  saved: SnapshotResult,
  diff: ReturnType<SessionPerceptionCache['diffSnapshot']>,
  opts: { since?: string; echo: Record<string, unknown>; note?: string; framesCount: number; frames: unknown[]; idle: Record<string, unknown>; challenge?: unknown }
) {
  const challengeField = opts.challenge ? { challenge: opts.challenge } : {};
  if (diff.mode === 'unchanged') {
    return { id: saved.id, pageId: saved.pageId, url: saved.url, title: saved.title, hash: saved.hash, unchanged: true, basisSnapshotId: diff.basisSnapshotId, text: '', refs: {}, ...opts.echo, ...opts.idle, ...challengeField };
  }
  if (diff.mode === 'delta') {
    return {
      id: saved.id, pageId: saved.pageId, url: saved.url, title: saved.title, hash: saved.hash, unchanged: false, basisSnapshotId: diff.basisSnapshotId,
      added: diff.delta.added, changed: diff.delta.changed, removed: diff.removedRefs, removedLines: diff.delta.removed,
      text: [...diff.delta.added, ...diff.delta.changed].join('\n'), refs: saved.refs, ...opts.echo,
      ...(opts.frames.length ? { frames: opts.frames } : {}), ...opts.idle, ...challengeField
    };
  }
  const fullNote = [opts.note, diff.note].filter(Boolean).join(' ');
  return {
    ...saved, ...opts.echo, ...(fullNote ? { note: fullNote } : {}), ...(opts.frames.length ? { frames: opts.frames } : {}),
    ...(opts.since ? { unchanged: false, ...(diff.basisSnapshotId ? { basisSnapshotId: diff.basisSnapshotId } : {}) } : {}),
    ...opts.idle, ...challengeField
  };
}
