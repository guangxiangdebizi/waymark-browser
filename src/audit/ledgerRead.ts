import { closeSync, createReadStream, fstatSync, openSync, readSync } from 'node:fs';
import type { AuditEvent } from './AuditEvent.js';

/** Whether a raw ledger line is one of `day`'s successful or failed steps (older than `before`, when given). */
export function countsAsStep(line: string, day: string, before?: string): boolean {
  const at = line.indexOf('"timestamp":"');
  if (at < 0 || !line.startsWith(day, at + 13) || before !== undefined && line.slice(at + 13, at + 13 + before.length) >= before) return false;
  return /"status":"(success|failure)"/.test(line) && !/"action":"(mcp\.call|trace\.screenshot)"/.test(line);
}

/** Keep the last N payloads, or visit each one as it arrives without retaining it. */
export type LedgerOutput = number | ((event: AuditEvent) => void);

/** Entries from `since` on, each once. Later screenshot links attach only to the events still held here. */
export class LedgerWindow {
  private readonly rows: AuditEvent[] = [];
  private readonly byId = new Map<string, AuditEvent | undefined>();
  private oldest = 0;

  constructor(
    private readonly since = '',
    private readonly filter?: (event: AuditEvent) => boolean,
    private readonly output: LedgerOutput = Infinity,
  ) {}

  get events(): AuditEvent[] {
    return this.oldest ? this.rows.slice(this.oldest).concat(this.rows.slice(0, this.oldest)) : this.rows;
  }

  add(line: string): void {
    if (!line) return;
    if (this.since) {
      const at = line.indexOf('"timestamp":"');
      if (at >= 0 && line.slice(at + 13, at + 13 + this.since.length) < this.since) return;
    }
    let event: AuditEvent;
    try {
      event = JSON.parse(line) as AuditEvent;
      if (typeof this.output !== 'function') return this.push(event);
    } catch { /* torn or malformed ledger row */ return; }
    // Exceptions from a visitor must reach its caller.
    if (event != null) this.push(event);
  }

  push(event: AuditEvent): void {
    if (event.action === 'trace.screenshot') {
      const detail = event.detail as { eventId?: string; file?: string } | undefined;
      const owner = detail?.eventId ? this.byId.get(detail.eventId) : undefined;
      if (owner && detail?.file) owner.screenshot = detail.file;
      return;
    }
    if (event.id && this.byId.has(event.id) || this.filter && !this.filter(event)) return;
    if (typeof this.output === 'function') {
      if (event.id) this.byId.set(event.id, undefined);
      this.output(event);
      return;
    }
    // The first matching row wins even when it has left the ring. Keep its id, never its payload.
    if (!(this.output > 0)) return;
    if (this.rows.length < this.output) this.rows.push(event);
    else {
      const previous = this.rows[this.oldest];
      if (previous.id) this.byId.set(previous.id, undefined);
      this.rows[this.oldest] = event;
      this.oldest = (this.oldest + 1) % this.output;
    }
    if (event.id) this.byId.set(event.id, event);
  }
}

const LF = 0x0a, CR = 0x0d;

/** How an entry names something: `"action":"history.visit"`. Entries are written by JSON.stringify, so one that has it holds these very bytes. */
export const entryWith = (field: 'action' | 'taskId', value: string): string => `"${field}":${JSON.stringify(value)}`;

/**
 * Takes chunks of a file apart into lines. With `having` only the lines that hold these words are decoded: looking for
 * them in the bytes takes a tenth of the time that parsing every entry does.
 */
class Lines {
  private rest?: Buffer;
  private readonly words?: Buffer;

  constructor(private readonly fn: (line: string) => void, having?: string) { if (having) this.words = Buffer.from(having); }

  take(chunk: Buffer): void {
    const bytes = this.rest ? Buffer.concat([this.rest, chunk]) : chunk, whole = bytes.lastIndexOf(LF) + 1;
    this.each(bytes.subarray(0, whole));
    // A copy: the chunk may be filled anew.
    this.rest = whole < bytes.length ? Buffer.from(bytes.subarray(whole)) : undefined;
  }

  end(): void { if (this.rest) this.each(this.rest); }

  private each(bytes: Buffer): void {
    for (let from = 0; from < bytes.length;) {
      const at = this.words ? bytes.indexOf(this.words, from) : from;
      if (at < 0) return;
      const start = this.words ? bytes.lastIndexOf(LF, at) + 1 : at, next = bytes.indexOf(LF, at), end = next < 0 ? bytes.length : next;
      const last = end > start && bytes[end - 1] === CR ? end - 1 : end;
      if (last > start) this.fn(bytes.toString('utf8', start, last));
      from = end + 1;
    }
  }
}

/** Calls `fn` for every line, reading in chunks so a large ledger is never held in memory as one string. `file` is a path, or an open file that stays open. */
export function forEachLine(file: string | number, fn: (line: string) => void, having?: string): void {
  let fd: number;
  try { fd = typeof file === 'number' ? file : openSync(file, 'r'); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  try {
    const buffer = Buffer.alloc(1 << 20), lines = new Lines(fn, having);
    let position = 0;
    const size = fstatSync(fd).size;
    while (position < size) {
      const read = readSync(fd, buffer, 0, buffer.length, position);
      if (read <= 0) break;
      position += read;
      lines.take(buffer.subarray(0, read));
    }
    lines.end();
  } finally { if (fd !== file) closeSync(fd); }
}

/** The same without blocking: each 256 KiB chunk is its own tick. `file` is a path, or an open file to read and close. */
export async function forEachLineAsync(file: string | number, fn: (line: string) => void, having?: string): Promise<void> {
  const stream = createReadStream(typeof file === 'string' ? file : '', { highWaterMark: 256 * 1024, ...(typeof file === 'number' ? { fd: file } : {}) }), lines = new Lines(fn, having);
  for await (const chunk of stream as AsyncIterable<Buffer>) lines.take(chunk);
  lines.end();
}

/** The ledger as it is at one moment, for a thread to read (AuditLog.aside). `active`: the file that is written now, which whoever made this has open and closes. */
export interface LedgerCut { since: string; files: string[]; active?: number; pending: string[] }

/** Its entries, each once. The files are read in one go: only for a thread. */
export function eventsOf({ since, files, active, pending }: LedgerCut): AuditEvent[] {
  const window = new LedgerWindow(since), add = (line: string) => window.add(line);
  for (const file of files) forEachLine(file, add);
  if (active !== undefined) forEachLine(active, add);
  pending.forEach(add);
  return window.events;
}
