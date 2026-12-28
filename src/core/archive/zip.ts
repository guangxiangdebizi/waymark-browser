import { closeSync, fstatSync, openSync, readSync, writeSync } from 'node:fs';
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

/**
 * ZIP files with Node's own zlib (#116, #120): written for backups, read for backups and extensions. Only what both
 * need: stored or deflated entries, no ZIP64, no encryption. The reader checks everything before it hands out a byte:
 * names that climb out or are absolute, links, more entries or more bytes than allowed, and an entry that inflates
 * far beyond what it claims (a zip bomb). A refusal names the entry and changes nothing.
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

const LOCAL = 0x04034b50, CENTRAL = 0x02014b50, END = 0x06054b50;
const UTF8 = 0x0800;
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
  private readonly central: Buffer[] = [];
  private readonly names = new Set<string>();

  constructor(readonly file: string) { this.fd = openSync(file, 'w', 0o600); }

  private write(buffer: Buffer): void { writeSync(this.fd, buffer); this.offset += buffer.length; }

  add(name: string, data: Buffer, { compress = true, mode = 0o600 }: { compress?: boolean; mode?: number } = {}): void {
    if (!safeEntryName(name) || this.names.has(name)) throw new ZipRefused(`Cannot add ${JSON.stringify(name)} to the archive.`, name);
    const body = compress ? deflateRawSync(data) : data;
    const method = compress ? 8 : 0;
    if (data.length >= 0xffffffff || body.length >= 0xffffffff || this.offset >= 0xffffffff) throw new ZipRefused(`${name} is larger than 4 GB, which this archive cannot hold.`, name);
    this.names.add(name);
    const crc = crc32(data), nameBytes = Buffer.from(name, 'utf8'), at = this.offset;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(UTF8, 6); local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0, 10); local.writeUInt32LE(crc, 14); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26); local.writeUInt16LE(0, 28);
    this.write(local); this.write(nameBytes); this.write(body);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(CENTRAL, 0); entry.writeUInt16LE(0x0314, 4); entry.writeUInt16LE(20, 6); entry.writeUInt16LE(UTF8, 8); entry.writeUInt16LE(method, 10);
    entry.writeUInt32LE(0, 12); entry.writeUInt32LE(crc, 16); entry.writeUInt32LE(body.length, 20); entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28); entry.writeUInt32LE(((0o100000 | (mode & 0o777)) << 16) >>> 0, 38); entry.writeUInt32LE(at, 42);
    this.central.push(Buffer.concat([entry, nameBytes]));
  }

  close(): void {
    try {
      const start = this.offset;
      for (const entry of this.central) this.write(entry);
      const end = Buffer.alloc(22);
      end.writeUInt32LE(END, 0); end.writeUInt16LE(this.central.length, 8); end.writeUInt16LE(this.central.length, 10);
      end.writeUInt32LE(this.offset - start, 12); end.writeUInt32LE(start, 16);
      if (this.central.length > 0xffff) throw new ZipRefused('The archive would hold more than 65535 entries.');
      this.write(end);
    } finally { closeSync(this.fd); }
  }
}

/** Reads a ZIP from a file, checking its whole table of contents first against `limits`. */
export class ZipReader {
  private readonly fd: number;
  readonly entries: ZipEntry[];

  constructor(readonly file: string, private readonly limits: ZipLimits) {
    this.fd = openSync(file, 'r');
    try { this.entries = this.readDirectory(); } catch (error) { closeSync(this.fd); throw error; }
  }

  close(): void { closeSync(this.fd); }

  private read(position: number, length: number): Buffer {
    const buffer = Buffer.alloc(length);
    const got = readSync(this.fd, buffer, 0, length, position);
    if (got !== length) throw new ZipRefused('The archive is cut short.');
    return buffer;
  }

  private readDirectory(): ZipEntry[] {
    const size = fstatSync(this.fd).size;
    const tail = this.read(Math.max(0, size - 65_557), Math.min(size, 65_557));
    const at = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (at < 0) throw new ZipRefused('This is not a ZIP archive.');
    const count = tail.readUInt16LE(at + 10), length = tail.readUInt32LE(at + 12), start = tail.readUInt32LE(at + 16);
    if (count === 0xffff || start === 0xffffffff) throw new ZipRefused('ZIP64 archives are not supported.');
    if (count > this.limits.entries) throw new ZipRefused(`The archive has ${count} entries; at most ${this.limits.entries} are allowed.`);
    if (start + length > size) throw new ZipRefused('The archive is damaged: its table of contents lies outside it.');
    const table = this.read(start, length), entries: ZipEntry[] = [], names = new Set<string>();
    let total = 0;
    for (let pos = 0, i = 0; i < count; i++) {
      if (table.readUInt32LE(pos) !== CENTRAL) throw new ZipRefused('The archive is damaged: its table of contents does not read.');
      const flags = table.readUInt16LE(pos + 8), method = table.readUInt16LE(pos + 10), crc = table.readUInt32LE(pos + 16);
      const compressed = table.readUInt32LE(pos + 20), sizeOf = table.readUInt32LE(pos + 24), nameLength = table.readUInt16LE(pos + 28);
      const extra = table.readUInt16LE(pos + 30), comment = table.readUInt16LE(pos + 32), external = table.readUInt32LE(pos + 38), offset = table.readUInt32LE(pos + 42);
      const name = table.subarray(pos + 46, pos + 46 + nameLength).toString('utf8');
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

  find(name: string): ZipEntry | undefined { return this.entries.find(entry => entry.name === name); }
}
