import { closeSync, fstatSync, fsyncSync, ftruncateSync, openSync, readSync, writeSync } from 'node:fs';
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

/**
 * ZIP files with Node's own zlib (#116, #120): written for backups, read for backups and extensions. Only what both
 * need: stored or deflated entries below 4 GB, any number of them (ZIP64 where 16 and 32 bits end), no encryption. The
 * reader checks everything before it hands out a byte: names that climb out or are absolute, links, more entries or more
 * bytes than allowed, and an entry that inflates far beyond what it claims (a zip bomb). A refusal names the entry and
 * changes nothing.
 */
export interface ZipLimits {
  /** Most entries, folders included. */
  entries: number;
  /** Most bytes after inflating, all entries together. */
  bytes: number;
  /** Most bytes of one entry after inflating. */
  entryBytes?: number;
  /** Highest inflated:compressed ratio for an entry over 1 MB. */
  ratio?: number;
}

export interface ZipEntry { name: string; size: number; compressed: number; method: number; crc: number; offset: number; directory: boolean }

export class ZipRefused extends Error {
  constructor(message: string, readonly entry?: string) { super(message); this.name = 'ZipRefused'; }
}

const LOCAL = 0x04034b50, CENTRAL = 0x02014b50, END = 0x06054b50, END64 = 0x06064b50, LOCATOR64 = 0x07064b50;
const UTF8 = 0x0800;
/** In these fields the largest value says that the true one is in the ZIP64 record. */
const FULL16 = 0xffff, FULL32 = 0xffffffff;
/** What packs better than this is stored as it is: a reader takes it for a bomb, and it may be a log of one line. */
const BOMB_LIKE = 500;
const S_IFMT = 0o170000, S_IFLNK = 0o120000;

/** A name that stays inside the folder it is unpacked to: relative, forward slashes, no `.` or `..` part, no drive. */
export function safeEntryName(name: string): boolean {
  if (!name || name.length > 1024 || name.includes('\\') || name.includes('\0') || name.startsWith('/') || /^[a-zA-Z]:/.test(name)) return false;
  const parts = name.replace(/\/$/, '').split('/');
  return parts.every(part => part !== '' && part !== '.' && part !== '..' && !/[\x00-\x1f<>:"|?*]/.test(part));
}

/** Writes a ZIP one entry at a time; nothing is held but the entry being written. */
export class ZipWriter {
  private readonly fd: number;
  private offset = 0;
  private open = true;
  private readonly central: Array<{ name: string; record: Buffer }> = [];
  private readonly names = new Set<string>();

  constructor(readonly file: string) { this.fd = openSync(file, 'w', 0o600); }

  /** A disk that is filling up may take part of a write and say so only here. */
  protected write(buffer: Buffer): void {
    for (let done = 0, taken = 0; done < buffer.length; done += taken) {
      taken = writeSync(this.fd, buffer, done, buffer.length - done, this.offset + done);
      if (!taken) throw new Error(`${this.file} takes no more`);
    }
    this.offset += buffer.length;
  }

  /** Adds what `work` adds, or nothing of it when it fails. */
  together<T>(work: () => T): T {
    const { offset } = this, { length } = this.central;
    try { return work(); }
    catch (error) {
      this.offset = offset;
      for (const { name } of this.central.splice(length)) this.names.delete(name);
      throw error;
    }
  }

  add(name: string, data: Buffer, { compress = true, mode = 0o600 }: { compress?: boolean; mode?: number } = {}): void {
    if (!safeEntryName(name) || this.names.has(name)) throw new ZipRefused(`Cannot add ${JSON.stringify(name)} to the archive.`, name);
    const packed = compress ? deflateRawSync(data) : data;
    const [body, method] = packed.length * BOMB_LIKE < data.length ? [data, 0] : [packed, compress ? 8 : 0];
    if (data.length >= FULL32 || body.length >= FULL32) throw new ZipRefused(`${name} is larger than 4 GB, which this archive cannot hold.`, name);
    const crc = crc32(data), nameBytes = Buffer.from(name, 'utf8'), at = this.offset;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(UTF8, 6); local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0, 10); local.writeUInt32LE(crc, 14); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26); local.writeUInt16LE(0, 28);
    this.write(Buffer.concat([local, nameBytes])); this.write(body);
    const entry = Buffer.alloc(46), far = Buffer.alloc(at < FULL32 ? 0 : 12);
    if (far.length) { far.writeUInt16LE(1, 0); far.writeUInt16LE(8, 2); far.writeBigUInt64LE(BigInt(at), 4); }
    entry.writeUInt32LE(CENTRAL, 0); entry.writeUInt16LE(0x0314, 4); entry.writeUInt16LE(far.length ? 45 : 20, 6); entry.writeUInt16LE(UTF8, 8); entry.writeUInt16LE(method, 10);
    entry.writeUInt32LE(0, 12); entry.writeUInt32LE(crc, 16); entry.writeUInt32LE(body.length, 20); entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28); entry.writeUInt16LE(far.length, 30); entry.writeUInt32LE(((0o100000 | (mode & 0o777)) << 16) >>> 0, 38); entry.writeUInt32LE(Math.min(at, FULL32), 42);
    this.names.add(name);
    this.central.push({ name, record: Buffer.concat([entry, nameBytes, far]) });
  }

  close(): void {
    try {
      const start = this.offset, count = this.central.length;
      this.write(Buffer.concat(this.central.map(({ record }) => record)));
      const length = this.offset - start;
      if (count >= FULL16 || length >= FULL32 || start >= FULL32) {
        const end64 = Buffer.alloc(76);
        end64.writeUInt32LE(END64, 0); end64.writeBigUInt64LE(44n, 4); end64.writeUInt16LE(45, 12); end64.writeUInt16LE(45, 14);
        [count, count, length, start].forEach((value, i) => end64.writeBigUInt64LE(BigInt(value), 24 + 8 * i));
        end64.writeUInt32LE(LOCATOR64, 56); end64.writeBigUInt64LE(BigInt(this.offset), 64); end64.writeUInt32LE(1, 72);
        this.write(end64);
      }
      const end = Buffer.alloc(22);
      end.writeUInt32LE(END, 0); end.writeUInt16LE(Math.min(count, FULL16), 8); end.writeUInt16LE(Math.min(count, FULL16), 10);
      end.writeUInt32LE(Math.min(length, FULL32), 12); end.writeUInt32LE(Math.min(start, FULL32), 16);
      this.write(end);
      this.settle();
    } finally { this.drop(); }
  }

  /** What was taken back may lie behind the end. On the disk before anybody takes it for whole. */
  protected settle(): void { ftruncateSync(this.fd, this.offset); fsyncSync(this.fd); }

  /** Lets go of the file as it is. A number given back once may be another file's by now, one of another thread too. */
  drop(): void { if (this.open) { this.open = false; closeSync(this.fd); } }
}

/** The values of an entry with those that did not fit 32 bits taken from its ZIP64 field, where they stand in the same order. */
function wide(values: number[], extra: Buffer): number[] {
  for (let at = 0; at + 4 <= extra.length; at += 4 + extra.readUInt16LE(at + 2)) {
    if (extra.readUInt16LE(at) !== 1) continue;
    let from = at + 4;
    return values.map(value => {
      if (value !== FULL32) return value;
      if (from + 8 > extra.length) throw new ZipRefused('The archive is damaged: its table of contents does not read.');
      return Number(extra.readBigUInt64LE((from += 8) - 8));
    });
  }
  return values;
}

/** Reads a ZIP from a file, checking its whole table of contents first against `limits`. */
export class ZipReader {
  private readonly fd: number;
  readonly entries: ZipEntry[];
  private readonly named: Map<string, ZipEntry>;

  constructor(readonly file: string, private readonly limits: ZipLimits) {
    this.fd = openSync(file, 'r');
    try { this.entries = this.readDirectory(); } catch (error) { closeSync(this.fd); throw error; }
    this.named = new Map(this.entries.map(entry => [entry.name, entry]));
  }

  close(): void { closeSync(this.fd); }

  protected size(): number { return fstatSync(this.fd).size; }

  protected read(position: number, length: number): Buffer {
    const buffer = Buffer.alloc(length);
    const got = readSync(this.fd, buffer, 0, length, position);
    if (got !== length) throw new ZipRefused('The archive is cut short.');
    return buffer;
  }

  /** How many entries there are, and where their table is. */
  private readEnd(size: number): { count: number; length: number; start: number } {
    const tail = this.read(Math.max(0, size - 65_557), Math.min(size, 65_557));
    const at = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (at < 0) throw new ZipRefused('This is not a ZIP archive.');
    const end = { count: tail.readUInt16LE(at + 10), length: tail.readUInt32LE(at + 12), start: tail.readUInt32LE(at + 16) };
    if (at < 20 || tail.readUInt32LE(at - 20) !== LOCATOR64) return end;
    const end64 = this.read(Number(tail.readBigUInt64LE(at - 12)), 56);
    if (end64.readUInt32LE(0) !== END64) throw new ZipRefused('The archive is damaged: its end does not read.');
    return { count: Number(end64.readBigUInt64LE(32)), length: Number(end64.readBigUInt64LE(40)), start: Number(end64.readBigUInt64LE(48)) };
  }

  private readDirectory(): ZipEntry[] {
    const size = this.size(), { count, length, start } = this.readEnd(size);
    if (count > this.limits.entries) throw new ZipRefused(`The archive has ${count} entries; at most ${this.limits.entries} are allowed.`);
    if (start + length > size) throw new ZipRefused('The archive is damaged: its table of contents lies outside it.');
    const table = this.read(start, length), entries: ZipEntry[] = [], names = new Set<string>();
    let total = 0;
    for (let pos = 0, i = 0; i < count; i++) {
      if (table.readUInt32LE(pos) !== CENTRAL) throw new ZipRefused('The archive is damaged: its table of contents does not read.');
      const flags = table.readUInt16LE(pos + 8), method = table.readUInt16LE(pos + 10), crc = table.readUInt32LE(pos + 16), nameLength = table.readUInt16LE(pos + 28);
      const extra = table.readUInt16LE(pos + 30), comment = table.readUInt16LE(pos + 32), external = table.readUInt32LE(pos + 38);
      const name = table.subarray(pos + 46, pos + 46 + nameLength).toString('utf8');
      const [sizeOf, compressed, offset] = wide([24, 20, 42].map(field => table.readUInt32LE(pos + field)), table.subarray(pos + 46 + nameLength, pos + 46 + nameLength + extra));
      pos += 46 + nameLength + extra + comment;
      const directory = name.endsWith('/');
      if (!safeEntryName(name)) throw new ZipRefused(`The entry ${JSON.stringify(name)} would land outside the folder it is unpacked to.`, name);
      if (names.has(name)) throw new ZipRefused(`The entry ${name} is in the archive twice.`, name);
      names.add(name);
      if (((external >>> 16) & S_IFMT) === S_IFLNK) throw new ZipRefused(`The entry ${name} is a link.`, name);
      if (flags & 0x1) throw new ZipRefused(`The entry ${name} is encrypted.`, name);
      if (method !== 0 && method !== 8) throw new ZipRefused(`The entry ${name} uses compression method ${method}.`, name);
      if (this.limits.entryBytes !== undefined && sizeOf > this.limits.entryBytes) throw new ZipRefused(`The entry ${name} is ${sizeOf} bytes; at most ${this.limits.entryBytes} are allowed.`, name);
      if (sizeOf > 1_048_576 && compressed > 0 && sizeOf / compressed > (this.limits.ratio ?? 200)) throw new ZipRefused(`The entry ${name} inflates ${Math.round(sizeOf / compressed)} times; this looks like a zip bomb.`, name);
      total += sizeOf;
      if (total > this.limits.bytes) throw new ZipRefused(`The archive unpacks to more than ${this.limits.bytes} bytes.`, name);
      entries.push({ name, size: sizeOf, compressed, method, crc, offset, directory });
    }
    return entries;
  }

  /** The bytes of one entry, inflated no further than it claims and checked against its CRC. */
  data(entry: ZipEntry): Buffer {
    const header = this.read(entry.offset, 30);
    if (header.readUInt32LE(0) !== LOCAL) throw new ZipRefused(`The entry ${entry.name} is damaged.`, entry.name);
    const body = this.read(entry.offset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28), entry.compressed);
    let data: Buffer;
    try { data = entry.method === 0 ? body : inflateRawSync(body, { maxOutputLength: Math.max(entry.size, 1) }); }
    catch { throw new ZipRefused(`The entry ${entry.name} inflates to more than it claims, or is damaged.`, entry.name); }
    if (data.length !== entry.size || crc32(data) !== entry.crc) throw new ZipRefused(`The entry ${entry.name} does not match its checksum.`, entry.name);
    return data;
  }

  find(name: string): ZipEntry | undefined { return this.named.get(name); }
}
