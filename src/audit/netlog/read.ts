import { open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { segmentsOf } from './NetStore.js';
import { NETLOG_FORMAT, type BodyRef, type NetRow } from './rows.js';

const unpack = promisify(gunzip);

/** Segments of a later release, whose lines this one cannot read. They stay as they are. */
export const newerSegments = new Set<string>();

async function linesOf(files: string[]): Promise<string[]> {
  const plain = files.find(file => file.endsWith('.jsonl')), packed = files.find(file => file.endsWith('.jsonl.gz'));
  const text = packed ? (await unpack(await readFile(packed))).toString('utf8') : plain ? await readFile(plain, 'utf8') : '';
  return text.split('\n');
}

/** The rows of one segment by their id; the last line of an id counts. A line cut short by a crash is passed over. */
async function rowsOf(name: string, files: string[]): Promise<Map<string, NetRow>> {
  const rows = new Map<string, NetRow>();
  const lines = await linesOf(files).catch(() => []);
  for (const line of lines) {
    if (!line) continue;
    try {
      const row = JSON.parse(line) as NetRow & { waymark?: string; v?: number };
      if (row.waymark) { if ((row.v ?? 1) > NETLOG_FORMAT) { newerSegments.add(name); return new Map(); } continue; }
      rows.set(row.id, row);
    } catch { /* torn */ }
  }
  return rows;
}

export interface RowFilter {
  /** Milliseconds since 1970. */
  since?: number;
  until?: number;
  /** Nothing that began to be written after this is opened: it is about later days. A request may end late, so this is later than `until`. */
  began?: number;
  want?: (row: NetRow) => boolean;
  /** Stop once so many were found, looking from the newest. */
  limit?: number;
}

/** `20261223/101530-4242-1`, in UTC (NetStore.ts). */
const beganAt = (name: string): number => Date.parse(name.replace(/^(\d{4})(\d\d)(\d\d)\/(\d\d)(\d\d)(\d\d)-.*$/, '$1-$2-$3T$4:$5:$6Z')) || 0;

/** Rows from the newest segment back, each segment sorted by time, newest first. */
export async function readRows(root: string, filter: RowFilter = {}): Promise<NetRow[]> {
  const { since = 0, until = Infinity, began = Infinity, want, limit = Infinity } = filter, found: NetRow[] = [];
  /** Rows of older segments that ended here (their ids name the segment they began in). */
  const ended = new Set<string>();
  for (const segment of (await segmentsOf(root)).reverse()) {
    if (segment.changed < since || beganAt(segment.name) > began) continue;
    const all = await rowsOf(segment.name, segment.files), own = `n${segment.name.replace('/', '-')}-`;
    const rows = [...all.values()].filter(row => !ended.has(row.id) && row.at >= since && row.at <= until && (!want || want(row)));
    for (const id of all.keys()) if (!id.startsWith(own)) ended.add(id);
    found.push(...rows);
    // A segment of another process may hold newer ones, so the cut is made after the sort.
    if (found.length >= limit * 2) break;
  }
  return found.sort((a, b) => b.at - a.at).slice(0, limit);
}

const ID = /^n(\d{8})-(\d{6}-(\d+)-\d+)-\d+$/;
export const isRowId = (id: string): boolean => ID.test(id);

/** One row by its id; it lies in the segment the id names, or in a later one if it took long to finish. */
export async function findRow(root: string, id: string): Promise<NetRow | undefined> {
  const [, day, rest, writer] = ID.exec(id) ?? [];
  if (!day) return undefined;
  const all = await segmentsOf(root), from = all.findIndex(item => item.name === `${day}/${rest}`);
  let found: NetRow | undefined;
  for (const segment of from < 0 ? [] : all.slice(from).filter(item => item.name.split('-')[1] === writer)) {
    found = (await rowsOf(segment.name, segment.files)).get(id) ?? found;
    if (found && !(found.k === 'x' && found.open)) return found;
  }
  return found;
}

export async function readBody(root: string, ref: BodyRef): Promise<Buffer | undefined> {
  if (!/^\d{8}\/\d{6}-\d+-\d+$/.test(ref.seg)) return undefined;
  const file = await open(join(root, `${ref.seg}.pack`), 'r').catch(() => undefined);
  if (!file) return undefined;
  try {
    const packed = Buffer.alloc(ref.len);
    await file.read(packed, 0, ref.len, ref.at);
    return await unpack(packed);
  } catch { return undefined; } finally { await file.close(); }
}

/** A field of a JSON answer: `data.items[0].title`, `data.items.*.id` for every element. */
export function pick(value: unknown, path: string): unknown {
  const parts = path.replaceAll('[', '.').replaceAll(']', '').split('.').filter(Boolean);
  let current: unknown = value;
  for (const [i, part] of parts.entries()) {
    if (current === null || typeof current !== 'object') return undefined;
    if (part === '*') return Object.values(current).map(item => pick(item, parts.slice(i + 1).join('.')));
    current = Object.hasOwn(current, part) ? (current as Record<string, unknown>)[part] : undefined;
  }
  return current;
}
