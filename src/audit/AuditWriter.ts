import { appendFileSync, closeSync, existsSync, fstatSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { appendFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { atomicRename, atomicWriteFile } from '../core/atomicWrite.js';

export interface AuditWriterOptions {
  maxSegmentBytes: number;
  maxSegments: number;
  flushIntervalMs: number;
  maxSnapshots: number;
  maxScreenshots: number;
  maxScreenshotBytes: number;
}

/** Files of a media folder that a limit removed, and which one: the ledger tells what is no longer there (#89). */
export interface Eviction { folder: 'snapshots' | 'screens'; removed: number; freedBytes: number; setting: string; limit: number; oldestKept?: string }

export const DEFAULT_WRITER_OPTIONS: AuditWriterOptions = {
  maxSegmentBytes: 10 * 1024 * 1024,
  // 0 = keep every segment: audit.retentionDays owns history (docs/provenance.md), size only bounds each file.
  maxSegments: 0,
  flushIntervalMs: 60,
  // 0 = no count cap: snapshots are the basis of recorded steps, so audit.retentionDays owns them too.
  maxSnapshots: 0,
  // 0 = no count cap: audit.screenshotRetentionDays (default 14) prunes; task thumbnails point at these files.
  maxScreenshots: 0,
  // Pictures are evidence: at about 100 KB each this is some 20,000 of them, far more than two ordinary weeks. 0 = no limit.
  maxScreenshotBytes: 2 * 1024 ** 3,
};

const FLUSH_BYTES = 64 * 1024;
/** After a failed write (disk full, folder locked) lines wait for a retry; past this the oldest are dropped. */
const MAX_PENDING_BYTES = 8 * 1024 * 1024;
const RETRY_MS = 1000;
const activeWriters = new Map<string, AuditWriter>();
let exitRegistered = false;
let rotateCounter = 0;

function ensureExitHook(): void {
  if (exitRegistered) return;
  exitRegistered = true;
  process.once('exit', () => {
    for (const writer of activeWriters.values()) {
      try { writer.flushSync(); } catch { /* process exiting */ }
    }
  });
}

/** Lines recorded in this process that may not be on disk yet (queued or mid-write); readers add them, by event id. */
export function pendingLines(directory: string): string[] {
  return activeWriters.get(resolve(directory))?.pending() ?? [];
}

function endsTorn(path: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size, last = Buffer.alloc(1);
    return size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
  } catch { return false; } finally { if (fd !== undefined) closeSync(fd); }
}

function parseRotatedOrder(file: string): number | undefined {
  const mono = /^events\.seg-(\d+)-(\d+)\.jsonl$/.exec(file);
  if (mono) return Number(mono[1]) * 1000 + (Number(mono[2]) % 1000);
  const legacy = /^events\.(\d+)\.jsonl$/.exec(file);
  if (legacy) return -Number(legacy[1]);
  return undefined;
}

/** Existing rotated + active ledger files in chronological order (oldest first, active `events.jsonl` last). */
export function listLedgerSegments(directory: string): string[] {
  const rotated = listRotatedSegments(directory);
  const active = join(directory, 'events.jsonl');
  if (existsSync(active)) rotated.push(active);
  return rotated;
}

/** The closed ones alone: nobody appends to them any more. */
export function listRotatedSegments(directory: string): string[] {
  const segments: Array<{ order: number; mtimeMs: number; path: string }> = [];
  if (existsSync(directory)) {
    for (const file of readdirSync(directory)) {
      const order = parseRotatedOrder(file);
      if (order === undefined) continue;
      const path = join(directory, file);
      let mtimeMs = 0;
      try { mtimeMs = statSync(path).mtimeMs; } catch { continue; }
      segments.push({ order, mtimeMs, path });
    }
  }
  segments.sort((a, b) => (a.order >= 0 && b.order >= 0 ? a.order - b.order : a.order < 0 && b.order < 0 ? a.order - b.order : a.mtimeMs - b.mtimeMs));
  return segments.map(item => item.path);
}

/**
 * Read the newest `maxLines` lines from the tail of a file by seeking backward from EOF in 64 KiB byte chunks,
 * splitting strictly on raw `0x0A` (`\n`) bytes so multi-byte UTF-8 characters at chunk boundaries never corrupt.
 */
export function readFileTailLines(path: string, maxLines: number): string[] {
  if (!existsSync(path) || maxLines <= 0) return [];
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    if (size === 0) return [];
    const chunkSize = 64 * 1024;
    const chunks: Buffer[] = [];
    let pos = size;
    let newlines = 0;
    while (pos > 0 && newlines <= maxLines + 2) {
      const toRead = Math.min(chunkSize, pos);
      pos -= toRead;
      const buf = Buffer.allocUnsafe(toRead);
      const bytesRead = readSync(fd, buf, 0, toRead, pos);
      if (bytesRead <= 0) break;
      const slice = bytesRead === toRead ? buf : buf.subarray(0, bytesRead);
      chunks.push(slice);
      for (let i = 0; i < slice.length; i++) if (slice[i] === 0x0a) newlines++;
    }
    chunks.reverse();
    const combined = Buffer.concat(chunks);
    let startOffset = 0;
    if (pos > 0) {
      const firstNl = combined.indexOf(0x0a);
      startOffset = firstNl >= 0 ? firstNl + 1 : combined.length;
    }
    const lines: string[] = [];
    let lineStart = startOffset;
    for (let i = startOffset; i < combined.length; i++) {
      if (combined[i] === 0x0a) {
        const end = i > lineStart && combined[i - 1] === 0x0d ? i - 1 : i;
        if (end > lineStart) lines.push(combined.toString('utf8', lineStart, end));
        lineStart = i + 1;
      }
    }
    if (lineStart < combined.length) {
      const end = combined[combined.length - 1] === 0x0d ? combined.length - 1 : combined.length;
      if (end > lineStart) lines.push(combined.toString('utf8', lineStart, end));
    }
    return lines.length > maxLines ? lines.slice(lines.length - maxLines) : lines;
  } finally {
    closeSync(fd);
  }
}

/**
 * Appends ledger lines off the main thread in batches. Until a batch is on disk its lines stay visible through
 * pending(), so a reader never waits for, reorders or races the append; every reader drops repeats by event id.
 */
export class AuditWriter {
  private readonly dirKey: string;
  private readonly eventsPath: string;
  private options: AuditWriterOptions;
  private queue: string[] = [];
  private queuedBytes = 0;
  /** The batch an append in flight is writing. */
  private writing: string[] = [];
  private activeBytes = 0;
  private torn: boolean;
  private timer?: ReturnType<typeof setTimeout>;
  private flushing?: Promise<boolean>;
  private warned = false;
  private snapshotWrites = 0;
  private screenshotWrites = 0;
  private screenshotBytes = 0;
  /** Told of every removal by a limit. */
  onEvicted?: (eviction: Eviction) => void;
  private readonly evicting = new Set<string>();
  private readonly inflightFiles = new Set<Promise<void>>();

  private constructor(directory: string) {
    this.dirKey = directory;
    this.eventsPath = join(this.dirKey, 'events.jsonl');
    this.options = { ...DEFAULT_WRITER_OPTIONS };
    ensureExitHook();
    this.activeBytes = existsSync(this.eventsPath) ? statSync(this.eventsPath).size : 0;
    this.torn = endsTorn(this.eventsPath);
  }

  /** One writer per ledger folder in this process: two logs over one folder append through one queue. */
  static for(directory: string): AuditWriter {
    const key = resolve(directory);
    let writer = activeWriters.get(key);
    if (!writer) activeWriters.set(key, writer = new AuditWriter(key));
    return writer;
  }

  configure(options: Partial<AuditWriterOptions>): void {
    this.options = { ...this.options, ...options };
  }

  pending(): string[] { return [...this.writing, ...this.queue].map(line => line.trimEnd()); }

  enqueue(line: string): void {
    const withNewline = line.endsWith('\n') ? line : line + '\n';
    this.queue.push(withNewline);
    this.queuedBytes += Buffer.byteLength(withNewline, 'utf8');
    if (this.warned) this.schedule(RETRY_MS);
    else if (this.queuedBytes >= FLUSH_BYTES) {
      this.clearTimer();
      void this.flush();
    } else this.schedule(this.options.flushIntervalMs);
  }

  private schedule(ms: number): void {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = undefined; void this.flush(); }, Math.max(5, ms));
    this.timer.unref?.();
  }

  private clearTimer(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
  }

  /** Write everything queued. Never rejects: a failed batch goes back to the front of the queue and is retried. */
  async flush(): Promise<void> {
    this.clearTimer();
    while (this.queue.length > 0 || this.flushing) {
      if (!await (this.flushing ?? this.startBatch())) break;
    }
    if (this.inflightFiles.size) await Promise.allSettled([...this.inflightFiles]);
  }

  private startBatch(): Promise<boolean> {
    const batch = this.queue, bytes = this.queuedBytes;
    this.writing = batch;
    this.queue = [];
    this.queuedBytes = 0;
    const run = this.writeBatch(batch.join(''), bytes).then(() => { this.warned = false; return true; }, error => {
      if (!this.warned) console.warn(`[waymark] could not write the audit ledger, retrying: ${error instanceof Error ? error.message : String(error)}`);
      this.warned = true;
      this.queue = [...batch, ...this.queue];
      this.queuedBytes += bytes;
      while (this.queuedBytes > MAX_PENDING_BYTES && this.queue.length > 1) this.queuedBytes -= Buffer.byteLength(this.queue.shift()!, 'utf8');
      this.schedule(RETRY_MS);
      return false;
    }).finally(() => { this.writing = []; this.flushing = undefined; });
    this.flushing = run;
    return run;
  }

  /** Only for process exit, when no later tick is coming. A batch still in flight is written again (readers drop repeats). */
  flushSync(): void {
    this.clearTimer();
    const lines = [...this.writing, ...this.queue];
    if (!lines.length || !existsSync(this.dirKey)) return;
    this.queue = [];
    this.queuedBytes = 0;
    appendFileSync(this.eventsPath, (this.torn ? '\n' : '') + lines.join(''));
    this.torn = false;
  }

  /** What is on disk so far goes into a closed segment; the next entry starts a new file. */
  async closeSegment(): Promise<void> {
    await this.flush();
    while (this.flushing) await this.flushing;
    if (!this.activeBytes) return;
    this.flushing = this.rotate().then(() => true).finally(() => { this.flushing = undefined; });
    await this.flushing;
  }

  private nextSegmentPath(): string {
    rotateCounter = (rotateCounter + 1) % 1000;
    return join(this.dirKey, `events.seg-${Date.now()}-${String(rotateCounter).padStart(3, '0')}.jsonl`);
  }

  private async writeBatch(batch: string, bytes: number): Promise<void> {
    const limit = this.options.maxSegmentBytes;
    if (limit > 0 && this.activeBytes > 0 && this.activeBytes + bytes > limit) await this.rotate();
    // Glued to a torn last line, the first new entry would be lost with it.
    await appendFile(this.eventsPath, this.torn ? '\n' + batch : batch, 'utf8');
    this.torn = false;
    this.activeBytes += bytes;
    if (limit > 0 && this.activeBytes >= limit) await this.rotate();
  }

  /** Give the active file an immutable name. If that fails (a lock), appending goes on and the next limit tries again. */
  private async rotate(): Promise<void> {
    await atomicRename(this.eventsPath, this.nextSegmentPath()).then(() => { this.torn = false; }, () => undefined);
    this.activeBytes = 0;
    const keep = this.options.maxSegments;
    if (keep <= 0) return;
    const rotated = listRotatedSegments(this.dirKey);
    for (const old of rotated.slice(0, Math.max(0, rotated.length - keep))) {
      await unlink(old).then(() => console.warn(`[waymark] audit.maxSegments removed ${basename(old)}`), () => undefined);
    }
  }

  private track(work: Promise<unknown>, onDone: () => void): void {
    const task: Promise<void> = work.then(() => undefined, () => undefined).finally(() => { onDone(); this.inflightFiles.delete(task); });
    this.inflightFiles.add(task);
  }

  writeSnapshotAsync(filePath: string, payload: string, onDone: () => void): void {
    this.track(atomicWriteFile(filePath, payload), onDone);
    if (++this.snapshotWrites % 100 === 0) void this.evictExcessFiles('snapshots', this.options.maxSnapshots);
  }

  /** Through a temporary name: someone told of the file never reads half of it. */
  writeScreenshotAsync(filePath: string, bytes: Buffer, onDone: () => void): void {
    const temporary = join(dirname(filePath), `.${basename(filePath)}.tmp`);
    this.track(writeFile(temporary, bytes).then(() => atomicRename(temporary, filePath)), onDone);
    this.countScreenshot(bytes.length);
  }

  /** Look at the limits after every hundred pictures, and after a twentieth of the room was used. */
  countScreenshot(bytes: number): void {
    this.screenshotBytes += bytes;
    const { maxScreenshots, maxScreenshotBytes } = this.options;
    if (++this.screenshotWrites % 100 !== 0 && !(maxScreenshotBytes > 0 && this.screenshotBytes >= maxScreenshotBytes / 20)) return;
    this.screenshotBytes = 0;
    void this.evictExcessFiles('screens', maxScreenshots, maxScreenshotBytes);
  }

  /** Keep the newest files of a media folder, at most `maxCount` and `maxBytes` (0 = all). Off the main thread: a folder can hold 10k files. */
  async evictExcessFiles(folderName: 'snapshots' | 'screens', maxCount: number, maxBytes = 0): Promise<number> {
    if ((maxCount <= 0 && maxBytes <= 0) || this.evicting.has(folderName)) return 0;
    this.evicting.add(folderName);
    let removed = 0;
    try {
      const folder = join(this.dirKey, folderName);
      const names = (await readdir(folder)).filter(name => !name.startsWith('.'));
      if (maxBytes <= 0 && names.length <= maxCount) return 0;
      const entries: Array<{ path: string; mtimeMs: number; size: number }> = [];
      for (let i = 0; i < names.length; i += 64) {
        entries.push(...await Promise.all(names.slice(i, i + 64).map(async name => {
          const path = join(folder, name);
          const info = await stat(path).catch(() => undefined);
          return { path, mtimeMs: info?.mtimeMs ?? 0, size: info?.size ?? 0 };
        })));
      }
      entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
      let kept = 0, bytes = 0;
      while (kept < entries.length && (maxCount <= 0 || kept < maxCount) && (maxBytes <= 0 || kept === 0 || bytes + entries[kept].size <= maxBytes)) bytes += entries[kept++].size;
      const full = maxCount > 0 && kept === maxCount;
      let freedBytes = 0;
      for (const item of entries.slice(kept)) await unlink(item.path).then(() => { removed++; freedBytes += item.size; }, () => undefined);
      if (removed) this.onEvicted?.({ folder: folderName, removed, freedBytes, ...(full ? { setting: folderName === 'screens' ? 'audit.maxScreenshots' : 'audit.maxSnapshots', limit: maxCount } : { setting: 'audit.maxScreenshotBytes', limit: maxBytes }),
        ...(kept ? { oldestKept: new Date(entries[kept - 1].mtimeMs).toISOString() } : {}) });
    } catch { /* the folder is not there yet */ }
    finally { this.evicting.delete(folderName); }
    return removed;
  }
}
