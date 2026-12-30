import { z } from 'zod';
import { WaymarkError } from '../../errors.js';
import { fieldSchema, readObject } from './values.js';

// A site pack (#129) is data about one site: how to tell a signed-in visitor, the named things a recipe clicks, page
// notes, where each kind of data can be read and what robots.txt says about each route. It holds no code: the core
// reads it with generic primitives, so a site redesign is repaired by a new pack version, not a Waymark release.

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const date = z.string().regex(DATE, 'a date as YYYY-MM-DD');
const origin = z.string().regex(/^https?:\/\/[a-z0-9.-]+(?::\d+)?$/, 'an origin such as https://www.example.com');

/** One way to find a named target, tried in order. Each is a generic query of the act primitive. */
export const targetWaySchema = z.object({
  role: z.string().min(1).max(40).optional(),
  /** The accessible name: a label, aria-label or the visible text of a control. */
  name: z.string().min(1).max(200).optional(),
  label: z.string().min(1).max(200).optional(),
  text: z.string().min(1).max(200).optional(),
  selector: z.string().min(1).max(300).optional(),
  exact: z.boolean().optional()
}).strict().refine(way => Boolean(way.role || way.name || way.label || way.text || way.selector), 'a way to find a target needs role, name, label, text or selector');
export type TargetWay = z.infer<typeof targetWaySchema>;

const robotsSchema = z.object({
  /** unchecked: nobody read it yet; unreadable: the site served no robots.txt to a plain client. */
  result: z.enum(['allowed', 'disallowed', 'unreadable', 'unchecked']),
  checked: date.optional(),
  note: z.string().max(300).optional()
}).strict();

const regex = (max: number) => z.string().min(1).max(max).refine(source => { try { new RegExp(source, 'iu'); return true; } catch { return false; } }, 'a regular expression');

/**
 * Where on a page the rows are (#330). Data of the site itself: `state`, a path from window; `response`, the page's own
 * answer to a request whose path begins so, the page itself included; `script`, the JSON in these script elements. In it
 * `path` leads to a list, or to one object, which is one row; `find` takes every object that has these names, wherever it
 * is, and of several such texts the first that finds any. `feed`: the page is an RSS or Atom feed, with `title` and
 * `items`, each the texts of its elements by name, and what they say in attributes as `name@attribute`. Or what is seen:
 * `each`, elements of the page.
 */
const rowsSchema = z.object({
  state: z.string().min(1).max(200).optional(), response: z.string().min(1).max(200).optional(), script: z.string().min(1).max(300).optional(), each: z.string().min(1).max(600).optional(),
  /** All of its text, as one row with the field `text`: Markdown, without the menus. */
  text: z.literal(true).optional(),
  feed: z.literal(true).optional(),
  /** Resolve a schema.org product and one whole offer before reading any fields. */
  schemaOffer: z.literal(true).optional(),
  path: z.string().max(300).optional(), find: z.union([z.string().min(1).max(200), z.array(z.string().min(1).max(200)).min(1)]).optional(),
  /** In words, for whoever keeps the pack. */
  how: z.string().max(300).optional()
// Up to 0.38 any word could stand here, and a pack that is installed goes on. They stay in it, as its hash is over all of it.
}).loose();
export type RowsPlace = z.infer<typeof rowsSchema>;

const fields = z.record(z.string(), fieldSchema);

const routeSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/, 'a route id is lower case letters, digits and dashes'),
  surface: z.string().min(1).max(40),
  /** The address, with {input} placeholders filled from the purpose's inputs, URL-encoded. */
  open: z.string().regex(/^(?:https?:\/\/|\{url\}$)/, 'open is an http(s) address template, or {url} for a page that was given').max(400),
  /** Where the rows are on the rendered page (never called by Waymark: what is read is what the page loaded). */
  rows: rowsSchema.optional(),
  /** Reserve this long for the page's own answer, within the run deadline. */
  pageMs: z.number().int().positive().optional(),
  /** The fields as this route shows them, where they are not those of the purpose. */
  fields: fields.optional(),
  /** Other places of the same page, for when the first shows nothing: shops state a price in one way or another. */
  or: z.array(z.object({ rows: rowsSchema, fields: fields.optional() }).strict()).optional(),
  /** What the page says of whom the rows are of: the name, the followers. Without a place of its own it is read where the rows are. */
  about: z.object({ rows: rowsSchema.optional(), fields, waitFor: z.string().optional() }).strict().optional(),
  /** Supplementary rows from the same page, never mixed into the primary list. */
  related: z.object({ rows: rowsSchema, fields, keepWhen: z.record(z.string(), z.string()).optional() }).strict().optional(),
  /** Scroll the public page only while its own answers advance this cursor. */
  cursor: z.object({ next: z.string().min(1), more: z.string().min(1), on: z.literal('related').optional() }).strict().optional(),
  /**
   * Routes of the same purpose that are read together with this one, by their ids: a site may keep what somebody published
   * in several lists. Their address may name what this page said in `about`, such as the number of the account.
   */
  also: z.array(z.string().min(1).max(41)).min(1).optional(),
  /** A page to open first, once for each visitor: some sites answer only who has been there. */
  warm: z.string().regex(/^https?:\/\//).max(400).optional(),
  /** So many screens down, for a page that loads more on the way. */
  scroll: z.number().int().min(1).optional(),
  keepWhen: z.record(z.string(), z.string()).optional(),
  /** Only for inputs that look so: `{"word": "\\p{Script=Han}"}`. */
  when: z.record(z.string(), z.string().min(1).max(200).refine(source => { try { new RegExp(source, 'u'); return true; } catch { return false; } }, 'a regular expression')).optional(),
  target: z.record(z.string(), z.string()).optional(),
  note: z.string().max(400).optional(),
  /**
   * Off routes are kept for reference. `visitors`: only for the strategies (#330), whose visitors keep no sign-ins, and
   * never for a person's account. Unset: on, unless robots.txt disallows the route.
   */
  enabled: z.union([z.boolean(), z.literal('visitors')]).optional(),
  lastVerified: date.optional(),
  verifiedAs: z.string().max(120).optional(),
  robots: robotsSchema.default({ result: 'unchecked' })
}).strict();
export type SiteRoute = z.infer<typeof routeSchema>;

/** How an answer is told: a selector on the page, words in its title, the `code` of the JSON the rows come from, or the HTTP status. */
const answerMatch = z.object({
  selector: z.string().min(1).max(200).optional(), titleContains: z.string().min(1).max(80).optional(),
  codes: z.array(z.number().int()).optional(), status: z.array(z.number().int().min(100).max(599)).optional()
}).strict();
export type AnswerMatch = z.infer<typeof answerMatch>;

/**
 * An answer that means the site refused. `when` says it in words, `match` so that a recipe can tell (#139).
 */
const refusalSchema = z.object({
  when: z.string().min(1).max(200),
  scope: z.enum(['surface', 'site']),
  match: answerMatch.optional()
}).strict();
export type SiteRefusal = z.infer<typeof refusalSchema>;

/** What rows must show; a list that does not is reported, never written as zeros. */
export const listExpectSchema = z.object({
  /** Every row must have its own title and public link. A dated chart must also identify its issue. */
  permalinks: z.boolean().optional(),
  dated: z.boolean().optional(),
  minRows: z.number().int().min(0).optional(),
  /** Fields that must read as a time. */
  times: z.array(z.string().max(60)).optional(),
  /** Fields of which at least one must be there in each row. */
  counters: z.array(z.string().max(60)).optional()
}).strict();
export type ListExpect = z.infer<typeof listExpectSchema>;

const purposeSchema = z.object({
  /** What the site calls it, for a list that has a name of its own. */
  title: z.string().min(1).max(60).optional(),
  inputs: z.record(z.string(), z.enum(['string', 'number'])).optional(),
  routes: z.array(routeSchema).min(1),
  fields: fields.optional(),
  /** The address names one thing. What else the page holds, such as other sizes or what others bought, is left out. */
  one: z.boolean().optional(),
  /** What a page of this purpose shows when it was read right. */
  expect: listExpectSchema.optional()
}).strict();

/**
 * A link that people copy, and what it is of (#330): `match` is what follows `https://`, `inputs` takes its groups as $1,
 * $2. The first that matches counts.
 */
const addressSchema = z.object({
  match: regex(300), purpose: z.string().regex(/^[a-z][a-z0-9.-]{0,40}$/), inputs: z.record(z.string(), z.string().max(200)).default({}), label: z.string().max(100).optional()
}).strict();
const host = z.string().regex(/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/, 'a host name');
const country = z.string().regex(/^[A-Z]{2}$/, 'a country code');

const scope = z.object({
  selected: z.string().min(1), label: z.string().min(1),
  path: z.string().min(1), value: z.string().min(1)
}).strict();
const board = z.union([
  z.object({ title: z.string().min(1), unavailable: z.string().min(1) }).strict(),
  z.object({ title: z.string().min(1), route: z.string().min(1), proof: scope, inputs: z.record(z.string(), z.string()).optional(),
    /** A local board needs a second city and the default national list in the same run. */
    compareCity: z.string().min(1).optional() }).strict()
]);

const itemWay = { selector: z.string().min(1).max(600).optional(), role: z.string().min(1).max(40).optional(), name: z.string().min(1).max(200).optional(), text: z.string().min(1).max(200).optional() };
/** What `read` with `fields` asks for (#186), under a name: an agent asks for it by that name instead of finding the fields again. */
const extractionSchema = z.object({
  each: z.union([z.string().min(1).max(600), z.object(itemWay).strict()]).optional(),
  fields: z.record(z.string().min(1).max(80), z.union([z.string().min(1).max(600), z.object({ ...itemWay, attr: z.string().max(80).optional(), column: z.string().max(200).optional(), all: z.boolean().optional(), optional: z.boolean().optional() }).strict()])),
  key: z.string().max(80).optional(),
  /** The list holds only what is in view, so it is gone through: true, or the selector of what scrolls. */
  whole: z.union([z.literal(true), z.string().min(1).max(600)]).optional(),
  /** How the page was made when this was last right; another make gives LAYOUT_CHANGED instead of wrong values. */
  layout: z.string().max(4000).optional(),
  /** The path of the page it was made on. */
  path: z.string().max(400).optional(),
  version: z.number().int().min(1).default(1),
  lastVerified: date.optional()
}).strict();
export type SiteExtraction = z.infer<typeof extractionSchema>;
export const EXTRACTION_NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,59}$/u;

const visitSchema = z.object({
  at: regex(300), onePage: z.string().min(1).max(400).optional(), signIn: z.array(regex(200)).min(1).optional(), note: z.string().min(1).max(2000).optional()
}).strict();
export type SiteVisit = z.infer<typeof visitSchema>;

export const sitePackSchema = z.object({
  /** What people call the site, by language; `en` where theirs is not among them. */
  names: z.record(z.string(), z.string().min(1).max(40)).optional(),
  /** Sites the pack's routes and targets are for. A recipe that uses the pack may open these. */
  origins: z.array(origin).default([]),
  lastVerified: date,
  verifiedAs: z.string().max(120).optional(),
  /** The sign-in probe, in the shape of auth.recipes (docs/auth-status.md); checked where it is used. */
  signIn: z.record(z.string(), z.unknown()).optional(),
  /** The hosts its links have, and those of its short links, which only lead on. */
  hosts: z.array(host).optional(),
  short: z.array(host).optional(),
  addresses: z.array(addressSchema).optional(),
  /**
   * Countries it is best asked from, and those it does not answer; and the language a visitor has, where the site
   * translates what people wrote or says its numbers in words. Left out: that of the console. `money`: how a shop writes
   * the currency of its own country, by host. To visitors from elsewhere some show their prices in another one, which
   * moves with the exchange rate.
   */
  access: z.object({ prefer: z.array(country).optional(), avoid: z.array(country).optional(), money: z.record(host, z.string().min(1).max(8)).optional(), language: z.string().regex(/^[a-z]{2}(?:-[A-Z]{2})?$/, 'a language such as en-US').optional() }).strict().optional(),
  /**
   * Pages that stand before the first visit, such as one that asks about cookies: where (what follows `https://`), and
   * the selector of what to press to go on. Of several choices it is the one that allows the least.
   */
  doors: z.array(z.object({ at: regex(200), press: z.string().min(1).max(300) }).strict()).optional(),
  /**
   * What whoever comes to the site has to know, where the site has a rule of its own. `at`: which addresses it is about (what
   * follows `https://`). `onePage`: an account may have one page of it open; why, as a sentence. `signIn`: the addresses at
   * which it asks who somebody is. `note`: said once to each task that comes there.
   */
  visit: visitSchema.optional(),
  /** Named things a recipe acts on, each with ordered ways to find it. */
  targets: z.record(z.string().min(1).max(60), z.array(targetWaySchema).min(1)).optional(),
  /** Values that can be read from the site's pages, by name. */
  extractions: z.record(z.string().regex(EXTRACTION_NAME, 'a name of up to 60 letters, digits, spaces, dots and dashes'), extractionSchema).optional(),
  /** What a recipe can rely on about the site's pages. */
  pageNotes: z.array(z.string().min(1).max(400)).optional(),
  boards: z.record(z.string().regex(/^[a-z0-9-]+$/), board).optional(),
  purposes: z.record(z.string().regex(/^[a-z][a-z0-9.-]{0,40}$/), purposeSchema).optional(),
  /** Answers that mean the site refused: the visit ends for that surface, or for the whole site. */
  refusals: z.array(refusalSchema).optional(),
  /** Answers that mean that there is no such thing, or no more. */
  gone: z.array(answerMatch).optional(),
  /** Offline examples the pack's tests read: probe answers, and one row per purpose. */
  fixture: z.object({
    signIn: z.object({ signedIn: z.array(z.record(z.string(), z.unknown())).min(1), signedOut: z.array(z.record(z.string(), z.unknown())).min(1) }).strict().optional(),
    rows: z.record(z.string(), z.record(z.string(), z.unknown())).optional()
  }).strict().optional()
}).strict();
export type SitePack = z.infer<typeof sitePackSchema>;

/** The pack as a package carries it: id and version come from the package manifest. */
export interface SitePackRef { id: string; version: string; sitePack: SitePack }
export const siteName = ({ id, sitePack: { names = {} } }: SitePackRef, language: string): string => names[language] ?? names[language.split('-')[0]] ?? names.en ?? id.replace(/^site\./, '');

export interface RouteChoice { route: SiteRoute; enabled: boolean; why: string }

/** Every route of a purpose in order, each with whether it runs by default and why. `visitor`: for somebody who keeps no sign-ins, as those of the strategies. */
export function routesFor(pack: SitePackRef, purpose: string, visitor = false): RouteChoice[] {
  const found = pack.sitePack.purposes?.[purpose];
  if (!found) throw new WaymarkError('USAGE', `Site pack ${pack.id} ${pack.version} has no purpose "${purpose}". It has: ${Object.keys(pack.sitePack.purposes ?? {}).join(', ') || 'none'}. Nothing was opened.`, { reason: 'PURPOSE_NOT_IN_PACK', pack: pack.id, version: pack.version, purpose });
  return found.routes.map(route => {
    if (route.enabled === false) return { route, enabled: false, why: route.note ?? 'turned off in the pack' };
    if (route.enabled === true) return { route, enabled: true, why: 'turned on in the pack' };
    if (route.enabled === 'visitors') return { route, enabled: visitor, why: visitor ? 'turned on for visitors' : 'only for the visitors of a strategy, which keep no sign-ins' };
    if (route.robots.result === 'disallowed') return { route, enabled: false, why: `robots.txt disallows it${route.robots.checked ? ` (checked ${route.robots.checked})` : ''}` };
    return { route, enabled: true, why: route.robots.result === 'allowed' ? 'robots.txt allows it' : `robots.txt ${route.robots.result}` };
  });
}

/** The address of a route for these inputs. Every placeholder must be given; values are URL-encoded. */
export function fillTemplate(template: string, inputs: Record<string, string | number>): string {
  return template.replace(/\{([A-Za-z][A-Za-z0-9_]*)\}/g, (_all, key: string) => {
    if (inputs[key] === undefined) throw new WaymarkError('USAGE', `The address ${template} needs the input "${key}". Nothing was opened.`, { reason: 'TEMPLATE_INPUT_MISSING', input: key });
    return encodeURIComponent(String(inputs[key]));
  });
}

/** The act queries for a named target, in the pack's order. A label is matched as the accessible name. */
export function targetQueries(pack: SitePackRef, name: string): Array<{ selector?: string; text?: string; role?: string; name?: string; exact?: boolean }> {
  const ways = pack.sitePack.targets?.[name];
  if (!ways) throw new WaymarkError('TARGET_NOT_FOUND', `Site pack ${pack.id} ${pack.version} names no target "${name}". It names: ${Object.keys(pack.sitePack.targets ?? {}).join(', ') || 'none'}. Nothing was done on the page; update the pack or the recipe.`, { reason: 'TARGET_NOT_IN_PACK', pack: pack.id, version: pack.version, target: name });
  return ways.map(way => ({
    ...(way.selector ? { selector: way.selector } : {}), ...(way.text ? { text: way.text } : {}), ...(way.role ? { role: way.role } : {}),
    ...(way.name ?? way.label ? { name: way.name ?? way.label } : {}), ...(way.exact !== undefined ? { exact: way.exact } : {})
  }));
}

/** Reads one row by the purpose's fields (values.ts); a field the site does not show is null. */
export const readFields = (pack: SitePackRef, purpose: string, row: Record<string, unknown>, route?: SiteRoute): Record<string, unknown> =>
  readObject(row, route?.fields ?? pack.sitePack.purposes?.[purpose]?.fields ?? {});
