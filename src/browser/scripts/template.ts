/**
 * What several texts or addresses of the same place have in common. `Order 1001` and `Order 1002` are the text
 * `Order ` and one part that varies; that part becomes an input of the script (#147).
 */
export interface Varying { values: string[]; hint: string }
export type Part = string | Varying;

const TOKEN = /\p{Script=Han}|[^\s\p{Script=Han}]+|\s+/gu;
const WORD = /[\p{L}\p{N}]/u;

export const isVarying = (part: Part): part is Varying => typeof part !== 'string';
export const slug = (text: string): string => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '').slice(0, 40).replace(/_+$/, '');
const same = (values: readonly string[]): boolean => values.every(value => value === values[0]);

/** Adjacent varying parts, also with only a space between them, are one: a first and a last name are not two inputs. */
function joined(columns: string[][]): string[][] {
  const out: string[][] = [];
  const merge = (into: string[], from: string[]) => into.forEach((_, run) => { into[run] += from[run]; });
  for (const [i, column] of columns.entries()) {
    const last = out.at(-1), blank = same(column) && !column[0].trim();
    if (last && !same(last) && (!same(column) || blank && i + 1 < columns.length && !same(columns[i + 1]))) merge(last, column);
    else if (last && same(last) && same(column)) merge(last, column);
    else out.push([...column]);
  }
  return out;
}

function columnsOf(texts: readonly string[]): string[][] {
  const tokens = texts.map(text => text.match(TOKEN) ?? []);
  if (same(tokens.map(list => String(list.length)))) return tokens[0].map((_, i) => tokens.map(list => list[i]));
  // Of different lengths: what they begin and end with is common, all between varies.
  const shortest = Math.min(...tokens.map(list => list.length));
  let head = 0, tail = 0;
  while (head < shortest && same(tokens.map(list => list[head]))) head++;
  while (tail < shortest - head && same(tokens.map(list => list.at(-1 - tail)!))) tail++;
  const pick = (from: number, to: (list: string[]) => number) => tokens.map(list => list.slice(from, to(list)).join(''));
  return [...head ? [pick(0, () => head)] : [], pick(head, list => list.length - tail), ...tail ? [tokens.map(list => list.slice(list.length - tail).join(''))] : []];
}

/** The parts of these texts, or undefined when they share no word: then they are not forms of one text. */
export function textTemplate(texts: readonly string[], hint = 'value'): Part[] | undefined {
  if (same(texts)) return [texts[0]];
  const columns = joined(columnsOf(texts));
  if (!columns.some(column => same(column) && WORD.test(column[0])) || columns.some(column => !same(column) && column.some(value => !value.trim()))) return undefined;
  return columns.map((column, i) => same(column) ? column[0] : { values: column, hint: slug(columns[i - 1]?.[0] ?? '') || slug(hint) || 'value' });
}

export interface UrlTemplate { origin: string; path: Part[]; query: Array<[key: string, value: Part]>; hash: Part[]; /** None of the named places in the path is common. */ loose: boolean }

const decoded = (text: string): string => { try { return decodeURIComponent(text); } catch { return text; } };

function segments(lists: string[][], hint: string): Part[] | undefined {
  if (!same(lists.map(list => String(list.length)))) return undefined;
  const parts: Part[] = [];
  for (let i = 0; i < lists[0].length; i++) {
    const values = lists.map(list => list[i]);
    if (same(values)) { parts.push(values[0]); continue; }
    if (values.some(value => !value)) return undefined;
    const before = parts.at(-1);
    parts.push({ values: values.map(decoded), hint: slug(typeof before === 'string' ? decoded(before) : '') || hint });
  }
  return parts;
}

/**
 * The common form of these addresses: the same origin and as many path segments, of which some vary. A query key that not
 * every address has is left out. What the ledger masked (`***`) varies as well: nobody knows its value any more.
 */
export function urlTemplate(urls: readonly string[]): UrlTemplate | undefined {
  if (!urls.every(url => URL.canParse(url))) return undefined;
  const all = urls.map(url => new URL(url));
  if (!same(all.map(url => url.origin)) || all[0].origin === 'null') return undefined;
  const path = segments(all.map(url => url.pathname.split('/')), 'path'), hash = segments(all.map(url => url.hash.split('/')), 'section');
  if (!path || !hash) return undefined;
  const query = [...new Set(all[0].searchParams.keys())].filter(key => all.every(url => url.searchParams.has(key))).map((key): [string, Part] => {
    const values = all.map(url => url.searchParams.get(key)!);
    return [key, same(values) && values[0] !== '***' ? values[0] : { values, hint: slug(key) || 'query' }];
  });
  const named = path.filter(part => part !== '');
  return { origin: all[0].origin, path, query, hash, loose: named.length > 0 && named.every(isVarying) };
}

const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/** `name` says which input a varying part is; undefined where none of them is it. */
export function writeUrl(template: UrlTemplate, name: (part: Varying) => string): string {
  const place = (part: Part) => isVarying(part) ? `{{${name(part)}}}` : part;
  const query = template.query.map(([key, value]) => `${encodeURIComponent(key)}=${isVarying(value) ? place(value) : encodeURIComponent(value)}`).join('&');
  return template.origin + template.path.map(place).join('/') + (query ? `?${query}` : '') + template.hash.map(place).join('/');
}

/** A check of `expect.url` for origin and path. The query is left out: the ledger masks parts of it, and sites add to it. */
export function urlCheck(template: UrlTemplate, name: (part: Varying) => string | undefined): string {
  const place = (part: Part) => {
    if (!isVarying(part)) return escapeRegex(part);
    const input = name(part);
    return input ? `{{${input}}}` : '[^\\/?#]+';
  };
  const route = template.hash.length > 1 ? template.hash.map(place).join('\\/') : '';
  return `/^${escapeRegex(template.origin)}${template.path.map(place).join('\\/')}${route ? `(?:\\?[^#]*)?${route}` : ''}(?:[?#]|$)/`;
}
