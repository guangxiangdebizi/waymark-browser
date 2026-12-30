import { StringDecoder } from 'node:string_decoder';

/**
 * What a program says while it runs, and what it leaves as its result (docs/mounting.md). It has to say nothing: then its
 * last line is the conclusion. A line that is a JSON object with `progress` tells how far it is; the last line that is one
 * with a field of a result is the result, in the form modules have (schedules/results.ts). A program that prints one JSON
 * text over several lines, as many do, is understood too.
 */
export type ProgramResult = Record<string, unknown>;
export interface Progress { done: number; total: number; now: string }

const RESULT_FIELDS = ['ok', 'error', 'summary', 'rows', 'blocks', 'found', 'next', 'more', 'done'];
/** So much of what it prints is kept to be read as one JSON text at the end. Rows of a year fit; a program that prints its log for days does not fill the memory. */
const WHOLE_CHARS = 32 * 1024 * 1024;
/** The last lines, for the reason of a failure and the conclusion of a success. */
const LAST_LINES = 40, LONGEST = 10_000;

const isObject = (value: unknown): value is ProgramResult => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
function objectIn(line: string): ProgramResult | undefined {
  if (!line.startsWith('{') || !line.endsWith('}')) return undefined;
  try { const value = JSON.parse(line) as unknown; return isObject(value) ? value : undefined; } catch { return undefined; }
}

function progressIn({ progress, now }: ProgramResult): Progress | undefined {
  const [done, total] = Array.isArray(progress) ? progress.map(Number) : [Number(progress), NaN];
  return Number.isFinite(done) ? { done, total: Number.isFinite(total) ? total : 0, now: typeof now === 'string' ? now : '' } : undefined;
}

/** The code page programs on this Windows write in when nobody told them better. */
export function legacyEncoding(locale = Intl.DateTimeFormat().resolvedOptions().locale): string {
  const [language, ...rest] = locale.toLowerCase().split('-');
  if (language === 'zh') return rest.some(part => ['tw', 'hk', 'mo', 'hant'].includes(part)) ? 'big5' : 'gb18030';
  return ({ ja: 'shift_jis', ko: 'euc-kr', ru: 'windows-1251', uk: 'windows-1251', el: 'windows-1253', tr: 'windows-1254', he: 'windows-1255', ar: 'windows-1256', pl: 'windows-1250', cs: 'windows-1250', hu: 'windows-1250', th: 'windows-874', vi: 'windows-1258' } as Record<string, string>)[language] ?? 'windows-1252';
}

/** Making one takes longer than reading a line with it. */
const UTF8 = new TextDecoder('utf-8', { fatal: true });

/** Lines of one stream. UTF-8 is what it is asked for; a line that is none is in the code page of the computer. */
class Lines {
  private rest: Buffer[] = [];
  private size = 0;
  constructor(private readonly encoding: string, private readonly on: (line: string) => void) {}
  push(chunk: Buffer): void {
    let from = 0;
    for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, from)) { this.rest.push(chunk.subarray(from, end)); this.flush(); from = end + 1; }
    if (from < chunk.length) this.begun(chunk.subarray(from));
  }
  /** The beginning of a line. What it writes over is gone, as on a terminal: a progress bar has no other end for hours. A line longer than any result goes on in parts. */
  private begun(part: Buffer): void {
    const over = part.lastIndexOf(13, -2);
    if (over >= 0) { this.rest = []; this.size = 0; }
    const left = over < 0 ? part : part.subarray(over);
    this.rest.push(left);
    if ((this.size += left.length) > WHOLE_CHARS) this.flush();
  }
  flush(): void {
    this.size = 0;
    if (!this.rest.length) { this.on(''); return; }
    const bytes = this.rest.length === 1 ? this.rest[0] : Buffer.concat(this.rest);
    this.rest = [];
    this.on(this.text(bytes).replace(/\r$/, ''));
  }
  end(): void { if (this.rest.length) this.flush(); }
  private text(bytes: Buffer): string {
    try { return UTF8.decode(bytes); }
    catch { try { return new TextDecoder(this.encoding).decode(bytes); } catch { return new StringDecoder('latin1').write(bytes); } }
  }
}

/** What stands on a terminal and means nothing in a text: colours and the moves of a cursor. */
// eslint-disable-next-line no-control-regex
const plain = (line: string): string => { const text = line.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, ''); return text.slice(text.lastIndexOf('\r', text.length - 2) + 1); };

export class ProgramOutput {
  private readonly out: Lines;
  private readonly err: Lines;
  private readonly last: string[] = [];
  private readonly errors: string[] = [];
  private whole: string[] | undefined = [];
  private room = WHOLE_CHARS;
  private result?: ProgramResult;

  /** `line` hears of all that is for people: not of progress, nor of the result. */
  constructor(private readonly on: { progress(progress: Progress): void; line(text: string, error: boolean): void }, encoding = legacyEncoding()) {
    this.out = new Lines(encoding, line => this.said(plain(line)));
    this.err = new Lines(encoding, line => { const text = plain(line); keep(this.errors, text); this.on.line(text, true); });
  }

  push(chunk: Buffer, error = false): void { (error ? this.err : this.out).push(chunk); }

  private said(line: string): void {
    const text = line.trim(), object = objectIn(text), progress = object && 'progress' in object ? progressIn(object) : undefined;
    if (progress) { this.on.progress(progress); return; }
    this.gather(line, text);
    if (object && RESULT_FIELDS.some(field => field in object)) { this.result = object; return; }
    keep(this.last, line);
    this.on.line(line, false);
  }

  /** A text of JSON begins as one. The lines of anything else are not kept for it. */
  private gather(line: string, text: string): void {
    if (!this.whole || !this.whole.length && !text) return;
    if (!this.whole.length && !/^[[{]/.test(text) || (this.room -= line.length + 1) < 0) this.whole = undefined; else this.whole.push(line);
  }

  /** All it said is here now. `result`: what it left, in the form of a result; without one, `last` has the end of what it said. */
  end(): { result?: ProgramResult; last: string[]; errors: string[] } {
    this.out.end();
    this.err.end();
    return { result: this.result ?? this.asOneText(), last: this.last, errors: this.errors };
  }

  private asOneText(): ProgramResult | undefined {
    const text = this.whole?.join('\n').trim() ?? '';
    if (!/^[[{]/.test(text)) return undefined;
    let value: unknown;
    try { value = JSON.parse(text); } catch { return undefined; }
    this.last.length = 0;
    if (Array.isArray(value)) return { rows: value };
    return isObject(value) ? RESULT_FIELDS.some(field => field in value) ? value : { rows: [value] } : undefined;
  }
}

function keep(lines: string[], line: string): void {
  if (!line.trim()) return;
  lines.push(line.length > LONGEST ? line.slice(0, LONGEST) : line);
  if (lines.length > LAST_LINES) lines.shift();
}
