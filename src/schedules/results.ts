import { createHash } from 'node:crypto';
import type { RunFiles } from './runFiles.js';
import { ScheduleError } from './plan.js';

/**
 * What a run returned, and how much of it is shown where (#211).
 *
 * A module may return `summary`, its conclusion in one sentence, and `blocks`, each an object with a `type`: `table`
 * {rows, columns?}, `markdown` {text}, `metrics` {items: [{label, value, change?}]}, `link` {url, label?}, `image` and
 * `file` {path}. `rows`, or a list alone, is one table, as it was before. The console has one renderer for each type
 * (src/app/shell/console-results.js) and shows what it does not know as JSON, so nothing here refuses a type.
 */
export type Block = Record<string, unknown> & { type: string };
type Fields = Record<string, unknown>;

/** More than this goes to a file beside the run: the records of a schedule are read together. */
export const RESULT_LIMIT = 256 * 1024;

const isFields = (value: unknown): value is Fields => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isBlock = (value: unknown): value is Block => isFields(value) && typeof value.type === 'string';
/** The blocks of a result. A module that means something else by `blocks` keeps its meaning. */
export const blocksOf = (result: unknown): Block[] => isFields(result) && Array.isArray(result.blocks) && result.blocks.length > 0 && result.blocks.every(isBlock) ? result.blocks : [];
/** Whether a result is made for people, and is no bare receipt or value. */
export const hasForm = (result: unknown): boolean => blocksOf(result).length > 0 || isFields(result) && Array.isArray(result.rows);
export const summaryOf = (result: unknown): string | undefined => isFields(result) && typeof result.summary === 'string' && result.summary.trim() ? result.summary.trim() : undefined;

/** A block may name the columns it shows; the rows can hold more. `time`: its values are times, as programs write them. */
const namedColumn = (column: unknown) => typeof column === 'string' ? [{ key: column }] : isFields(column) && typeof column.key === 'string' ? [{ key: column.key, ...(typeof column.label === 'string' ? { label: column.label } : {}), ...(column.time === true ? { time: true as const } : {}) }] : [];

export interface ResultTable { title?: string; rows: Fields[]; columns?: Array<{ key: string; label?: string; time?: true }>; /** It has all of it, where the ones before it show what stands out. */ whole?: true }
/** The tables of a result: its rows, and each block that is one. */
export function tablesOf(result: unknown): ResultTable[] {
  const asRows = (rows: unknown[]) => rows.map(row => isFields(row) ? row : { value: row });
  const own = Array.isArray(result) ? result : isFields(result) ? result.rows : undefined;
  return [...(Array.isArray(own) ? [{ rows: asRows(own) }] : []),
    ...blocksOf(result).flatMap(({ type, title, rows, columns, whole }) => type === 'table' && Array.isArray(rows) ? [{ ...(typeof title === 'string' ? { title } : {}), rows: asRows(rows), ...(Array.isArray(columns) ? { columns: columns.flatMap(namedColumn) } : {}), ...(whole === true ? { whole: true as const } : {}) }] : [])];
}

/** A result with the rows that stand beside its blocks as the first of them, for pages that show blocks. */
export function inBlocks(result: unknown): unknown {
  if (!isFields(result) || !Array.isArray(result.rows)) return result;
  const { rows, ...rest } = result;
  return { ...rest, blocks: [{ type: 'table', rows }, ...blocksOf(result)] };
}

/** How much of a result is kept or shown. `text`: of a passage; `cell`: of any other text. */
export interface Size { rows: number; blocks: number; fields: number; text: number; cell: number; bytes: number; /** Only what is meant to be seen at once, without the tables that lie behind it (`detail: true`). */ glance?: true }
/** On the card of a schedule. */
export const CARD: Size = { rows: 3, blocks: 4, fields: 12, text: 500, cell: 160, bytes: 12 * 1024, glance: true };
/** In the record of a run whose result is in a file. */
export const KEPT: Size = { rows: 50, blocks: 20, fields: 40, text: 4000, cell: 500, bytes: 64 * 1024 };

/** Cut between characters, never inside one. */
export const cut = (text: string, most: number): string => text.length > most ? `${text.slice(0, most).replace(/[\uD800-\uDBFF]$/, '')}…` : text;

/** The same thing, smaller. An address is kept whole, because half of one leads nowhere. */
function smaller(value: unknown, size: Size, depth = 0): unknown {
  if (typeof value === 'string') return /^https?:\/\/\S+$/i.test(value) && value.length <= 2048 ? value : cut(value, size.cell);
  if (!value || typeof value !== 'object') return value;
  if (depth > 4) return cut(JSON.stringify(value), size.cell);
  if (Array.isArray(value)) return value.slice(0, size.rows).map(item => smaller(item, size, depth + 1));
  return Object.fromEntries(Object.entries(value).slice(0, size.fields).map(([key, item]) => [cut(key, size.cell), smaller(item, size, depth + 1)]));
}

/** Types that say how much was left out, so that whoever shows them can. */
const SMALLER: Readonly<Record<string, (block: Block, size: Size) => Block>> = {
  table: ({ rows, ...rest }, size) => Array.isArray(rows) ? { ...smaller(rest, size) as Block, rows: smaller(rows, size), total: rows.length } : smaller(rest, size) as Block,
  markdown: ({ text, ...rest }, size) => typeof text === 'string' ? { ...smaller(rest, size) as Block, text: cut(text, size.text), ...(text.length > size.text ? { cut: true } : {}) } : smaller(rest, size) as Block,
  // A handful of numbers reads as a whole, on a card too.
  metrics: (block, size) => smaller(block, { ...size, rows: Math.max(size.rows, 8) }) as Block
};
const isFile = ({ type }: Block) => type === 'file' || type === 'image';

function trimmed(result: unknown, size: Size): unknown {
  // A table that is there for files has nothing that another one does not show.
  const whole = blocksOf(result), blocks = whole.filter(({ detail, only }) => only !== 'file' && !(size.glance && detail === true));
  if (!whole.length) return smaller(result, size);
  // What a run made is what it was for, so files are not counted against the rest.
  let others = 0;
  const kept = blocks.filter(block => isFile(block) || ++others <= size.blocks).slice(0, size.blocks + 20);
  const { blocks: _blocks, ...rest } = result as Fields;
  // Where all of it lies behind the finding, the sentence is what there is to see.
  return { ...smaller(rest, size) as Fields, ...(kept.length ? { blocks: kept.map(block => Object.hasOwn(SMALLER, block.type) ? SMALLER[block.type](block, size) : smaller(block, size)) } : {}) };
}

/** A result in the form it has, small enough for where it goes. */
export function previewOf(result: unknown, size: Size): unknown {
  for (let now = size; ; now = { ...now, rows: half(now.rows), blocks: half(now.blocks), fields: half(now.fields), text: half(now.text), cell: half(now.cell) }) {
    const small = trimmed(result, now);
    if (Buffer.byteLength(JSON.stringify(small) ?? '') <= size.bytes || now.cell === 1) return small;
  }
}
const half = (value: number) => Math.max(1, Math.floor(value / 2));

/** Brings the files a result names into the folder of its run. The result is changed where it stands. */
export async function withFiles<T>(result: T, keep: (path: string) => Promise<string>): Promise<T> {
  for (const block of blocksOf(result).filter(isFile)) {
    if (typeof block.path !== 'string' || !block.path) continue;
    // A file that is not there is said so in its place. The work is done, and the rest of the result is not lost with it.
    try { block.file = await keep(block.path); } catch (error) { block.missing = (error as NodeJS.ErrnoException).code ?? (error as Error).message; }
  }
  return result;
}

/** What a module returned as plain JSON, with the files it names in the folder of its run. */
async function settled(value: unknown, keep: (path: string) => Promise<string>): Promise<{ json: string; result: unknown } | undefined> {
  const json = asJson(value);
  if (json === undefined) return undefined;
  const result = JSON.parse(json) as unknown;
  if (!blocksOf(result).some(isFile)) return { json, result };
  return { json: asJson(await withFiles(result, keep))!, result };
}

function asJson(value: unknown): string | undefined {
  try { return JSON.stringify(value); }
  catch (error) { throw new ScheduleError(`The module finished, but what it returned cannot be kept as JSON: ${(error as Error).message}`); }
}

/** What the record of a run says about what it returned. `resultBytes`: that is the size of the whole, which is in a file, and `result` is its beginning. */
export interface Returned { result?: unknown; rows?: number; summary?: string; resultBytes?: number;
  /** Of what it says, without the times in it: the same as last time means nothing new (health.ts). */
  print?: string }
/** A time as programs write it: in words, or in milliseconds since 1970. */
const TIMES = /\d{4}-\d\d-\d\d[T ]\d\d:\d\d[\d:.]*(?:Z|[+-]\d\d:?\d\d)?|\b1[5-9]\d{11}\b/g;
const printOf = (result: unknown): string => createHash('sha256').update(JSON.stringify(tablesOf(result).map(({ rows }) => rows)).replace(TIMES, '')).digest('hex').slice(0, 16);

/** Keeps what a module returned: in the record, or the whole beside it and a preview in the record. A result is never refused for its size. */
export async function keepResult(value: unknown, plan: string, run: string, files: Pick<RunFiles, 'keep' | 'writeResult'>): Promise<Returned> {
  const kept = await settled(value, path => files.keep(plan, run, path));
  if (!kept) return {};
  const { json, result } = kept, tables = tablesOf(result), summary = summaryOf(result), bytes = Buffer.byteLength(json);
  const said = { ...(tables.length ? { rows: tables.find(({ whole }) => whole)?.rows.length ?? tables.reduce((all, { rows }) => all + rows.length, 0) } : {}), ...(summary ? { summary: cut(summary, 500) } : {}), ...(tables.length ? { print: printOf(result) } : {}) };
  if (bytes <= RESULT_LIMIT) return { result, ...said };
  // Without a place for the file the record is the only place left. It is slow to read then, and complete.
  try { await files.writeResult(plan, run, json); } catch (error) { console.warn(`A large result stays in its record: ${(error as Error).message}`); return { result, ...said }; }
  return { result: previewOf(result, KEPT), resultBytes: bytes, ...said };
}

/** The title of a page and the beginning of what it says, without the lines of its menus, for whoever looks at a schedule that reads one. */
export function excerptOf({ title, text, furniture = [] }: { title: string; text: string; furniture?: string[] }): { title: string; text: string } {
  const name = title.replace(/\s+/g, ' ').trim(), frame = new Set([...furniture, name]), said: string[] = [];
  for (const line of text.slice(0, 32_000).split('\n')) {
    const words = line.replace(/\s+/g, ' ').trim();
    if (words && !frame.has(words.slice(0, 300))) said.push(words);
    if (said.length > 40) break;
  }
  return { title: cut(name, 160), text: cut(said.join('\n'), 280) };
}
