import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Reads a LevelDB folder that is closed, or a copy of one: Chromium keeps Local Storage and Session Storage in it (#87).
 * Only the newest value of each key comes out, and nothing is ever written. The format has not changed since 2011
 * (leveldb's doc/table_format.md and doc/log_format.md): a manifest names the live tables and the log, tables are sorted
 * blocks, packed with Snappy, and the log has what was written since.
 */
const MAGIC = Buffer.from('57fb808b247547db', 'hex');
const LOG_BLOCK = 32768, LOG_HEADER = 7;

interface Cursor { at: number }
function varint(data: Buffer, cursor: Cursor): number {
  let value = 0, scale = 1;
  for (;;) {
    if (cursor.at >= data.length) throw new Error('a number runs over the end of its record');
    const byte = data[cursor.at++];
    value += (byte & 127) * scale;
    if (byte < 128) return value;
    scale *= 128;
  }
}
function slice(data: Buffer, cursor: Cursor, length = varint(data, cursor)): Buffer {
  if (cursor.at + length > data.length) throw new Error('a string runs over the end of its record');
  const found = data.subarray(cursor.at, cursor.at + length);
  cursor.at += length;
  return found;
}

/** Snappy without its framing: a length, then literals and copies from what is out already. */
export function unsnappy(data: Buffer): Buffer {
  const cursor = { at: 0 }, out = Buffer.alloc(varint(data, cursor));
  let end = 0;
  while (cursor.at < data.length) {
    const tag = data[cursor.at++], kind = tag & 3;
    let length = (tag >> 2) + 1, back = 0;
    if (kind === 0) {
      if (length > 60) { const bytes = length - 60; length = data.readUIntLE(cursor.at, bytes) + 1; cursor.at += bytes; }
      slice(data, cursor, length).copy(out, end);
      end += length;
      continue;
    }
    if (kind === 1) { length = ((tag >> 2) & 7) + 4; back = (tag >> 5) * 256 + data[cursor.at++]; }
    else { const bytes = kind === 2 ? 2 : 4; back = data.readUIntLE(cursor.at, bytes); cursor.at += bytes; }
    if (!back || back > end || end + length > out.length) throw new Error('a packed block is damaged');
    // Byte by byte: a copy may run into what it writes.
    for (let i = 0; i < length; i++, end++) out[end] = out[end - back];
  }
  if (end !== out.length) throw new Error('a packed block is damaged');
  return out;
}

const CRC = new Uint32Array(256).map((_, byte) => { let value = byte; for (let bit = 0; bit < 8; bit++) value = value & 1 ? (value >>> 1) ^ 0x82f63b78 : value >>> 1; return value; });
/** CRC-32C, turned and shifted as LevelDB stores it. */
function maskedCrc(...parts: Buffer[]): number {
  let value = 0xffffffff;
  for (const part of parts) for (const byte of part) value = CRC[(value ^ byte) & 255] ^ (value >>> 8);
  value = (value ^ 0xffffffff) >>> 0;
  return (((value >>> 15) | (value << 17)) + 0xa282ead8) >>> 0;
}

/** The whole records of a log. A browser that ended in the middle of a write leaves half a record: reading stops before it, as LevelDB does. */
function* records(data: Buffer): Generator<Buffer> {
  let parts: Buffer[] = [];
  for (let at = 0; at + LOG_HEADER <= data.length;) {
    const left = LOG_BLOCK - at % LOG_BLOCK;
    if (left < LOG_HEADER) { at += left; continue; }
    const length = data.readUInt16LE(at + 4), type = data[at + 6], body = data.subarray(at + LOG_HEADER, at + LOG_HEADER + length);
    if (type === 0 && length === 0) { at += left; continue; }
    if (body.length < length || length > left - LOG_HEADER || data.readUInt32LE(at) !== maskedCrc(data.subarray(at + 6, at + 7), body)) return;
    at += LOG_HEADER + length;
    if (type === 1) { parts = []; yield body; }
    else if (type === 2) parts = [body];
    else if (type === 3) parts.push(body);
    else if (type === 4) { yield Buffer.concat([...parts, body]); parts = []; }
  }
}

/** The tables and the logs that count, as the manifest says; a file it dropped may still lie there. */
function live(folder: string): { tables: Set<number>; log: number; before: number } {
  const manifest = readFileSync(join(folder, 'CURRENT'), 'utf8').trim();
  if (!/^MANIFEST-\d+$/.test(manifest)) throw new Error('CURRENT names no manifest');
  const tables = new Set<number>();
  let log = 0, before = 0;
  for (const edit of records(readFileSync(join(folder, manifest)))) {
    const cursor = { at: 0 };
    while (cursor.at < edit.length) {
      const tag = varint(edit, cursor);
      if (tag === 1) slice(edit, cursor);
      else if (tag === 2) log = varint(edit, cursor);
      else if (tag === 3 || tag === 4) varint(edit, cursor);
      else if (tag === 5) { varint(edit, cursor); slice(edit, cursor); }
      else if (tag === 6) { varint(edit, cursor); tables.delete(varint(edit, cursor)); }
      else if (tag === 7) { varint(edit, cursor); tables.add(varint(edit, cursor)); varint(edit, cursor); slice(edit, cursor); slice(edit, cursor); }
      else if (tag === 9) before = varint(edit, cursor);
      else throw new Error(`the manifest has an entry of kind ${tag}`);
    }
  }
  return { tables, log, before };
}

type Found = (key: Buffer, sequence: bigint, value: Buffer | undefined) => void;

function readLog(data: Buffer, found: Found): void {
  for (const batch of records(data)) {
    if (batch.length < 12) continue;
    let sequence = batch.readBigUInt64LE(0);
    const cursor = { at: 12 };
    while (cursor.at < batch.length) {
      const put = batch[cursor.at++] === 1, key = slice(batch, cursor);
      found(key, sequence++, put ? slice(batch, cursor) : undefined);
    }
  }
}

function* entries(table: Buffer, at: number, size: number): Generator<[Buffer, Buffer]> {
  const raw = table.subarray(at, at + size), type = table[at + size];
  if (raw.length < size || table.readUInt32LE(at + size + 1) !== maskedCrc(raw, table.subarray(at + size, at + size + 1))) throw new Error('a block does not match its checksum');
  if (type > 1) throw new Error(`a block is packed in a way (${type}) that is not known here`);
  const block = type === 1 ? unsnappy(raw) : raw, end = block.length - 4 - 4 * block.readUInt32LE(block.length - 4), cursor = { at: 0 };
  let key: Buffer = Buffer.alloc(0);
  while (cursor.at < end) {
    const shared = varint(block, cursor), own = varint(block, cursor), length = varint(block, cursor);
    key = Buffer.concat([key.subarray(0, shared), slice(block, cursor, own)]);
    yield [key, slice(block, cursor, length)];
  }
}

function readTable(table: Buffer, found: Found): void {
  if (!table.subarray(-8).equals(MAGIC)) throw new Error('a table has no end');
  const footer = table.subarray(-48), cursor = { at: 0 };
  varint(footer, cursor); varint(footer, cursor);
  const index = varint(footer, cursor), size = varint(footer, cursor);
  for (const [, handle] of entries(table, index, size)) {
    const place = { at: 0 }, at = varint(handle, place);
    for (const [key, value] of entries(table, at, varint(handle, place))) {
      const mark = key.readBigUInt64LE(key.length - 8);
      found(key.subarray(0, -8), mark >> 8n, (mark & 255n) === 1n ? value : undefined);
    }
  }
}

/** The newest value of every key that `wanted` lets through. Keys are bytes; they come as latin1 text, one character for each. */
export function readLevelDb(folder: string, wanted: (key: string) => boolean = () => true): Map<string, Buffer> {
  const { tables, log, before } = live(folder), newest = new Map<string, { sequence: bigint; value?: Buffer }>();
  const found: Found = (bytes, sequence, value) => {
    const key = bytes.toString('latin1');
    if (!wanted(key)) return;
    const known = newest.get(key);
    if (!known || sequence >= known.sequence) newest.set(key, { sequence, ...(value ? { value } : {}) });
  };
  const files = readdirSync(folder).flatMap(name => { const match = /^(\d+)\.(ldb|sst|log)$/.exec(name); return match ? [{ name, number: Number(match[1]), log: match[2] === 'log' }] : []; });
  for (const number of tables) if (!files.some(file => !file.log && file.number === number)) throw new Error('a table that the manifest names is not there');
  for (const file of files) {
    if (file.log ? file.number >= log || file.number === before && before > 0 : tables.has(file.number)) (file.log ? readLog : readTable)(readFileSync(join(folder, file.name)), found);
  }
  return new Map([...newest].flatMap(([key, { value }]) => value ? [[key, value] as [string, Buffer]] : []).sort(([a], [b]) => a < b ? -1 : 1));
}
