import { existsSync, readdirSync, statSync, unlinkSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../core/atomicWrite.js';
import type { AuditEvent } from './AuditEvent.js';
import { listLedgerSegments, listRotatedSegments } from './AuditWriter.js';
import { countsAsStep, forEachLine } from './ledgerRead.js';

/**
 * What reads all of the ledger, which can be gigabytes. AuditLog runs these in a thread of their own (core/thread.ts):
 * the segments they change are closed, so nobody appends to them meanwhile.
 */

const timeOf = (line: string): string => { try { return (JSON.parse(line) as AuditEvent).timestamp; } catch { return ''; } };

/** Whether the file that is written now holds an entry older than `cutoff`. */
export function holdsOlder(file: string, cutoff: string): boolean {
  let older = false;
  forEachLine(file, line => { if (!older) { const at = timeOf(line); older = at !== '' && at < cutoff; } });
  return older;
}

export interface Swept { kept: number; removed: number; snapshotsRemoved: number; screenshotsRemoved: number; removedBytes: { steps: number; screenshots: number }; /** The oldest entry left. */ oldest?: string; /** How many steps of `day` went. */ stepsOfDay: number }

/** Removes the entries before `cutoff`, and the snapshots and pictures only they name. The file that is written now is read, not changed. */
export function sweepLedger(directory: string, cutoff: string, day: string, dryRun: boolean): Swept {
  const kept = new Set<string>(), removed = new Set<string>(), snapshots = new Set<string>();
  let oldest: string | undefined, stepsOfDay = 0, lines = 0;
  /** Whether an entry stays. A line that does not parse does, and so does all of a file that cannot be rewritten. */
  const stays = (line: string, fixed: boolean): boolean => {
    let event: AuditEvent;
    try { event = JSON.parse(line) as AuditEvent; } catch { return true; }
    if (!fixed && event.timestamp < cutoff) { removed.add(event.id); lines += Buffer.byteLength(line) + 1; if (countsAsStep(line, day)) stepsOfDay++; return false; }
    if (event.id && kept.has(event.id)) return false;
    kept.add(event.id);
    if (oldest === undefined || event.timestamp < oldest) oldest = event.timestamp;
    if (event.basisSnapshotId) snapshots.add(event.basisSnapshotId);
    const target = event.target as { snapshotId?: string } | undefined;
    if (target?.snapshotId) snapshots.add(target.snapshotId);
    return true;
  };
  const closed = new Set(listRotatedSegments(directory));
  for (const segment of listLedgerSegments(directory)) {
    const left: string[] = [], fixed = !dryRun && !closed.has(segment);
    let dropped = false;
    forEachLine(segment, line => { if (stays(line, fixed)) { if (!dryRun && !fixed) left.push(line); } else dropped = true; });
    if (dryRun || fixed || !dropped) continue;
    if (left.length) atomicWriteFileSync(segment, left.join('\n') + '\n'); else unlinkSync(segment);
  }
  const old = (at: Stats) => at.mtime.toISOString() < cutoff;
  const pages = sweepFolder(join(directory, 'snapshots'), (at, name) => old(at) && !snapshots.has(name.replace(/\.json$/, '')), dryRun);
  const pictures = sweepFolder(join(directory, 'screens'), (at, name) => removed.has(name.replace(/\.(jpg|png)$/, '')) || old(at), dryRun);
  return {
    kept: kept.size, removed: removed.size, stepsOfDay, ...(oldest ? { oldest } : {}),
    snapshotsRemoved: pages.files, screenshotsRemoved: pictures.files, removedBytes: { steps: lines + pages.bytes, screenshots: pictures.bytes }
  };
}

/** Removes the pictures last written before `cutoff` (ms). */
export const sweepScreens = (directory: string, cutoff: number): number => sweepFolder(join(directory, 'screens'), at => at.mtimeMs < cutoff, false).files;

function sweepFolder(folder: string, goes: (at: Stats, name: string) => boolean, dryRun: boolean): { files: number; bytes: number } {
  const removed = { files: 0, bytes: 0 };
  for (const name of existsSync(folder) ? readdirSync(folder) : []) {
    if (name.startsWith('.')) continue;
    const path = join(folder, name);
    // It may have gone by itself since the folder was read.
    try { const at = statSync(path); if (goes(at, name)) { if (!dryRun) unlinkSync(path); removed.files++; removed.bytes += at.size; } } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return removed;
}

/** One entry with its picture: newest segment first, done at the one that holds it. */
export function findInLedger(directory: string, id: string): AuditEvent | undefined {
  const token = JSON.stringify(id);
  let event: AuditEvent | undefined, file: string | undefined;
  for (const segment of listLedgerSegments(directory).reverse()) {
    if (event) break;
    forEachLine(segment, line => {
      try {
        const row = JSON.parse(line) as AuditEvent;
        if (row.id === id) event = row;
        const link = row.action === 'trace.screenshot' ? row.detail as { eventId?: string; file?: string } | undefined : undefined;
        if (link?.eventId === id && link.file) file = link.file;
      } catch { /* torn line */ }
    }, token);
  }
  if (event && file) event.screenshot = file;
  return event;
}
