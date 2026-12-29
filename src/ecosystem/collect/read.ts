import { addressOf, mayOpen, waysTo, type Target } from '../../core/plaza/addresses.js';
import { offerAt, showsPrice } from '../../core/plaza/offer.js';
import { type AnswerMatch, type ListExpect, type RowsPlace, type SitePack, type SitePackRef, type SiteRoute } from '../../core/plaza/sitePack.js';
import { atPath, having, questionsOf, readAnswers, readObject, type FieldRule } from '../../core/plaza/values.js';
import { itemKey, type Row } from './store.js';

/**
 * Reading one target with one visitor (#330). A browser opens the page and hands over what is there; what it means is
 * said by the site's pack and worked out here, without a browser. A page that shows nothing is asked why: refused, gone,
 * behind a sign-in, or made differently from what the pack knows. These lead to different next steps (collector.ts).
 */

/** What a look at a page asks for. */
export interface Look {
  url: string;
  warm?: string;
  scroll?: number;
  places: Array<{ place: RowsPlace; fields: Record<string, FieldRule> }>;
  /** Selectors that mean that the site refused, or that there is no such thing. */
  refusals: string[];
  /** Pages that stand before the one that is wanted, and what to press there; `mine`: whether it is a page of the pack's own sites. */
  doors?: SitePack['doors'];
  mine?: (url: string) => boolean;
  timeoutMs: number;
  /** The run: a look ends with it. */
  signal?: AbortSignal;
  waitForAnswer?: boolean;
  pages?: number;
  cursor?: SiteRoute['cursor'];
  /** How long the server may say nothing before that counts as unreachable. Unset: as long as anybody's page may take. */
  answerMs?: number;
  /** Whether what was handed over is enough, so that the page is not waited for longer. */
  enough: (seen: Seen) => boolean;
  /** Whether it is enough and yet odd, so that the page gets the time to show the rest of itself. */
  odd?: (seen: Seen) => boolean;
}
/** What one place of the page held: parsed data of the site, or the answers of its elements to the questions of the fields. `denied`: the page asked its site for the data, and was sent a page of words or nothing at all. `shown`: what a person sees of the page, for data that has to agree with it. */
export interface Held { data?: unknown[]; answers?: Row[]; denied?: boolean; shown?: string }
export interface Seen { held: Held[]; url: string; title?: string; status?: number; matched?: string[] }
/** `why` in words, `raw`: what the site sent, as it sent it. */
export interface Looked extends Seen {
  /** The page did not come: the way there, not the site. */
  unreachable?: string;
  /** A check stands before the page and nobody has cleared it. */
  challenge?: string;
  /** What the page is, where it is not what was looked for. */
  instead?: 'sign-in' | 'gone';
  why?: string;
  raw?: Row;
  waitedFor?: string;
  cursorStop?: string;
}
/** Any site can be followed by its feed, and only by that. */
export const NO_FEED = 'the page has no feed';
/** The page says whose it is, and not what they made: they made nothing, or this visitor is not shown it. Nobody can tell. */
export const NO_WORKS = 'the page names the account and shows none of its works';
export const NO_WAY = 'the pack has no way to it';
export const UNCLEAR_OFFER = 'the product link does not identify a single offer';
export interface CollectPage {
  look(look: Look): Promise<Looked>;
  screenshot(): Promise<Buffer | undefined>;
}

export type FindingKind = 'read' | 'empty' | 'refused' | 'sign-in' | 'gone' | 'unreachable' | 'unread';
/** `partly`: one of its lists was not read, and why. What the others showed stands. */
export interface Finding { waitedFor?: string; kind: FindingKind; rows: Row[]; about?: Row; route?: string; why?: string; url?: string; raw?: Row; status?: number; partly?: string }

/** Rows of one read when nobody says how many. Sites show fewer; this only keeps a page without an end from filling the disk. */
const USUAL_ROWS = 2000;

/** The objects a place of a site's data holds. */
export function objectsAt(data: unknown[], { path, find }: RowsPlace): unknown[] {
  const from = path ? data.flatMap(item => atPath(item, path)) : data;
  if (!find) return from.flatMap(item => Array.isArray(item) ? item : [item]).filter(item => item && typeof item === 'object');
  for (const names of Array.isArray(find) ? find : [find]) {
    const found = from.flatMap(item => having(item, names));
    if (found.length) return found;
  }
  return [];
}

function rowsOf(held: Held | undefined, place: RowsPlace, fields: Record<string, FieldRule>, page: Seen, keep: (raw: unknown) => boolean = () => true, indexed = false): Row[] {
  const mapped = (row: Row, sourceRow: number) => indexed ? { ...row, sourceRow } : row;
  if (held?.answers) return held.answers.map((answers, index) => mapped(readAnswers(answers, fields, page), index));
  return objectsAt(held?.data ?? [], place).flatMap((raw, index) => keep(raw) ? [mapped(readObject(raw, fields), index)] : []);
}

const unique = (rows: Row[]): Row[] => [...new Map(rows.filter(row => itemKey(row)).map(row => [itemKey(row), row])).values()];
/** A link that does something instead of leading somewhere is none. */
const linked = (row: Row): Row => typeof row.url === 'string' && !/^https?:\/\//i.test(row.url) ? { ...row, url: null } : row;
const pathOf = (url: unknown) => typeof url === 'string' && URL.canParse(url) ? new URL(url).pathname.replace(/\/$/, '') : undefined;
const siteAt = ({ hostname }: URL) => hostname.replace(/^(?:www|m)\./, '');
/** A shop leads from a product it no longer has to the list it was on: the last part of the address, which names the product, is then nowhere in the new one. */
export function ledAway(asked: string, reached: string): boolean {
  if (!URL.canParse(reached)) return false;
  const [from, to] = [new URL(asked), new URL(reached)], name = from.pathname.split('/').filter(Boolean).at(-1);
  return Boolean(name) && siteAt(to) === siteAt(from) && !`${to.pathname}${to.search}`.includes(name!);
}
/** Of several things on the page of one, the one that says that it lives here, else the first that shows what it should. */
function theOne(rows: Row[], expect: ListExpect | undefined, here: string): Row[] {
  const right = rows.filter(row => !failedExpectation([row], expect)), found = right.find(row => pathOf(row.url) === pathOf(here)) ?? right[0] ?? rows[0];
  return found ? [found] : [];
}
const told = (row: Row | undefined): Row | undefined => row && Object.values(row).some(value => value !== null) ? row : undefined;

/** What rows must show; the first thing they do not, in words. */
export function failedExpectation(rows: Row[], expect: ListExpect | undefined): string | undefined {
  if (!expect) return undefined;
  if (expect.permalinks && rows.some(row => !String(row.title ?? '').trim() || !/^https?:\/\//i.test(String(row.url ?? '')))) return 'missing title or permalink';
  if (expect.minRows !== undefined && rows.length < expect.minRows) return `${rows.length} rows, at least ${expect.minRows} expected`;
  for (const field of expect.times ?? []) {
    const bad = rows.find(row => typeof row[field] !== 'string' || Number.isNaN(Date.parse(String(row[field]))));
    if (bad) return `${field} does not read as a time (${JSON.stringify(bad[field])})`;
  }
  const counters = expect.counters ?? [];
  // What is sold out has no price in many a shop.
  if (counters.length && rows.length && rows.every(row => row.available !== false && counters.every(field => row[field] === null || row[field] === undefined))) return `none of ${counters.join(', ')} is shown`;
  return undefined;
}

function says(seen: Looked, match: AnswerMatch): boolean {
  const code = seen.held.flatMap(held => held.data ?? []).map(data => (data as Row | null)?.code).find(value => typeof value === 'number');
  return Boolean(typeof code === 'number' && match.codes?.includes(code) || seen.status !== undefined && match.status?.includes(seen.status)
    || match.titleContains && seen.title?.includes(match.titleContains) || match.selector && seen.matched?.includes(match.selector));
}

function refusalOf({ sitePack }: SitePackRef, seen: Looked): { scope: 'surface' | 'site'; why: string } | undefined {
  if (seen.challenge) return { scope: 'site', why: 'challenge' };
  for (const { match, scope, when } of sitePack.refusals ?? []) if (match && says(seen, match)) return { scope, why: when };
  if (seen.status === 403 || seen.status === 429) return { scope: 'site', why: `HTTP ${seen.status}` };
  return seen.held.some(({ denied }) => denied) ? { scope: 'surface', why: 'the site sent no data where its page asked for them' } : undefined;
}

async function readRoute(page: CollectPage, pack: SitePackRef, target: Target, route: SiteRoute, timeoutMs: number): Promise<Finding & { scope?: 'surface' | 'site' }> {
  const purpose = pack.sitePack.purposes![target.purpose], fields = route.fields ?? purpose.fields ?? {}, place = route.rows ?? {}, about = route.about, url = addressOf(route.open, target.inputs);
  const keep = Object.entries(route.keepWhen ?? {}).map(([path, value]) => [path, value.replace(/\{(\w+)\}/g, (_all, name: string) => target.inputs[name] ?? '')] as const);
  const mine = (raw: unknown) => keep.every(([path, value]) => String(atPath(raw, path)[0] ?? '') === value), warm = route.warm && addressOf(route.warm, target.inputs);
  const elsewhere = [url, ...(warm ? [warm] : [])].find(address => !mayOpen(pack, address, target.inputs.url));
  if (elsewhere) return { kind: 'unread', rows: [], why: `the pack does not name ${URL.canParse(elsewhere) ? new URL(elsewhere).hostname : 'the address'} among its sites`, route: route.id };
  // The one thing at an address goes by that address: what a shop calls it may be there today and not tomorrow.
  const named = (row: Row): Row => target.inputs.url ? { ...row, id: target.inputs.url, ...(row.id && row.id !== target.inputs.url ? { sku: row.id } : {}) } : row;
  const places = [{ place, fields }, ...(route.or ?? []).map(other => ({ place: other.rows, fields: other.fields ?? fields }))];
  const read = (seen: Seen) => {
    // What stands there is another thing than the one that was asked for.
    if (purpose.one && ledAway(url, seen.url)) return { rows: [], about: undefined };
    // An error has a text as well, and it is not the page's.
    if (place.text && (seen.status ?? 200) >= 400) return { rows: [], about: undefined };
    const found: Row[][] = [];
    for (const [i, item] of places.entries()) {
      const held = seen.held[i];
      if (item.place.schemaOffer) {
        const offer = offerAt(objectsAt(held?.data ?? [], item.place).filter(mine), seen.url);
        // Generic page metadata cannot resolve conflicting structured offers.
        if (offer === null) return { rows: [], about: undefined, unclear: true };
        if (offer) {
          const row = named(linked(readObject(offer, item.fields))), unseen = typeof row.price === 'number' && Boolean(held?.shown) && !showsPrice(held!.shown!, row.price);
          found.push([unseen ? { ...row, unseen } : row]);
        }
      } else {
        const rows = unique(rowsOf(held, item.place, item.fields, seen, mine, target.purpose === 'hot.list')).map(linked);
        found.push(purpose.one ? theOne(rows, purpose.expect, seen.url).map(named) : rows);
      }
    }
    // A place whose rows say nothing of what counts gives way to one that does.
    const list = found.find(rows => rows.length && !failedExpectation(rows, purpose.expect)) ?? found.find(rows => rows.length) ?? [];
    return { rows: route.cursor || target.purpose === 'hot.list' ? list : list.slice(0, USUAL_ROWS),
      about: about && told(rowsOf(seen.held[about.rows ? places.length : 0], about.rows ?? place, about.fields, seen)[0]) };
  };
  const board = target.purpose === 'hot.list' && pack.sitePack.boards?.[target.inputs.board];
  const proof = board && 'proof' in board ? [{ place: { each: board.proof.selected }, fields: { selection: '.' } }] : [];
  const seen = await page.look({
    url, ...(warm ? { warm } : {}), mine: address => mayOpen(pack, address, target.inputs.url), ...(route.scroll ? { scroll: route.scroll } : {}), timeoutMs: Math.min(route.pageMs ?? timeoutMs, timeoutMs),
    cursor: route.cursor, waitForAnswer: !!route.pageMs && !!place.response, ...(pack.sitePack.doors ? { doors: pack.sitePack.doors } : {}), refusals: [...(pack.sitePack.refusals ?? []).map(item => item.match), ...pack.sitePack.gone ?? []].flatMap(match => match?.selector ?? []),
    places: [...places, ...(about?.rows ? [{ place: about.rows, fields: about.fields }] : []), ...(route.related ? [{ place: route.related.rows, fields: route.related.fields }] : []), ...proof],
    enough: now => {
      const { rows, about: info } = read(now);
      return rows.length > 0 && !failedExpectation(rows, purpose.expect) && (!about?.waitFor || info?.[about.waitFor] != null);
    },
    odd: now => !!route.related && !now.held.at(-1)?.data?.length || read(now).rows.some(({ unseen }) => unseen)
  });
  const { rows, about: info, unclear } = read(seen), facts = supplements(route, target, seen, { ...info, ...scopeEvidence(pack, target, seen) });
  const base = { rows, ...(seen.waitedFor ? { waitedFor: seen.waitedFor } : {}), ...(facts ? { about: facts } : {}), route: route.id, url: seen.url, raw: seen.raw, status: seen.status };
  if (seen.unreachable) return { ...base, kind: 'unreachable', why: seen.unreachable };
  // A site may refuse with the page it has for what is not there. Its pack knows them apart, and says first what is gone.
  if (!rows.length && !seen.challenge && pack.sitePack.gone?.some(match => says(seen, match))) return { ...base, kind: 'gone' };
  const refused = rows.length && target.purpose !== 'hot.list' ? undefined : refusalOf(pack, seen);
  if (refused) return { ...base, rows: [], kind: 'refused', ...refused };
  if (target.purpose === 'hot.list' && (seen.instead || (seen.status ?? 200) >= 400)) return { ...base, rows: [], kind: seen.instead ?? 'unreachable', why: seen.why ?? `HTTP ${seen.status}` };
  if (!rows.length && (seen.status ?? 200) >= 500) return { ...base, kind: 'unreachable', why: `HTTP ${seen.status}` };
  const failed = failedExpectation(rows, purpose.expect);
  if (purpose.expect?.dated && (!facts?.date || Number.isNaN(Date.parse(String(facts.date))))) return { ...base, rows: [], kind: 'unread', why: 'missing chart date' };
  if (purpose.expect?.dated) for (const row of rows) row.boardDate = facts!.date;
  if (rows.length && !failed) return { ...base, kind: 'read', ...partial(route, seen, facts) };
  if (seen.instead) return { ...base, rows: [], kind: seen.instead, why: seen.why };
  if (unclear) return { ...base, kind: 'unread', why: UNCLEAR_OFFER };
  if (failed && rows.length) return { ...base, rows: [], kind: 'unread', why: failed };
  const others = seen.held[0]?.data ? objectsAt(seen.held[0].data, place).length : 0;
  if (keep.length && others) return { ...base, kind: 'unread', why: `${others} found, none of them of ${target.label}: the name may have changed` };
  // Nothing is an answer where the list is there and has nothing in it, as of a word that nobody wrote about, or where the page says that there are none.
  const bare = !purpose.expect?.minRows && Boolean(place.path) && (seen.held[0]?.data ?? []).some(item => atPath(item, place.path!).some(list => Array.isArray(list) && !list.length));
  if (facts?.works ? false : bare || facts?.works === 0) return { ...base, kind: 'empty' };
  return { ...base, kind: 'unread', why: place.feed ? NO_FEED : facts ? NO_WORKS : seen.why ?? 'nothing of what the pack looks for is on the page' };
}

function scopeEvidence(pack: SitePackRef, target: Target, seen: Seen): Row | undefined {
  const board = pack.sitePack.boards?.[target.inputs.board];
  if (!board || !('proof' in board)) return undefined;
  const scopes = (seen.held[0]?.data ?? []).flatMap(item => atPath(item, board.proof.path)).map(String);
  const selected = seen.held.at(-1)?.answers ?? [];
  return { selected: selected.length === 1 ? String(selected[0].selection ?? '').trim() : '', returned: [...new Set(scopes)] };
}

function supplements(route: SiteRoute, target: Target, seen: Looked, info?: Row): Row | undefined {
  const related = route.related, facts = { ...info };
  if (seen.cursorStop) facts.cursorStop = seen.cursorStop;
  if (related) {
    const keep = Object.entries(related.keepWhen ?? {});
    const mine = (raw: unknown) => keep.every(([path, value]) => String(atPath(raw, path)[0] ?? '') === value.replace(/\{(\w+)\}/g, (_, key: string) => target.inputs[key] ?? ''));
    const rows = unique(rowsOf(seen.held.at(-1), related.rows, related.fields, seen, mine));
    if (rows.length) facts.related = rows.map(linked);
  }
  return told(facts);
}

function partial(route: SiteRoute, seen: Looked, facts?: Row) {
  if (route.about?.waitFor && facts?.[route.about.waitFor] == null) return { partly: `missing: ${route.about.waitFor}` };
  return seen.cursorStop && !['limit', 'end'].includes(seen.cursorStop) ? { partly: `cursor: ${seen.cursorStop}` } : {};
}

/** What two lists of one account have. The second one is asked because it says things better, so what both show goes by it; the newest come first where each says when. */
function together(rows: readonly Row[], more: readonly Row[]): Row[] {
  const all = new Map(rows.map(row => [itemKey(row), row]));
  for (const row of more) {
    // A time that is exact takes the place of one that was made of "3 days ago", with what says so.
    const { publishedTo, ...known } = all.get(itemKey(row)) ?? row, better = Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null));
    all.set(itemKey(row), { ...known, ...(publishedTo && !better.published ? { publishedTo } : {}), ...better });
  }
  const both = [...all.values()], at = ({ published }: Row) => typeof published === 'string' ? Date.parse(published) : NaN;
  return both.some(row => Number.isNaN(at(row))) ? both : both.sort((a, b) => at(b) - at(a));
}

/** The other lists of a route (`also`). An account may have nothing in the first one and all of it there. */
async function withOthers(page: CollectPage, pack: SitePackRef, target: Target, route: SiteRoute, found: Finding, timeoutMs: number): Promise<Finding> {
  if (!route.also || ['refused', 'unreachable', 'gone', 'sign-in'].includes(found.kind)) return found;
  const said = Object.fromEntries(Object.entries(found.about ?? {}).flatMap(([name, value]) => typeof value === 'string' || typeof value === 'number' ? [[name, String(value)]] : []));
  const wide = { ...target, inputs: { ...said, ...target.inputs } }, ways = waysTo(pack, wide);
  let whole = found;
  for (const id of route.also) {
    const way = ways.find(item => item.id === id), more = way && await readRoute(page, pack, wide, way, timeoutMs), raw = [whole.raw, more?.raw].filter(Boolean);
    if (more?.kind === 'read') whole = { ...whole, kind: 'read', why: undefined, rows: together(whole.rows, more.rows), ...(raw.length ? { raw: { ...whole.raw, also: [...(whole.raw?.also as unknown[] | undefined ?? []), more.raw] } } : {}) };
    else if (more?.kind !== 'empty') whole = { ...whole, partly: more ? more.why ?? more.kind : `the page does not say what the address of "${id}" needs` };
  }
  return whole;
}

/** Reads a target by the routes of its pack, in their order. A route the site refuses gives way to the next, unless it refused the visitor. */
export async function readTarget(page: CollectPage, pack: SitePackRef, target: Target, timeoutMs: number): Promise<Finding> {
  let last: Finding | undefined;
  for (const route of waysTo(pack, target)) {
    const one: Finding & { scope?: 'surface' | 'site' } = await readRoute(page, pack, target, route, timeoutMs), found: typeof one = { ...await withOthers(page, pack, target, route, one, timeoutMs), ...(one.scope ? { scope: one.scope } : {}) };
    if (['read', 'empty', 'gone', 'unreachable'].includes(found.kind) || found.scope === 'site') return found;
    last = !last || last.kind === 'unread' ? found : last;
  }
  return last ?? { kind: 'unread', rows: [], why: NO_WAY };
}

/** What to ask the elements of a page, for a place that is read by looking. */
export const questionsFor = (fields: Record<string, FieldRule>) => questionsOf(fields);
