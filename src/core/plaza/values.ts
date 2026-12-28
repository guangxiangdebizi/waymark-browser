import { z } from 'zod';

/**
 * How a pack says where a value is and what it means (#330). Data, no code: a path into the site's own data, or a selector
 * on the page, then at most one expression that cuts a piece out, and a unit. Several ways are tried in order, as sites
 * show the same thing in one form today and in another tomorrow.
 *
 * A path goes by names: `stat.view`, `"webapp.user-detail".userInfo` (a name with dots in it), `list.0` (the first of a
 * list), `parts[].text` or `parts.text` (all of them), `interactions[type=fans].count` (the one that says so). Sites write
 * a single thing now as itself and now as a list of one, and `offers.price` finds it in both.
 */
export const KNOWN_UNIT = /^(?:count|number|price|currency|unix s|unix ms|time(?: [+-]\d{1,2})?|ago|x id|tiktok id|text|html|mm:ss|ms|share|stock|true|false)$/;
const text = z.string().min(1);
const selection = z.object({
  selector: text.max(600).optional(), role: text.max(40).optional(), name: text.max(200).optional(), text: text.max(200).optional(), attr: text.max(80).optional(), column: text.max(200).optional(), all: z.boolean().optional()
}).strict();
const wayObject = z.object({
  /** In the site's data. `source` is what it was called before. */
  path: text.max(300).optional(), source: text.max(300).optional(),
  /** Looks for the value further down: the first object that has all these names, `follower_count,username`; `path` goes on from there. */
  find: text.max(200).optional(),
  /** On the page: `h3`, `a@href`, `@data-id` of the item itself, `.` for all its text. */
  select: z.union([text.max(600), selection]).optional(),
  /** Of the page as a whole. */
  page: z.enum(['title', 'url']).optional(),
  /** Put together: `https://www.bilibili.com/video/{bvid}`; the names in it are paths, or fields read before. */
  template: text.max(400).optional(),
  /** The first group of this expression, or all it finds. */
  match: text.max(300).refine(source => { try { new RegExp(source, 'u'); return true; } catch { return false; } }, 'match is a regular expression').optional(),
  /** count, number, price, currency, stock, unix s, unix ms, time, time +8, ago, x id, tiktok id, share, html, text, true or false. Any other is a note, and the value stays as it is: up to 0.38 only the times were read. */
  unit: z.string().max(40).optional(),
  /** Of several values: their sum, or their texts one after the other with this between them. */
  sum: z.boolean().optional(), join: z.string().max(10).optional()
}).strict().refine(way => [way.path ?? way.source ?? way.find, way.select, way.page, way.template].filter(item => item !== undefined).length === 1, 'a way is one of path (with find), select, page or template');
export type ValueWay = string | z.infer<typeof wayObject>;
const waySchema = z.union([text.max(600), wayObject]);
/** null: the site does not show it. */
export const fieldSchema = z.union([waySchema, z.null(), z.array(waySchema).min(1)]);
export type FieldRule = z.infer<typeof fieldSchema>;

export const objectOf = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// ------------------------------------------------------------------------------------------------------- paths
interface Step { name?: string; every?: boolean; where?: [string, string] }
const STEP = /(?:"([^"]+)"|([^.[\]"]+))?((?:\[[^\]]*\])*)(?:\.|$)/gy;
const steps = new Map<string, Step[]>();

function stepsOf(path: string): Step[] {
  let known = steps.get(path);
  if (!known) {
    known = [];
    for (const [whole, quoted, plain, brackets] of path.matchAll(STEP)) {
      if (!whole) break;
      const name = quoted ?? plain;
      if (name) known.push({ name });
      for (const [, inside] of brackets.matchAll(/\[([^\]]*)\]/g)) {
        const at = inside.indexOf('=');
        known.push(at < 0 ? inside ? { name: inside } : { every: true } : { where: [inside.slice(0, at), inside.slice(at + 1)] });
      }
    }
    steps.set(path, known);
  }
  return known;
}

/** Everything a path leads to; more than one thing only where there is a list on the way. */
export function atPath(from: unknown, path: string): unknown[] {
  let found = [from];
  for (const { name, every, where } of stepsOf(path)) {
    found = found.flatMap(item => {
      if (every) return Array.isArray(item) ? item : objectOf(item) ? Object.values(item) : [];
      if (where) { const one = (Array.isArray(item) ? item : []).find(entry => String(atPath(entry, where[0])[0] ?? '') === where[1]); return one === undefined ? [] : [one]; }
      const all = Array.isArray(item) && !/^\d+$/.test(name!) ? item : [item];
      return all.flatMap(one => { const next = one && typeof one === 'object' ? (one as Record<string, unknown>)[name!] : undefined; return next === undefined || next === null ? [] : [next]; });
    });
    if (!found.length) break;
  }
  return found;
}

const HAS_DEPTH = 60;
/** Every object below `from` that has all these names, the outer ones first. Sites keep their items deep in their data, and move them. */
export function having(from: unknown, names: string, most = Infinity): Array<Record<string, unknown>> {
  const wanted = names.split(',').map(name => name.trim()).filter(Boolean), found: Array<Record<string, unknown>> = [], seen = new Set<unknown>();
  let level: unknown[] = [from];
  for (let depth = 0; level.length && depth < HAS_DEPTH && found.length < most; depth++) {
    const next: unknown[] = [];
    for (const item of level) {
      if (!item || typeof item !== 'object' || seen.has(item)) continue;
      seen.add(item);
      if (!Array.isArray(item) && wanted.every(name => { const value = (item as Record<string, unknown>)[name]; return value !== undefined && value !== null; })) found.push(item as Record<string, unknown>);
      next.push(...Object.values(item));
    }
    level = next;
  }
  return found.slice(0, most);
}

// ------------------------------------------------------------------------------------------------------- units
const SCALE: Record<string, number> = { 亿: 1e8, 億: 1e8, 万: 1e4, 萬: 1e4, 千: 1e3, k: 1e3, m: 1e6, b: 1e9, thousand: 1e3, million: 1e6, billion: 1e9 };

/** 1,234 · 1.2万 · 3.4K · 1,2 M · 15.2 million · "12 comments". */
export function countOf(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  // Some languages put a space between the thousands, and all may put one before the scale.
  const found = /(\d+(?:[.,]\d+)*)\s*(亿|億|万|萬|千|thousand|million|billion|[KMB](?!\p{L}))?/iu.exec(String(value ?? '').replace(/(?<=\d)[\s\u00a0\u202f](?=\d{3}(?!\d))/g, ''));
  if (!found) return undefined;
  const scale = SCALE[found[2]?.toLowerCase() ?? ''] ?? 1, digits = found[1];
  // Points and commas in threes only group the digits, unless a scale follows: 1.2 万 is twelve thousand.
  const plain = /^\d{1,3}(?:[.,]\d{3})+$/.test(digits) && scale === 1 ? digits.replace(/[.,]/g, '') : digits.replace(/,(?=\d{3}(?:\D|$))/g, '').replace(',', '.');
  const number = Number.parseFloat(plain) * scale;
  return Number.isFinite(number) ? Math.round(number) : undefined;
}

/** The first amount of a text: $1,299.00 · 1.299,00 € · 1 299,00 € · ¥399 · 129.0000. */
export function priceOf(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  // A space or a mark before three digits groups them, as in French and in Swiss shops; a page gives every kind of space as a plain one.
  const digits = /\d[\d.,]*/.exec(String(value ?? '').replace(/(?<=\d)[\s\u00a0\u202f'’](?=\d{3}(?!\d))/g, ''))?.[0].replace(/[.,]+$/, '');
  if (!digits) return undefined;
  // Three digits after a point are thousands, any other number of them is a part.
  const cents = /[.,](\d{1,2}|\d{4,})$/.exec(digits), whole = (cents ? digits.slice(0, cents.index) : digits).replace(/[.,]/g, ''), number = Number(cents ? `${whole}.${cents[1]}` : whole);
  return Number.isFinite(number) ? number : undefined;
}
const SIGNS: Record<string, string> = { '€': 'EUR', '£': 'GBP', '₩': 'KRW', '₹': 'INR', '₽': 'RUB', '₺': 'TRY', '฿': 'THB', '₫': 'VND', 元: 'CNY', 円: 'JPY' };
const currencyOf = (value: unknown): string | undefined => { const said = String(value ?? ''); return /\b([A-Z]{3})\b/.exec(said)?.[1] ?? Object.entries(SIGNS).find(([sign]) => said.includes(sign))?.[1] ?? /[$¥￥]/.exec(said)?.[0]; };

const iso = (at: number): string | undefined => Number.isFinite(at) && at > 0 && at < 8.64e15 ? new Date(at).toISOString() : undefined;
/** `zone`: hours from UTC of a time that names none, as sites for one country write it. */
function timeOf(value: unknown, zone = 0): string | undefined {
  const said = String(value ?? '').trim();
  if (/^\d{9,11}$/.test(said)) return iso(Number(said) * 1000);
  if (/^\d{12,14}$/.test(said)) return iso(Number(said));
  const local = /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(said);
  if (local) return iso(Date.UTC(Number(local[1]), Number(local[2]) - 1, Number(local[3]), Number(local[4] ?? 0) - zone, Number(local[5] ?? 0), Number(local[6] ?? 0)));
  return /\d/.test(said) ? iso(Date.parse(said)) : undefined;
}

/** How exactly a time is known that was made of "3 years ago": a date shows no more of it than that. */
export type Exact = 'day' | 'month' | 'year';
const SPANS: Array<[RegExp, number, Exact?]> = [[/^(?:s|sec|second|秒)/i, 1e3], [/^(?:min|minute|分)/i, 6e4], [/^(?:h|hr|hour|小时|小時|时)/i, 36e5], [/^(?:d|day|天|日)/i, 864e5, 'day'], [/^(?:w|week|周|週|星期)/i, 6048e5, 'day'], [/^(?:mo|month|个月|個月|月)/i, 2592e6, 'month'], [/^(?:y|yr|year|年)/i, 31536e6, 'year']];
function spanOf(value: unknown): { back: number; to?: Exact } | undefined {
  const said = String(value ?? '').trim();
  if (/^(?:刚刚|剛剛|just now|now)$/i.test(said)) return { back: 0 };
  if (/昨天|昨日|yesterday/i.test(said)) return { back: 864e5, to: 'day' };
  if (/前天/.test(said)) return { back: 2 * 864e5, to: 'day' };
  const [, amount, unit] = /(\d+)\s*(个月|個月|小时|小時|星期|[a-z]+|[秒分时天日周週月年])/iu.exec(said) ?? [], span = unit ? SPANS.find(([name]) => name.test(unit)) : undefined;
  return span && { back: Number(amount) * span[1], ...(span[2] ? { to: span[2] } : {}) };
}
/** "3 hours ago", "2 天前", "昨天", "Streamed 1 month ago": as near as the site says it. */
export function agoOf(value: unknown, now = Date.now()): string | undefined {
  const span = spanOf(value);
  return span ? iso(now - span.back) : timeOf(String(value ?? '').trim(), 8);
}

/** Ids that begin with the time they were given out. */
const X_EPOCH = 1288834974657n;
const idTime = (value: unknown, at: (id: bigint) => number) => /^\d{12,20}$/.test(String(value)) ? iso(at(BigInt(String(value)))) : undefined;

/** What shops say of a product to other programs: schema.org ItemAvailability, and the words of product feeds. What can be ordered is there. */
const IN_STOCK = /^(?:instock|instoreonly|onlineonly|limitedavailability|madetoorder|preorder|presale|backorder|reserved|availablefororder)$/, NO_STOCK = /^(?:outofstock|soldout|discontinued|oos)$/;
function stockOf(value: unknown): boolean | undefined {
  const said = String(value ?? '').split(/[/#]/).at(-1)!.toLowerCase().replace(/[^a-z]/g, '');
  return IN_STOCK.test(said) ? true : NO_STOCK.test(said) ? false : undefined;
}

const SIGN: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
/** A title in which the site marks what was searched for. */
const bare = (html: string): string | undefined => html.replace(/<[^>]*>/g, '').replace(/&(?:#(\d+)|(\w+));/g, (all, code: string | undefined, name: string) => code ? String.fromCodePoint(Number(code)) : SIGN[name] ?? all).replace(/\s+/g, ' ').trim() || undefined;

export function inUnit(value: unknown, unit: string | undefined, now = Date.now()): unknown {
  if (value === undefined || value === null) return undefined;
  switch (unit?.split(' ')[0]) {
    case 'count': return countOf(value);
    case 'number': { const number = typeof value === 'number' ? value : Number.parseFloat(/-?\d+(?:[.,]\d+)?/.exec(String(value))?.[0].replace(',', '.') ?? ''); return Number.isFinite(number) ? number : undefined; }
    case 'share': { const number = Number.parseFloat(String(value).replace(',', '.')); return Number.isFinite(number) ? /%/.test(String(value)) ? number / 100 : number : undefined; }
    case 'price': return priceOf(value);
    case 'currency': return currencyOf(value);
    case 'unix': return iso(Number(value) * (unit === 'unix s' ? 1000 : 1));
    case 'time': return timeOf(value, Number(unit?.split(' ')[1] ?? 0));
    case 'ago': return agoOf(value, now);
    case 'x': return idTime(value, id => Number((id >> 22n) + X_EPOCH));
    case 'tiktok': return idTime(value, id => Number(id >> 32n) * 1000);
    case 'html': return bare(String(value));
    // As it is, with its lines.
    case 'text': return String(value).trim() || undefined;
    case 'stock': return stockOf(value);
    // It is enough that something is there: a button that is only shown when a thing can be bought.
    case 'true': return true;
    case 'false': return false;
    default: return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() || undefined : value;
  }
}

// -------------------------------------------------------------------------------------------------------- ways
/** `pubdate (unix s)`: the place and the unit. Brackets without a space before them belong to the place, as in `a:not(.x)`. */
export function placeAndUnit(way: string): { place: string; unit?: string } {
  const [, place, unit] = /^(.*\S)\s+\(([^()]+)\)\s*$/s.exec(way) ?? [];
  return place ? { place, ...(KNOWN_UNIT.test(unit) ? { unit } : {}) } : { place: way.trim() };
}

export const waysOfField = (rule: FieldRule | undefined): ValueWay[] => rule === null || rule === undefined ? [] : Array.isArray(rule) ? rule : [rule];

interface Cut { match?: string; unit?: string; sum?: boolean; join?: string }
const cutBy = (match: string | undefined) => (value: unknown): unknown => { if (!match) return value; const hit = new RegExp(match, 'u').exec(typeof value === 'object' ? JSON.stringify(value) : String(value)); return hit ? hit[1] ?? hit[0] : undefined; };
/** What was found, cut and brought to its unit; undefined where this way gives nothing. */
export function settle(found: unknown[], { match, unit, sum, join }: Cut, now?: number): unknown {
  const cut = cutBy(match);
  const values = (join !== undefined ? [found.map(value => String(value ?? '')).join(join)] : found).map(value => inUnit(cut(value), unit, now)).filter(value => value !== undefined && value !== '');
  return sum ? values.length ? values.reduce<number>((total, value) => total + (Number(value) || 0), 0) : undefined : values[0];
}

/** Letters, digits and what separates the parts of an address stay; the rest is written as an address does. */
export const inAddress = (value: unknown) => String(value).replace(/[^\w.~@:/-]+/g, part => encodeURIComponent(part));
/** The text of a template, or undefined while something in it is missing. */
export function fromTemplate(template: string, valueOf: (name: string) => unknown): string | undefined {
  let whole = true;
  const filled = template.replace(/\{([^{}]+)\}/g, (_all, name: string) => { const value = valueOf(name); if (value === undefined || value === null || value === '') whole = false; return inAddress(value ?? ''); });
  return whole ? filled : undefined;
}

/** Puts a value in its place, and beside a time that was made of "3 years ago" how exact it is: `published`, `publishedTo: 'year'`. */
function put(done: Record<string, unknown>, name: string, found: unknown[], how: Cut, now?: number): boolean {
  const value = settle(found, how, now);
  if (value === undefined) return false;
  done[name] = value;
  const to = how.unit === 'ago' ? found.map(cutBy(how.match)).map(spanOf).find(Boolean)?.to : undefined;
  if (to) done[`${name}To`] = to;
  return true;
}

/** One way into the site's own data. */
function fromData(row: unknown, way: ValueWay, done: Record<string, unknown>, name: string, now?: number): boolean {
  if (typeof way === 'string') { const { place, unit } = placeAndUnit(way); return put(done, name, atPath(row, place), { unit }, now); }
  if (way.template) { const text = fromTemplate(way.template, part => atPath(row, part)[0] ?? done[part]); if (text !== undefined) done[name] = text; return text !== undefined; }
  const path = way.path ?? way.source, from = way.find ? having(row, way.find, 1) : [row];
  return put(done, name, from.flatMap(item => path ? atPath(item, path) : [item]), way, now);
}

/** Reads the fields of one object of a site's data. A field that no way finds is null. */
export function readObject(row: unknown, fields: Record<string, FieldRule>, now?: number): Record<string, unknown> {
  const done: Record<string, unknown> = {};
  for (const [name, rule] of Object.entries(fields)) {
    done[name] = null;
    for (const way of waysOfField(rule)) if (fromData(row, way, done, name, now)) break;
  }
  return done;
}

/** What to ask the page for, one question for each way: `title`, `title~1`, … What one item lacks, or all of them, is no reason to read none. */
export function questionsOf(fields: Record<string, FieldRule>): Record<string, z.infer<typeof selection> & { optional: true }> {
  return Object.fromEntries(Object.entries(fields).flatMap(([name, rule]) => waysOfField(rule).flatMap((way, i) => {
    const select = typeof way === 'string' ? placeAndUnit(way).place : way.select;
    if (select === undefined) return [];
    const asked = typeof select === 'string' ? splitSelect(select) : select, all = typeof way !== 'string' && (way.sum || way.join !== undefined);
    return [[i ? `${name}~${i}` : name, { ...asked, ...(all ? { all } : {}), optional: true as const }]];
  })));
}
const splitSelect = (select: string) => { const [, selector, attr] = /^(.*?)(?:@([A-Za-z_:][\w:.-]*))?$/s.exec(select) ?? []; return { ...(selector?.trim() && selector.trim() !== '.' ? { selector: selector.trim() } : {}), ...(attr ? { attr } : {}) }; };

/** Reads the fields from the answers of the page to those questions. */
export function readAnswers(answers: Record<string, unknown>, fields: Record<string, FieldRule>, page: { title?: string; url?: string } = {}, now?: number): Record<string, unknown> {
  const done: Record<string, unknown> = {};
  for (const [name, rule] of Object.entries(fields)) {
    done[name] = null;
    for (const [i, way] of waysOfField(rule).entries()) {
      const answer = answers[i ? `${name}~${i}` : name], found = answer === undefined || answer === null ? [] : Array.isArray(answer) ? answer : [answer];
      if (typeof way !== 'string' && way.template) { const text = fromTemplate(way.template, key => done[key]); if (text !== undefined) { done[name] = text; break; } continue; }
      if (put(done, name, typeof way !== 'string' && way.page ? [page[way.page]] : found, typeof way === 'string' ? placeAndUnit(way) : way, now)) break;
    }
  }
  return done;
}
