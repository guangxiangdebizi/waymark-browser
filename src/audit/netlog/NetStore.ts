import { appendFileSync, mkdirSync } from 'node:fs';
import { appendFile, mkdir, readdir, readFile, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { stillRuns } from '../../core/callers.js';
import type { NetlogSettings } from '../../core/netlogOptions.js';
import { NETLOG_FORMAT, type BodyRef, type NewRow, type NoBody } from './rows.js';

const pack = promisify(gzip);
const FLUSH_MS = 1000;
const LINES_MAX = 8 * 1024 * 1024;
const PACK_MAX = 32 * 1024 * 1024;
/** What may wait for the disk; past it, bodies are left out and counted. */
const WAITING_MAX = 32 * 1024 * 1024;
/** Another process may still be writing a file this young. */
const ACTIVE_MS = 10 * 60_000;

/** `20261223/101530-4242-1`: a day, a time, a process and a number. The names sort in the order they were made. */
interface Segment { name: string; lines: number; bytes: number; packed: number }

let made = 0;
const stores = new Set<NetStore>();
let exitHook = false;
function onExit(): void {
  if (exitHook) return;
  exitHook = true;
  process.once('exit', () => { for (const store of stores) store.flushSync(); });
}

/**
 * The files of the network record: one folder per day, in it segments of a few MB. A segment is a file of lines and,
 * beside it, a pack of gzipped bodies that the lines point into. Every process writes segments of its own, so engine
 * shards need no lock. What is written is appended off the main thread; a reader calls flush() first.
 */
export class NetStore {
  private segment?: Segment;
  private rows: string[] = [];
  private bodies: Buffer[] = [];
  private waiting = 0;
  private timer?: NodeJS.Timeout;
  private writing: Promise<void> = Promise.resolve();
  private compressing = new Set<Promise<unknown>>();
  private warned = false;
  /** Lines that could not be written in this run. */
  lost = 0;

  constructor(readonly root: string, private readonly settings: () => NetlogSettings) { stores.add(this); onExit(); }

  private open(): Segment {
    const now = new Date(), day = now.toISOString().slice(0, 10).replaceAll('-', '');
    if (this.segment && this.segment.name.startsWith(day) && this.segment.bytes < LINES_MAX && this.segment.packed < PACK_MAX) return this.segment;
    if (this.segment) { const done = this.segment.name; this.after(() => this.close(done)); }
    const name = `${day}/${now.toISOString().slice(11, 19).replaceAll(':', '')}-${process.pid}-${++made}`;
    this.segment = { name, lines: 0, bytes: 0, packed: 0 };
    this.rows.push(`${name}\n${JSON.stringify({ waymark: 'netlog', v: NETLOG_FORMAT, pid: process.pid, at: now.toISOString() })}\n`);
    this.after(() => this.prune());
    return this.segment;
  }

  /** Work that follows what is queued now. */
  private after(work: () => Promise<unknown>): void {
    const queued = this.write();
    this.writing = queued.then(work).then(() => undefined, () => undefined);
  }

  /** An id for a row that others will refer to before it is written. */
  newId(): string { const segment = this.open(); return `n${segment.name.replace('/', '-')}-${++segment.lines}`; }

  append(row: NewRow): string {
    const id = row.id ?? this.newId(), line = JSON.stringify({ ...row, id }) + '\n';
    const segment = this.open();
    segment.bytes += line.length;
    this.waiting += line.length;
    this.rows.push(`${segment.name}\n${line}`);
    this.schedule();
    return id;
  }

  /** Stores a body and says where. `cut`: the end is missing. */
  async body(content: Buffer, about: { text: boolean; cut?: boolean; unpacked?: boolean; size?: number }): Promise<BodyRef | NoBody> {
    const size = about.size ?? content.length;
    if (this.waiting + content.length > WAITING_MAX) return { size, dropped: 'store_full' };
    this.waiting += content.length;
    const work = pack(content, { level: 5 });
    this.compressing.add(work);
    try {
      const packed = await work, segment = this.open(), at = segment.packed;
      segment.packed += packed.length;
      this.bodies.push(Buffer.from(`${segment.name}\n`), packed);
      this.waiting += packed.length - content.length;
      this.schedule();
      return { seg: segment.name, at, len: packed.length, size, text: about.text, ...(about.cut ? { cut: true } : {}), ...(about.unpacked ? { unpacked: true } : {}) };
    } finally { this.compressing.delete(work); }
  }

  private schedule(): void {
    this.timer ??= setTimeout(() => { this.timer = undefined; void this.write(); }, FLUSH_MS);
    this.timer.unref?.();
  }

  /** Files to append to and what, in order. */
  private take(): Map<string, Buffer[]> {
    const files = new Map<string, Buffer[]>();
    const add = (file: string, content: Buffer) => { const list = files.get(file); if (list) list.push(content); else files.set(file, [content]); };
    // Bodies first: a line never points at what is not there yet.
    for (let i = 0; i < this.bodies.length; i += 2) add(join(this.root, `${this.bodies[i].toString().trim()}.pack`), this.bodies[i + 1]);
    for (const row of this.rows) { const cut = row.indexOf('\n'); add(join(this.root, `${row.slice(0, cut)}.jsonl`), Buffer.from(row.slice(cut + 1))); }
    this.rows = []; this.bodies = []; this.waiting = 0;
    return files;
  }

  private write(): Promise<void> {
    if (!this.rows.length && !this.bodies.length) return this.writing;
    const files = this.take();
    this.writing = this.writing.then(async () => {
      for (const [file, parts] of files) {
        const content = Buffer.concat(parts);
        // The day's folder is there but for the first time.
        await appendFile(file, content).catch(async error => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          await mkdir(dirname(file), { recursive: true });
          await appendFile(file, content);
        });
      }
    }).catch(error => {
      this.lost += files.size;
      // Positions in a pack that missed a part would be wrong from there on.
      this.segment = undefined;
      if (!this.warned) console.warn(`[waymark] the network record could not be written: ${error instanceof Error ? error.message : String(error)}`);
      this.warned = true;
    });
    return this.writing;
  }

  async flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    while (this.compressing.size) await Promise.allSettled([...this.compressing]);
    // The rows of bodies just compressed are appended in the tick after.
    await new Promise(resolve => setImmediate(resolve));
    await this.write();
  }

  flushSync(): void {
    try {
      for (const [file, parts] of this.take()) { mkdirSync(dirname(file), { recursive: true }); appendFileSync(file, Buffer.concat(parts)); }
    } catch { /* the process ends, and its folder may be gone already */ }
  }

  /** The lines of a finished segment are compressed; its pack is already. */
  private async close(name: string): Promise<void> { await compressLines(join(this.root, `${name}.jsonl`)); }

  async prune(now = Date.now()): Promise<number> { return await pruneSegments(this.root, this.settings(), now); }
}

async function compressLines(file: string): Promise<void> {
  const { mtime } = await stat(file);
  await writeFile(`${file}.gz`, await pack(await readFile(file), { level: 6 }));
  // Its age is that of its last line.
  await utimes(`${file}.gz`, mtime, mtime);
  await unlink(file);
}

export interface SegmentFile { name: string; files: string[]; size: number; changed: number }

/** Every segment on disk, oldest first. */
export async function segmentsOf(root: string): Promise<SegmentFile[]> {
  const found = new Map<string, SegmentFile>();
  for (const day of (await readdir(root).catch(() => [])).filter(name => /^\d{8}$/.test(name))) {
    for (const file of await readdir(join(root, day)).catch(() => [])) {
      const name = `${day}/${basename(file).split('.')[0]}`, path = join(root, day, file), about = await stat(path).catch(() => undefined);
      if (!about) continue;
      const one = found.get(name) ?? { name, files: [], size: 0, changed: 0 };
      one.files.push(path); one.size += about.size; one.changed = Math.max(one.changed, about.mtimeMs);
      found.set(name, one);
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
}

/** Removes what is older than the days kept, then the oldest until all fits. Files that may still be written to stay. */
export async function pruneSegments(root: string, settings: Pick<NetlogSettings, 'retentionDays' | 'maxMb'>, now = Date.now()): Promise<number> {
  const all = await segmentsOf(root), oldest = now - settings.retentionDays * 86400_000;
  let total = all.reduce((sum, item) => sum + item.size, 0), removed = 0;
  for (const item of all) {
    if (now - item.changed < ACTIVE_MS || item.changed >= oldest && total <= settings.maxMb * 1024 * 1024) continue;
    for (const file of item.files) await rm(file, { force: true }).catch(() => undefined);
    total -= item.size;
    removed++;
  }
  for (const item of await segmentsOf(root)) {
    // Left by a process that ended without closing its segment. One that runs adds to it again, however long it was silent.
    const lines = item.files.find(file => file.endsWith('.jsonl')), writer = Number(item.name.split('-')[1]);
    if (lines && now - item.changed >= ACTIVE_MS && !stillRuns(writer)) await compressLines(lines).catch(() => undefined);
  }
  for (const file of await readdir(join(root, 'exports')).catch(() => [])) {
    const path = join(root, 'exports', file), about = await stat(path).catch(() => undefined);
    if (about && about.mtimeMs < oldest) await rm(path, { force: true }).catch(() => undefined);
  }
  for (const day of await readdir(root).catch(() => [])) if (/^\d{8}$/.test(day) && !(await readdir(join(root, day)).catch(() => ['?'])).length) await rm(join(root, day), { recursive: true, force: true }).catch(() => undefined);
  return removed;
}
