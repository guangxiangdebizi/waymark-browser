import { readFileSync } from 'node:fs';

/**
 * The few CPython behaviours the official WebArena evaluators rely on, ported so the evaluator port (official.ts) gives
 * the same answer as the Python original on the same input: urllib.parse.urlparse / parse_qs (URLEvaluator),
 * html.unescape (HTMLContentEvaluator) and str() of a value Playwright returned from page.evaluate. Each is checked
 * against vectors produced by CPython (benchmarks/ablation/test/ablation_webarena_official.test.ts). The entity table is generated from
 * CPython's html module (pyHtmlEntities.json, PSF licence).
 */

export interface PyUrl { scheme: string; netloc: string; path: string; params: string; query: string; fragment: string }

const SCHEME_CHARS = /^[A-Za-z0-9+\-.]+$/;
const USES_PARAMS = new Set(['', 'ftp', 'hdl', 'prospero', 'http', 'imap', 'https', 'shttp', 'rtsp', 'rtsps', 'rtspu', 'sip', 'sips', 'mms', 'sftp', 'tel']);

/** urllib.parse.urlparse(url) with the default scheme '' and allow_fragments=True (CPython 3.10-3.12 behaviour). */
export function pyUrlParse(input: string): PyUrl {
  // WHATWG C0 control or space stripped on the left; tab, CR and LF removed everywhere.
  let url = input.replace(/^[\u0000-\u0020]+/, '').replace(/[\t\r\n]/g, '');
  let scheme = '', netloc = '', query = '', fragment = '', params = '';
  const colon = url.indexOf(':');
  if (colon > 0 && /^[A-Za-z]/.test(url[0]) && SCHEME_CHARS.test(url.slice(0, colon))) { scheme = url.slice(0, colon).toLowerCase(); url = url.slice(colon + 1); }
  if (url.startsWith('//')) {
    let delim = url.length;
    for (const c of '/?#') { const i = url.indexOf(c, 2); if (i >= 0) delim = Math.min(delim, i); }
    netloc = url.slice(2, delim); url = url.slice(delim);
  }
  const hash = url.indexOf('#');
  if (hash >= 0) { fragment = url.slice(hash + 1); url = url.slice(0, hash); }
  const q = url.indexOf('?');
  if (q >= 0) { query = url.slice(q + 1); url = url.slice(0, q); }
  if (USES_PARAMS.has(scheme) && url.includes(';')) {
    const i = url.includes('/') ? url.indexOf(';', url.lastIndexOf('/')) : url.indexOf(';');
    if (i >= 0) { params = url.slice(i + 1); url = url.slice(0, i); }
  }
  return { scheme, netloc, path: url, params, query, fragment };
}

/**
 * urllib.parse.unquote(s) with encoding utf-8, errors 'replace'. A byte-order mark is a character for Python (review
 * r8 §3.1: `?v=%EF%BB%BFword` is not `?v=word`); TextDecoder drops a leading one unless told not to.
 */
export function pyUnquote(s: string): string {
  if (!s.includes('%')) return s;
  const out: string[] = [];
  let i = 0;
  while (i < s.length) {
    if (s[i] === '%' && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) {
      const bytes: number[] = [];
      while (s[i] === '%' && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) { bytes.push(parseInt(s.slice(i + 1, i + 3), 16)); i += 3; }
      out.push(new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(Uint8Array.from(bytes)));
    } else { out.push(s[i]); i++; }
  }
  return out.join('');
}

/** urllib.parse.parse_qs(qs) with keep_blank_values=False, strict_parsing=False, separator '&'. */
export function pyParseQs(qs: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const pair of qs.split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    if (eq < 0) continue;
    const value = pair.slice(eq + 1);
    if (!value.length) continue;
    const name = pyUnquote(pair.slice(0, eq).replace(/\+/g, ' '));
    out.set(name, [...(out.get(name) ?? []), pyUnquote(value.replace(/\+/g, ' '))]);
  }
  return out;
}

interface EntityTable { html5: Record<string, string>; invalid_charrefs: Record<string, string>; invalid_codepoints: number[] }
let table: EntityTable | null = null;
const entities = () => table ??= JSON.parse(readFileSync(new URL('./pyHtmlEntities.json', import.meta.url), 'utf8')) as EntityTable;

/** html.unescape(s), CPython's algorithm over the HTML5 entity table. */
export function pyHtmlUnescape(s: string): string {
  if (!s.includes('&')) return s;
  const t = entities(), invalid = new Set(t.invalid_codepoints);
  return s.replace(/&(#[0-9]+;?|#[xX][0-9a-fA-F]+;?|[^\t\n\f <&#;]{1,32};?)/gu, (_m, ref: string) => {
    if (ref[0] === '#') {
      const digits = ref.replace(/;$/, '');
      const num = /^#[xX]/.test(digits) ? BigInt(`0x${digits.slice(2)}`) : BigInt(digits.slice(1));
      if (num <= 0x10ffffn && t.invalid_charrefs[String(num)] !== undefined) return t.invalid_charrefs[String(num)];
      if ((num >= 0xd800n && num <= 0xdfffn) || num > 0x10ffffn) return '\uFFFD';
      if (invalid.has(Number(num))) return '';
      return String.fromCodePoint(Number(num));
    }
    if (t.html5[ref] !== undefined) return t.html5[ref];
    const chars = [...ref];
    for (let x = chars.length - 1; x > 1; x--) {
      const prefix = chars.slice(0, x).join('');
      if (t.html5[prefix] !== undefined) return t.html5[prefix] + chars.slice(x).join('');
    }
    return `&${ref}`;
  });
}

function pyFloatRepr(n: number): string {
  if (Number.isNaN(n)) return 'nan';
  if (!Number.isFinite(n)) return n > 0 ? 'inf' : '-inf';
  if (Object.is(n, -0)) return '-0.0';
  // toExponential() without digits is the shortest round-trip form, as Python's repr.
  const [mantissa, expText] = n.toExponential().split('e');
  const exp = Number(expText);
  if (exp < -4 || exp >= 16) return `${mantissa}e${exp < 0 ? '-' : '+'}${String(Math.abs(exp)).padStart(2, '0')}`;
  const fixed = String(n);
  return fixed.includes('.') ? fixed : `${fixed}.0`;
}

/**
 * str(x) in Python of the value Playwright returns from page.evaluate: null -> 'None', booleans 'True'/'False',
 * integral numbers below 1e21 as Python int (digits), other numbers as Python float repr, strings as they are, lists and
 * objects as Python list/dict repr. undefined -> 'None'.
 */
export function pyStr(value: unknown): string {
  return typeof value === 'string' ? value : pyRepr(value);
}

/**
 * Code points Python's repr() escapes in a str: those str.isprintable() rejects (categories Cc, Cf, Cs, Co, Cn, Zl, Zp
 * and Zs other than the ASCII space), review r8 §3.1 (a list holding a no-break space is `['a\\xa0b']` in Python).
 * The categories come from the JavaScript engine's Unicode version, not Python's (code points assigned in between can
 * differ).
 */
const PY_NOT_PRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]/u;

function pyStrRepr(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  let body = '';
  for (const ch of value) {
    const cp = ch.codePointAt(0)!;
    if (ch === '\\') body += '\\\\';
    else if (ch === quote) body += `\\${ch}`;
    else if (ch === '\n') body += '\\n';
    else if (ch === '\r') body += '\\r';
    else if (ch === '\t') body += '\\t';
    else if (ch !== ' ' && PY_NOT_PRINTABLE.test(ch)) body += cp < 0x100 ? `\\x${cp.toString(16).padStart(2, '0')}` : cp < 0x10000 ? `\\u${cp.toString(16).padStart(4, '0')}` : `\\U${cp.toString(16).padStart(8, '0')}`;
    else body += ch;
  }
  return quote + body + quote;
}

function pyRepr(value: unknown): string {
  if (value === null || value === undefined) return 'None';
  if (value === true) return 'True';
  if (value === false) return 'False';
  if (typeof value === 'number') return Number.isInteger(value) && Math.abs(value) < 1e21 && !Object.is(value, -0) ? String(value) : pyFloatRepr(value);
  if (typeof value === 'string') return pyStrRepr(value);
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(', ')}]`;
  if (typeof value === 'object') return `{${Object.entries(value as Record<string, unknown>).map(([k, v]) => `${pyRepr(k)}: ${pyRepr(v)}`).join(', ')}}`;
  return String(value);
}
