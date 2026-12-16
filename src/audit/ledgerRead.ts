import { closeSync, createReadStream, existsSync, fstatSync, openSync, readSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import type { AuditEvent } from './AuditEvent.js';

/** Whether a raw ledger line is one of `day`'s successful or failed steps (older than `before`, when given). */
export function countsAsStep(line: string, day: string, before?: string): boolean {
  const at = line.indexOf('"timestamp":"');
  if (at < 0 || !line.startsWith(day, at + 13) || before !== undefined && line.slice(at + 13, at + 13 + before.length) >= before) return false;
  return /"status":"(success|failure)"/.test(line) && !/"action":"(mcp\.call|trace\.screenshot)"/.test(line);
}

/** Entries from `since` on, each once, with their screenshot links attached. Lines before `since` are not even parsed. */
export class LedgerWindow {
  readonly events: AuditEvent[] = [];
  private readonly byId = new Map<string, AuditEvent>();

  constructor(private readonly since = '', private readonly filter?: (event: AuditEvent) => boolean) {}

  add(line: string): void {
    if (!line) return;
    if (this.since) {
      const at = line.indexOf('"timestamp":"');
      if (at >= 0 && line.slice(at + 13, at + 13 + this.since.length) < this.since) return;
    }
    try { this.push(JSON.parse(line) as AuditEvent); } catch { /* torn line */ }
  }

  push(event: AuditEvent): void {
    if (event.action === 'trace.screenshot') {
      const detail = event.detail as { eventId?: string; file?: string } | undefined;
      const owner = detail?.eventId ? this.byId.get(detail.eventId) : undefined;
      if (owner && detail?.file) owner.screenshot = detail.file;
      return;
    }
    if (event.id && this.byId.has(event.id) || this.filter && !this.filter(event)) return;
    this.events.push(event);
    if (event.id) this.byId.set(event.id, event);
  }
}

/** Calls `fn` for every line, reading in chunks so a large ledger is never held in memory as one string. */
export function forEachLine(path: string, fn: (line: string) => void): void {
  if (!existsSync(path)) return;
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(1 << 20);
    const decoder = new StringDecoder('utf8');
    let rest = '';
    let position = 0;
    const size = fstatSync(fd).size;
    while (position < size) {
      const read = readSync(fd, buffer, 0, buffer.length, position);
      if (read <= 0) break;
      position += read;
      const parts = (rest + decoder.write(buffer.subarray(0, read))).split(/\r?\n/);
      rest = parts.pop() ?? '';
      for (const part of parts) if (part) fn(part);
    }
    if (rest) fn(rest);
  } finally { closeSync(fd); }
}

/** The same without blocking: each 256 KiB chunk is its own tick. `file` is a path, or an open file to read and close. */
export async function forEachLineAsync(file: string | number, fn: (line: string) => void): Promise<void> {
  const stream = createReadStream(typeof file === 'string' ? file : '', { encoding: 'utf8', highWaterMark: 256 * 1024, ...(typeof file === 'number' ? { fd: file } : {}) });
  let rest = '';
  for await (const chunk of stream as AsyncIterable<string>) {
    const parts = (rest + chunk).split(/\r?\n/);
    rest = parts.pop() ?? '';
    for (const part of parts) if (part) fn(part);
  }
  if (rest) fn(rest);
}
