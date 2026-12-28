import { deflateRawSync } from 'node:zlib';

/**
 * The smallest workbook (Office Open XML, ECMA-376) that Excel, LibreOffice and WPS open without a repair: a bold
 * header row that stays in view, columns as wide as their text, and strings that are strings. There is no formula in
 * it: a text cell is typed as text, and `quotePrefix` keeps it text when somebody edits the cell.
 */
export type Cell = string | number | boolean | undefined;
export interface Grid { name: string; header: string[]; rows: Cell[][] }

const HEADER = 1, TEXT = 2, WRAPPED = 3;
/** Longer text makes Excel call the file damaged. */
const MAX_TEXT = 32_767;
const WIDTH = { min: 8, max: 60, sampled: 2000 };

const CRC = Uint32Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** A ZIP archive of a few small parts: no ZIP64, and every name plain ASCII. */
export function zip(parts: ReadonlyArray<readonly [name: string, content: string]>, now = new Date()): Buffer {
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const date = (Math.max(0, now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const local: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of parts) {
    const raw = Buffer.from(content, 'utf8'), data = deflateRawSync(raw), path = Buffer.from(name, 'latin1');
    // Version 2.0, deflate, time, date, CRC and sizes: the same 26 bytes stand in both headers.
    const facts = Buffer.alloc(26);
    [20, 0, 8, time, date].forEach((value, at) => facts.writeUInt16LE(value, at * 2));
    [crc32(raw), data.length, raw.length].forEach((value, at) => facts.writeUInt32LE(value, 10 + at * 4));
    facts.writeUInt16LE(path.length, 22);
    const place = Buffer.alloc(14);
    place.writeUInt32LE(offset, 10);
    local.push(Buffer.from('PK\x03\x04', 'latin1'), facts, path, data);
    central.push(Buffer.from('PK\x01\x02\x14\x00', 'latin1'), facts, place, path);
    offset += 4 + facts.length + path.length + data.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22);
  end.write('PK\x05\x06', 'latin1');
  end.writeUInt16LE(parts.length, 8); end.writeUInt16LE(parts.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

const xml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** Excel reads _x000D_ in a text as a character code, so an underscore that would begin one is written as a code itself. */
const cellText = (text: string) => xml(cut(text.replace(/\r\n?/g, '\n')).replace(/_(?=x[0-9A-Fa-f]{4}_)/g, '_x005F_'));

function cut(text: string): string {
  if (text.length <= MAX_TEXT) return text;
  const note = `… [cut: ${text.length} characters]`;
  // Not between the halves of a surrogate pair.
  return text.slice(0, MAX_TEXT - note.length).replace(/[\uD800-\uDBFF]$/, '') + note;
}

/** A1, B1, ... Z1, AA1. */
export function columnName(index: number): string {
  let name = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + (n - 1) % 26) + name;
  return name;
}

// Chinese, Japanese and Korean characters, full-width forms and emoji take the room of two digits.
const WIDE = /[\u1100-\u115F\u2E80-\uA4CF\uA960-\uA97F\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF01-\uFF60\uFFE0-\uFFE6\u{1F300}-\u{1FAFF}\u{20000}-\u{3FFFD}]/gu;
export function displayWidth(text: string): number {
  return [...text].length + (text.match(WIDE)?.length ?? 0);
}
const longestLine = (value: Cell) => value === undefined ? 0 : Math.max(...String(value).slice(0, 400).split(/\r\n?|\n/).map(displayWidth));

function widths({ header, rows }: Grid): number[] {
  const sample = rows.slice(0, WIDTH.sampled);
  return header.map((name, at) => Math.min(WIDTH.max, Math.max(WIDTH.min, sample.reduce((most, row) => Math.max(most, longestLine(row[at])), longestLine(name)) + 2)));
}

function cellXml(value: Cell, at: number, row: number, style?: number): string {
  if (value === undefined) return '';
  const place = `r="${columnName(at)}${row}"`;
  if (typeof value === 'number') return `<c ${place}><v>${value}</v></c>`;
  if (typeof value === 'boolean') return `<c ${place} t="b"><v>${Number(value)}</v></c>`;
  return `<c ${place} s="${style ?? (/[\r\n]/.test(value) ? WRAPPED : TEXT)}" t="inlineStr"><is><t xml:space="preserve">${cellText(value)}</t></is></c>`;
}

const PROLOG = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const RELATIONS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE = 'http://schemas.openxmlformats.org/package/2006';

function sheetXml(grid: Grid, first: boolean): string {
  const row = (cells: readonly Cell[], at: number, style?: number) => `<row r="${at}">${cells.map((value, column) => cellXml(value, column, at, style)).join('')}</row>`;
  const columns = widths(grid).map((width, at) => `<col min="${at + 1}" max="${at + 1}" width="${width}" customWidth="1"/>`).join('');
  return `${PROLOG}<worksheet xmlns="${MAIN}"><sheetViews><sheetView${first ? ' tabSelected="1"' : ''} workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews>`
    + `<sheetFormatPr defaultRowHeight="15"/>${columns ? `<cols>${columns}</cols>` : ''}<sheetData>${grid.header.length ? row(grid.header, 1, HEADER) : ''}${grid.rows.map((cells, at) => row(cells, at + 2)).join('')}</sheetData></worksheet>`;
}

/** Excel allows 31 characters, none of []:*?/\, no apostrophe at an end, and every name once whatever its case. */
export function sheetNames(titles: readonly string[]): string[] {
  const used = new Set(['history']);
  return titles.map((title, at) => {
    const clean = title.replace(/[[\]:*?/\\]+/g, ' ').replace(/\s+/g, ' ').replace(/^[' ]+|[' ]+$/g, '') || `Sheet${at + 1}`;
    const fit = (text: string, room: number) => { let short = ''; for (const char of text) { if (short.length + char.length > room) break; short += char; } return short.replace(/[' ]+$/, ''); };
    let name = fit(clean, 31);
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${fit(clean, 27)} ${n}`;
    used.add(name.toLowerCase());
    return name;
  });
}

const STYLES = `${PROLOG}<styleSheet xmlns="${MAIN}"><fonts count="2"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts>`
  + '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFEDEFF5"/><bgColor indexed="64"/></patternFill></fill></fills>'
  + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
  + '<cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" quotePrefix="1" applyFont="1" applyFill="1"/>'
  + '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" quotePrefix="1"/><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" quotePrefix="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf></cellXfs>'
  + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';

export function xlsxFile(title: string, grids: readonly Grid[], now = new Date()): Buffer {
  const names = sheetNames(grids.map(({ name }) => name)), stamp = `${now.toISOString().slice(0, 19)}Z`;
  const sheet = (at: number) => `worksheets/sheet${at + 1}.xml`;
  return zip([
    ['[Content_Types].xml', `${PROLOG}<Types xmlns="${PACKAGE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>`
      + `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>`
      + grids.map((_, at) => `<Override PartName="/xl/${sheet(at)}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')
      + '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>'],
    ['_rels/.rels', `${PROLOG}<Relationships xmlns="${PACKAGE}/relationships"><Relationship Id="rId1" Type="${RELATIONS}/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="${PACKAGE}/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`],
    ['docProps/core.xml', `${PROLOG}<cp:coreProperties xmlns:cp="${PACKAGE}/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${xml(title)}</dc:title><dc:creator>Waymark</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${stamp}</dcterms:created></cp:coreProperties>`],
    ['xl/workbook.xml', `${PROLOG}<workbook xmlns="${MAIN}" xmlns:r="${RELATIONS}"><sheets>${names.map((name, at) => `<sheet name="${xml(name)}" sheetId="${at + 1}" r:id="rId${at + 1}"/>`).join('')}</sheets></workbook>`],
    ['xl/_rels/workbook.xml.rels', `${PROLOG}<Relationships xmlns="${PACKAGE}/relationships">${grids.map((_, at) => `<Relationship Id="rId${at + 1}" Type="${RELATIONS}/worksheet" Target="${sheet(at)}"/>`).join('')}<Relationship Id="rId${grids.length + 1}" Type="${RELATIONS}/styles" Target="styles.xml"/></Relationships>`],
    ['xl/styles.xml', STYLES],
    ...grids.map((grid, at) => [`xl/${sheet(at)}`, sheetXml(grid, at === 0)] as const)
  ], now);
}
