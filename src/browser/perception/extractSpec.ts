import { usage } from '../../errors.js';
import { contentHash } from '../runtimeHelpers.js';

/**
 * What `read {each, fields}` asks for (#186): `each` finds the items that repeat, `fields` says what to take from each.
 * Without `each` the page is the one item.
 */
export interface ItemSpec { selector?: string; role?: string; name?: string; text?: string }
/** `attr`: an attribute instead of the text. `column`: the cell under that table header. `all`: every match, not the first. */
export interface FieldSpec extends ItemSpec { attr?: string; column?: string; all?: boolean; optional?: boolean }
export interface ExtractRequest {
  each?: string | ItemSpec;
  fields: Record<string, string | FieldSpec>;
  /** The field that tells items apart when the list is scrolled. */
  key?: string;
  maxItems?: number;
  scrolls?: number;
  /** Everything the scrolling part of the page holds, also what is only there while it is in view: true, its ref or its selector. */
  whole?: true | string;
  /** With `whole`: how long to go on. */
  timeoutMs?: number;
  /** The `layout` of an earlier reply: the page has to be made as it was then. */
  layout?: string;
}
export interface ExtractSpec { each?: ItemSpec; fields: Record<string, FieldSpec>; key?: string; maxItems: number; scrolls: number; whole?: true | string; timeoutMs?: number; layout?: string }

export type ExtractValue = string | boolean | null | Array<string | boolean>;
/**
 * `from`: the ref of the element a value came from. `missing`: why a value is null. An item without refs is not on the
 * page now: the list has given its element to another one.
 */
export interface ExtractItem { ref?: string; frame?: number; values: Record<string, ExtractValue>; from: Record<string, string | string[]>; missing?: Record<string, string> }
/** An item as a look finds it, on its element. */
export type SeenItem = ExtractItem & { ref: string };
/** The kind of value, and the tag and column it stood in; `*` where the items differ. */
export type FieldMark = [shape: string, place: string];

const EXAMPLE = { each: 'li.result', fields: { title: 'h3', link: 'a@href', price: { selector: '.price', optional: true } } };
const ITEM_KEYS = ['selector', 'role', 'name', 'text'] as const, FIELD_KEYS = [...ITEM_KEYS, 'attr', 'column', 'all', 'optional'] as const;

function checked<T extends object>(what: string, value: T, keys: readonly string[]): T {
  for (const [key, item] of Object.entries(value)) {
    if (!keys.includes(key)) throw usage(`${what} has no ${JSON.stringify(key)}; it takes ${keys.join(', ')}.`, EXAMPLE);
    const flag = key === 'all' || key === 'optional';
    if (item !== undefined && (flag ? typeof item !== 'boolean' : typeof item !== 'string' || !item.trim())) throw usage(`${key} of ${what} must be ${flag ? 'true or false' : 'a text'}.`, EXAMPLE);
  }
  return value;
}

/** "h3": the text of the first h3. "a@href": an attribute. "@data-id": one of the item itself. ".": all text of the item. */
function parseField(name: string, given: string | FieldSpec): FieldSpec {
  if (given && typeof given === 'object') return checked(`field ${JSON.stringify(name)}`, given, FIELD_KEYS);
  const text = typeof given === 'string' ? given.trim() : '';
  if (!text) throw usage(`Field ${JSON.stringify(name)} needs a selector such as "h3" or "a@href", or "." for the item itself.`, EXAMPLE);
  if (text === '.') return {};
  const [, selector, attr] = /^(.*?)@([A-Za-z_:][\w:.-]*)$/s.exec(text) ?? [, text, undefined];
  return { ...(selector!.trim() ? { selector: selector!.trim() } : {}), ...(attr ? { attr } : {}) };
}

export function parseExtract({ each, fields, key, whole, timeoutMs, maxItems = whole ? Infinity : 500, scrolls = 0, layout }: ExtractRequest): ExtractSpec {
  const names = Object.keys(fields ?? {});
  if (!names.length) throw usage('fields names the values to take from each item, at least one.', EXAMPLE);
  if (key !== undefined && !names.includes(key)) throw usage(`key must be one of the fields: ${names.join(', ')}.`, { ...EXAMPLE, key: 'link' });
  if (!((Number.isInteger(maxItems) || maxItems === Infinity) && maxItems >= 1)) throw usage('maxItems must be a whole number from 1 on.', { ...EXAMPLE, maxItems: 500 });
  if (!(Number.isInteger(scrolls) && scrolls >= 0)) throw usage('scrolls must be a whole number from 0 on.', { ...EXAMPLE, scrolls: 20 });
  if (scrolls && each === undefined) throw usage('scrolls needs each: what is to be repeated further down.', EXAMPLE);
  if (whole && each === undefined) throw usage('whole needs each: what is to be collected on the way.', { ...EXAMPLE, whole: true });
  const item = each === undefined ? undefined : typeof each === 'string' ? { selector: each } : each;
  if (item) checked('each', item, ITEM_KEYS);
  if (item && !Object.values(item).some(Boolean)) throw usage('each needs a selector, role, name or text.', EXAMPLE);
  const spec: ExtractSpec = { ...(item ? { each: item } : {}), fields: Object.fromEntries(names.map(name => [name, parseField(name, fields[name])])), ...(key ? { key } : {}), maxItems, scrolls, ...(whole ? { whole, timeoutMs } : {}), ...(layout ? { layout } : {}) };
  if (layout && (layout.split('.')[0] !== asked(spec) || layout.split('.').length !== names.length + 1)) throw usage('That layout belongs to other fields or another each. Leave layout out once to get the one of this extraction.');
  return spec;
}

const asked = ({ each, fields }: ExtractSpec) => contentHash(JSON.stringify([each, fields])).slice(0, 6);

/**
 * The layout as a short text to pass back: what was asked, then for each field the kind of its values and a hash of where
 * they stood. Wrappers and class names may change without a word; another tag, column or kind of value may not.
 */
export function layoutOf(spec: ExtractSpec, marks: Record<string, FieldMark>): string {
  return [asked(spec), ...Object.keys(spec.fields).map(name => { const mark = marks[name]; return mark ? mark[0] + (mark[1] === '*' ? '*' : contentHash(mark[1]).slice(0, 4)) : '-'; })].join('.');
}

/** The fields that are no longer where or what they were. */
export function layoutChanges(spec: ExtractSpec, before: string, now: string): string[] {
  const [, ...was] = before.split('.'), [, ...is] = now.split('.');
  const same = (a: string, b: string) => a === '*' || b === '*' || a === b;
  return Object.keys(spec.fields).filter((_, i) => was[i] !== '-' && is[i] !== '-' && !(same(was[i][0], is[i][0]) && same(was[i].slice(1), is[i].slice(1))));
}

/**
 * The items of a list that is read again and again while it scrolls. An element that is still there is the same item,
 * unless its values are others: a virtual list gives its rows to other items. Two elements that were there at once are
 * two items; one that comes later with the same values is one that was met before.
 */
export class ItemList {
  readonly items: SeenItem[] = [];
  duplicates = 0;
  private readonly byRef = new Map<string, SeenItem>();
  private readonly byValue = new Map<string, SeenItem>();

  constructor(private readonly key: string | undefined, private readonly max: number) {}

  /** Returns how many items are new. */
  add(found: readonly SeenItem[]): number {
    const before = this.items.length, first = before === 0, met = new Map<string, string>();
    for (const item of found) {
      const value = this.valueOf(item), known = this.byRef.get(item.ref);
      if (known && this.fill(known, item)) continue;
      const same = this.byValue.get(value);
      if (same && (this.keyed(item) || !first && met.get(value) === undefined)) { if (same.ref !== item.ref) this.duplicates++; this.byRef.set(item.ref, same); this.fill(same, item); continue; }
      met.set(value, item.ref);
      if (this.items.length >= this.max) return this.items.length - before;
      this.items.push(item);
      this.byRef.set(item.ref, item);
      this.byValue.set(value, item);
    }
    return this.items.length - before;
  }

  private keyed({ values }: ExtractItem): boolean { return this.key !== undefined && values[this.key] !== null; }
  private valueOf(item: ExtractItem): string { return JSON.stringify(this.keyed(item) ? item.values[this.key!] : item.values); }

  /** A value that came late joins its item; false when it is another item. */
  private fill(known: ExtractItem, item: ExtractItem): boolean {
    if (this.keyed(known) && this.keyed(item) ? this.valueOf(known) !== this.valueOf(item) : !agree(known, item)) return false;
    fillIn(known, item);
    return true;
  }
}

/** No field has two values. */
export const agree = (known: ExtractItem, item: ExtractItem): boolean => Object.entries(known.values).every(([name, value]) => value === null || item.values[name] === null || JSON.stringify(value) === JSON.stringify(item.values[name]));

/** Takes over what `known` does not have. */
export function fillIn(known: ExtractItem, item: ExtractItem): void {
  for (const [name, value] of Object.entries(item.values)) {
    if (known.values[name] !== null || value === null) continue;
    known.values[name] = value;
    known.from[name] = item.from[name];
    if (known.missing) delete known.missing[name];
  }
  if (known.missing && !Object.keys(known.missing).length) delete known.missing;
}
