import { isText, unpack } from './redact.js';

/** One readable value inside something a page sent: where it was and what had to be undone to see it. */
export interface Piece { path: string; text: string; through: string[] }

const MAX_DEPTH = 6;
const MAX_PIECES = 5000;
const BASE64 = /^[A-Za-z0-9+/_-]{16,}={0,2}$/;
const FORM = /^[\w.%[\]~-]+=[^\s<>]*$/;
const join = (path: string, name: string | number) => path ? `${path}.${name}` : String(name);

/**
 * Everything readable in a body or an address, however it was wrapped: JSON, forms, URL encoding, base64, gzip, deflate,
 * and those inside one another. What a site encrypted stays closed and yields nothing.
 */
export function piecesOf(content: Buffer | string, encoding = ''): Piece[] {
  const found: Piece[] = [];
  const text = (value: string, path: string, through: string[], depth: number): void => {
    if (found.length >= MAX_PIECES || !value) return;
    found.push({ path, text: value, through });
    if (depth >= MAX_DEPTH) return;
    if (/^\s*[[{"]/.test(value)) {
      let data: unknown;
      try { data = JSON.parse(value); } catch { data = undefined; }
      if (data !== undefined) { found.pop(); walk(data, path, through, depth + 1); return; }
    }
    const wrapped = BASE64.test(value) ? Buffer.from(value, 'base64') : undefined;
    // The padding of base64 looks like a field without a value: what opens into something readable is no field name.
    if (FORM.test(value) && !(wrapped && (unpack(wrapped) || readable(wrapped)))) {
      found.pop();
      for (const pair of value.split('&')) { const cut = pair.indexOf('='); text(plain(cut < 0 ? pair : pair.slice(cut + 1)), join(path, plain(cut < 0 ? '' : pair.slice(0, cut))), through, depth + 1); }
      return;
    }
    if (/%[0-9a-f]{2}/i.test(value)) { const clear = plain(value); if (clear !== value) text(clear, path, [...through, 'url'], depth + 1); }
    if (wrapped) bytes(wrapped, path, [...through, 'base64'], depth + 1);
  };
  const walk = (value: unknown, path: string, through: string[], depth: number): void => {
    if (found.length >= MAX_PIECES) return;
    if (Array.isArray(value)) value.forEach((item, i) => walk(item, join(path, i), through, depth));
    else if (value && typeof value === 'object') for (const [name, item] of Object.entries(value)) walk(item, join(path, name), through, depth);
    else if (value !== null && value !== undefined) text(String(value), path, through, depth);
  };
  const bytes = (value: Buffer, path: string, through: string[], depth: number, packed = ''): void => {
    const open = unpack(value, packed);
    if (open) { if (depth < MAX_DEPTH) bytes(open, path, [...through, 'gzip'], depth + 1); return; }
    if (readable(value)) text(value.toString('utf8'), path, through, depth);
  };
  if (typeof content === 'string') text(content, '', [], 0); else bytes(content, '', [], 0, encoding);
  return found;
}

const UNPRINTABLE = /[^\t\n\r\x20-\x7e\u00a0-\uffff]/;
const readable = (value: Buffer): boolean => value.length >= 4 && isText(value) && !UNPRINTABLE.test(value.toString('utf8', 0, 512));
function plain(value: string): string { try { return decodeURIComponent(value.replaceAll('+', ' ')); } catch { return value; } }

/** Shannon entropy in bits per byte: text stays below 6, what is compressed or encrypted comes close to 8. */
export function entropy(content: Buffer): number {
  if (!content.length) return 0;
  const counts = new Array<number>(256).fill(0);
  for (const byte of content) counts[byte]++;
  return counts.reduce((sum, n) => n ? sum - n / content.length * Math.log2(n / content.length) : sum, 0);
}
