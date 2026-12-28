import { usage } from '../errors.js';
import { xlsxFile, type Cell, type Grid } from './xlsx.js';

/**
 * Rows as a file other people open (#121): a workbook, CSV, JSON or Markdown, without a dependency. What a page or a
 * module returned goes into it, so a cell never becomes a formula and never carries markup of the file it is in.
 */
export const TABLE_FORMATS = ['xlsx', 'csv', 'json', 'md'] as const;
export type TableFormat = typeof TABLE_FORMATS[number];

export interface TableColumn {
  key: string;
  label?: string;
  /** How people read the value, such as a time in their time zone. JSON keeps the value itself. */
  show?: (value: unknown) => unknown;
}
/** 2026-12-24 09:30, which sorts as text and reads the same everywhere. */
export function localTime(zone: string): (value: unknown) => string {
  const format = new Intl.DateTimeFormat('sv-SE', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  return value => format.format(new Date(String(value)));
}
/** The same for a column of a site, in which a time may be missing, or be no more than a year. */
export function onClock(zone: string): (value: unknown) => unknown {
  const local = localTime(zone);
  return value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(value) && !Number.isNaN(Date.parse(value)) ? local(value) : value;
}

export interface TableSheet { name: string; rows: readonly unknown[]; /** Order and names of columns; others the rows have follow. */ columns?: readonly TableColumn[] }
export interface TableInput {
  title: string;
  rows: readonly unknown[];
  columns?: readonly TableColumn[];
  /** The columns of a CSV file, where programs that read it by its header know them by other names than people do. */
  csvColumns?: readonly TableColumn[];
  /** Facts about the table: a sheet of its own in a workbook, lines above it in Markdown. CSV has no place for them. */
  summary?: Readonly<Record<string, unknown>>;
  summaryName?: string;
  /** Further tables: more sheets, sections or keys. CSV holds one table only: the first, or `csv`. */
  more?: readonly TableSheet[];
  /** The table a CSV file holds where the first one shows what stands out, and another one has all of it. */
  csv?: Omit<TableSheet, 'name'>;
}
export interface TableFile { name: string; bytes: Buffer; contentType: string; rows: number }

/** What Excel can hold. A table that does not fit is refused, not cut. */
const MAX_ROWS = 1_048_575, MAX_COLUMNS = 16_384;

// Characters XML 1.0 has no place for, halves of surrogate pairs included. No format needs them, and Excel calls a
// workbook that has one damaged.
const UNPRINTABLE = /[^\t\n\r\u{20}-\u{D7FF}\u{E000}-\u{FFFD}\u{10000}-\u{10FFFF}]/gu;
export const cleanText = (text: string): string => text.replace(UNPRINTABLE, '');

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** Past 15 digits Excel changes a number, so that an order number would end in zeros. */
const exact = (value: number) => Number.isFinite(value) && !(Number.isInteger(value) && Math.abs(value) >= 1e15);

function cellOf(value: unknown): Cell {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'number') return exact(value) ? value : String(value);
  if (typeof value === 'boolean') return value;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
  return cleanText(typeof value === 'object' ? JSON.stringify(value) : String(value));
}

/** Rows may be objects, lists under a first row of names, or single values. */
export function gridOf({ name, rows, columns = [] }: TableSheet): Grid {
  const lists = rows.length > 0 && rows.every(Array.isArray);
  const [names, body] = lists ? [(rows[0] as unknown[]).map(value => String(cellOf(value) ?? '')), rows.slice(1) as unknown[][]] : [[], rows];
  const labels = new Map<string, string>(columns.map(({ key, label }) => [key, label ?? key]));
  if (!lists) for (const row of body) for (const key of isRecord(row) ? Object.keys(row) : ['value']) if (!labels.has(key)) labels.set(key, key);
  const header = lists ? names : [...labels.values()].map(cleanText), keys = [...labels.keys()];
  const shown = new Map(columns.flatMap(({ key, show }) => show ? [[key, show]] : []));
  // A list that is longer than the row of names still keeps all of its values.
  const width = lists ? body.reduce<number>((most, row) => Math.max(most, (row as unknown[]).length), header.length) : header.length;
  while (header.length < width) header.push('');
  if (body.length > MAX_ROWS || width > MAX_COLUMNS) throw usage(`A spreadsheet holds ${MAX_ROWS} rows and ${MAX_COLUMNS} columns; "${name}" has ${body.length} and ${width}. Nothing was written. Export it in parts.`);
  return { name, header, rows: body.map(row => {
    // Only an all-list table has positional columns. In a mixed table a list belongs in the value cell.
    if (lists && Array.isArray(row)) return Array.from({ length: width }, (_, at) => cellOf(row[at]));
    return keys.map(key => {
      const value = isRecord(row) ? (Object.hasOwn(row, key) ? row[key] : undefined) : key === 'value' ? row : undefined;
      return cellOf(value === undefined ? value : shown.get(key)?.(value) ?? value);
    });
  }) };
}

/** Starts a formula in Excel, LibreOffice or WPS, the full-width signs in East Asian versions included. */
const FORMULA = /^[\s]*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]|^[\t\r\n]/;
/** The same after a character that begins a cell where the list separator is not a comma. */
const INNER_FORMULA = /([;\t\r\n])(?=[=+\-@\uFF1D\uFF0B\uFF0D\uFF20])/g;
const PLAIN_NUMBER = /^-?\d{1,15}(\.\d{1,15})?$/;

/**
 * A cell of a CSV file (RFC 4180). An apostrophe goes before what would run as a formula. Text that is a plain number,
 * such as "-12.5", stays one: it cannot do anything, and the column would no longer add up.
 */
export function csvCell(value: Cell): string {
  if (value === undefined) return '';
  if (typeof value !== 'string') return String(value);
  const safe = (FORMULA.test(value) && !PLAIN_NUMBER.test(value) ? `'${value}` : value).replace(INNER_FORMULA, "$1'");
  return /[",;\t\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

/** With a byte order mark, without which Excel reads Chinese in the code page of the computer. */
const csvText = ({ header, rows }: Grid): string => '\uFEFF' + [header, ...rows].map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n';

/** Text that cannot leave its cell, load a picture or become a link where the Markdown is shown. */
const markdownCell = (value: Cell): string => value === undefined ? '' : String(value)
  .replace(/\\/g, '\\\\').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/[|`[\]]/g, '\\$&').replace(/\r\n|\r|\n/g, '<br>').replace(/\t/g, ' ');

function markdownTable({ header, rows }: Grid): string {
  if (!header.length) return '';
  const line = (cells: readonly string[]) => `| ${cells.join(' | ')} |`;
  const numeric = header.map((_, at) => rows.some(row => typeof row[at] === 'number') && rows.every(row => row[at] === undefined || typeof row[at] === 'number'));
  return [line(header.map(markdownCell)), line(numeric.map(right => right ? '---:' : '---')), ...rows.map(row => line(row.map(markdownCell)))].join('\n') + '\n';
}

function markdownText(title: string, main: Grid, more: readonly Grid[], summary: Readonly<Record<string, unknown>>): string {
  const facts = Object.entries(summary).map(([key, value]) => `- ${markdownCell(cleanText(key))}: ${markdownCell(cellOf(value))}`);
  return [`# ${markdownCell(title)}\n`, ...(facts.length ? [facts.join('\n') + '\n'] : []), markdownTable(main),
    ...more.map(grid => `## ${markdownCell(grid.name)}\n\n${markdownTable(grid)}`)].filter(Boolean).join('\n');
}

const CONTENT_TYPES: Readonly<Record<TableFormat, string>> = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', csv: 'text/csv; charset=utf-8', json: 'application/json; charset=utf-8', md: 'text/markdown; charset=utf-8'
};

/** The title as a file name; whoever writes the file still cleans it for the file system. */
const fileName = (title: string, format: TableFormat) => `${title.replace(/[\\/]+/g, '_').replace(/\s+/g, ' ').trim() || 'table'}.${format}`;

export function exportTable(format: TableFormat, { title: given, rows, columns, csvColumns = columns, summary = {}, summaryName = 'Summary', more = [], csv }: TableInput): TableFile {
  const title = cleanText(given).replace(/\s+/g, ' ').trim().slice(0, 200) || 'Table';
  const main = gridOf({ name: title, ...(format === 'csv' ? csv ?? { rows, columns: csvColumns } : { rows, columns }) });
  const text = (value: string) => Buffer.from(value, 'utf8');
  const build: Readonly<Record<TableFormat, () => Buffer>> = {
    csv: () => text(csvText(main)),
    md: () => text(markdownText(title, main, more.map(gridOf), summary)),
    // The rows as they came, with the keys programs know them by.
    json: () => text(JSON.stringify({ title, ...(Object.keys(summary).length ? { summary } : {}), rows, ...(more.length ? { more: more.map(({ name, rows: others }) => ({ name, rows: others })) } : {}) }, null, 2) + '\n'),
    xlsx: () => xlsxFile(title, [main, ...more.map(gridOf), ...(Object.keys(summary).length ? [gridOf({ name: summaryName, rows: Object.entries(summary).map(([item, value]) => ({ item, value })), columns: [{ key: 'item', label: summaryName }, { key: 'value', label: '' }] })] : [])])
  };
  return { name: fileName(title, format), bytes: build[format](), contentType: CONTENT_TYPES[format], rows: main.rows.length };
}
