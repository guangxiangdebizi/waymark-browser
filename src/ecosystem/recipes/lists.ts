import { fillDeep, fillTemplate, type ListExpect, type RecipeStep } from '../../core/plaza/recipe.js';
import { fillTemplate as fillAddress, readFields, routesFor, type SitePackRef, type SiteRoute } from '../../core/plaza/sitePack.js';
import { WaymarkError } from '../../errors.js';
import type { RowsRead } from './driver.js';
import { note, standsAt, type SiteTally } from './journal.js';
import { checkOrigin, timeLeft, type StepContext } from './steps.js';

/**
 * Reading a list as a typed read (#139): one purpose of a site pack, its routes in the pack's order, rows from the
 * rendered page's state or its own response, filtered by `keepWhen` and read by the pack's fields. A route the site
 * refuses gives way to the next; a refusal for the whole site, or a challenge, ends the visits to that site for everyone
 * (the schedules' pacer). Rows that do not show what the step expects are reported with their route, never written as
 * zeros, and a field the site does not show stays missing.
 */

type ReadListStep = Extract<RecipeStep, { kind: 'readList' }>;
interface Attempt { route: string; why: string }
/** The site refused this route (surface) or the whole site. */
class Refused extends Error { constructor(readonly scope: 'surface' | 'site', readonly why: string) { super(why); } }

/** Rows of one list when the step names no `max`. */
const USUAL_ROWS = 2000;

function packFor(step: ReadListStep, ctx: StepContext): SitePackRef {
  const id = step.pack ? String(fillTemplate(step.pack, ctx.scope)) : ctx.pack?.id;
  const pack = id ? (id === ctx.pack?.id ? ctx.pack : ctx.packOf(id.startsWith('site.') ? id : `site.${id}`)) : undefined;
  if (!pack) throw new WaymarkError('USAGE', `The list "${step.purpose}" needs the site pack ${id ?? '(none named)'}, which is neither built in nor installed. Nothing was opened.`, { reason: 'PACK_NOT_INSTALLED', pack: id });
  return pack;
}

/** The refusal a read shows, if any: a challenge always ends the visits to the site. */
function refusalOf(pack: SitePackRef, read: RowsRead): Refused | undefined {
  if (read.challenge) return new Refused('site', 'challenge');
  for (const refusal of pack.sitePack.refusals ?? []) {
    const match = refusal.match;
    if (!match) continue;
    const hit = (match.codes && read.code !== undefined && match.codes.includes(read.code)) || (match.status && read.status !== undefined && match.status.includes(read.status))
      || (match.titleContains && read.title?.includes(match.titleContains)) || (match.selector && read.matched?.includes(match.selector));
    if (hit) return new Refused(refusal.scope, refusal.when);
  }
  return undefined;
}

const pathOf = (row: unknown, path: string): unknown => path.split('.').reduce<unknown>((item, key) => item && typeof item === 'object' ? (item as Record<string, unknown>)[key] : undefined, row);

/** What rows must show; the first thing they do not, in words. */
export function failedExpectation(rows: Array<Record<string, unknown>>, expect: ListExpect | undefined): string | undefined {
  if (!expect) return undefined;
  if (expect.minRows !== undefined && rows.length < expect.minRows) return `${rows.length} rows, at least ${expect.minRows} expected`;
  for (const field of expect.times ?? []) {
    const bad = rows.find(row => typeof row[field] !== 'string' || Number.isNaN(Date.parse(String(row[field]))));
    if (bad) return `${field} does not read as a time (${JSON.stringify(bad[field])})`;
  }
  const counters = expect.counters ?? [];
  if (counters.length && rows.length && rows.every(row => counters.every(field => row[field] === null || row[field] === undefined))) return `none of ${counters.join(', ')} is shown`;
  return undefined;
}

async function readRoute(route: SiteRoute, pack: SitePackRef, step: ReadListStep, inputs: Record<string, string>, ctx: StepContext): Promise<{ rows: Array<Record<string, unknown>>; others: number }> {
  const url = fillAddress(route.open, inputs);
  checkOrigin(url, ctx);
  try { await ctx.visits?.enter(url, ctx.profile); }
  catch (error) {
    // The schedules' pacer keeps the site resting (a refusal earlier in this run, or a site's own limit): this list is
    // missed as refused, and the run goes on with the other sites.
    if ((error as { code?: string }).code === 'SITE_PACED') throw new Refused('site', (error as Error).message);
    throw error;
  }
  const selectors = (pack.sitePack.refusals ?? []).flatMap(item => item.match?.selector ? [item.match.selector] : []);
  const max = step.max ?? USUAL_ROWS;
  const read = await ctx.page.readRows(url, route.rows ?? {}, { timeoutMs: timeLeft(ctx, 45_000), max, selectors });
  const refused = refusalOf(pack, read);
  ctx.record.stands = refused ? standsAt(read.url) : undefined;
  checkOrigin(read.url, ctx);
  if (refused?.scope === 'site' && ctx.visits) {
    // The pacer rests the site for every later visit and says so by throwing; for a list that is this item's refusal.
    try { ctx.visits.refused(read.url, ctx.profile, refused.why); }
    catch (error) { if ((error as { code?: string }).code !== 'SITE_PUSHBACK') throw error; }
  }
  if (refused) throw refused;
  const keep = Object.entries(route.keepWhen ?? {}).map(([path, value]) => [path, value.replace(/\{([A-Za-z][A-Za-z0-9_]*)\}/g, (_all, key: string) => inputs[key] ?? '')] as const);
  const all = read.rows.filter((raw): raw is Record<string, unknown> => Boolean(raw) && typeof raw === 'object');
  const rows = all.filter(raw => keep.every(([path, value]) => String(pathOf(raw, path) ?? '') === value)).map(raw => readFields(pack, step.purpose, raw, route));
  if (read.more) note(ctx.record, `${pack.id} ${step.purpose}: the page had more than ${max} rows, and the first ${max} were read; "max" of the step says how many`);
  return { rows, others: all.length - rows.length };
}

function tally(ctx: StepContext, site: string): SiteTally {
  const sites = ctx.record.sites ??= {};
  return sites[site] ??= { due: 0, read: 0, failed: 0, refused: 0, works: 0, routes: {}, missed: [] };
}

/** Reads one list. With `onFail: "skip"` a list that fails is recorded and the run goes on with an empty list. */
export async function readList(step: ReadListStep, ctx: StepContext): Promise<unknown[]> {
  const pack = packFor(step, ctx), site = pack.id.replace(/^site\./, ''), count = tally(ctx, site);
  // A recipe that names no origins may open the sites of the packs it reads.
  if (!ctx.recipe.origins) for (const origin of pack.sitePack.origins) if (!ctx.origins.includes(origin)) ctx.origins.push(origin);
  const inputs = Object.fromEntries(Object.entries(fillDeep(step.with ?? {}, ctx.scope)).map(([key, value]) => [key, String(value)]));
  const label = (step.label ? String(fillTemplate(step.label, ctx.scope)) : Object.values(inputs).join(' ')).trim();
  const tried: Attempt[] = [];
  count.due++;
  for (const { route, enabled, why } of routesFor(pack, step.purpose)) {
    if (!enabled) { tried.push({ route: route.id, why: `off: ${why}` }); continue; }
    let rows: Array<Record<string, unknown>>, others: number;
    try { ({ rows, others } = await readRoute(route, pack, step, inputs, ctx)); }
    catch (error) {
      if (!(error instanceof Refused)) throw error;
      tried.push({ route: route.id, why: `refused: ${error.why}` });
      if (error.scope === 'site') break;
      continue;
    }
    // A search by name that finds works, none of them this creator's: the name changed, which is not "no works".
    const failed = !rows.length && others && route.keepWhen ? `${others} works found, none by this creator: the name may have changed` : failedExpectation(rows, step.expect);
    if (failed) { tried.push({ route: route.id, why: failed }); return missed(step, ctx, count, label, tried, false); }
    const readAt = new Date().toISOString(), kept: Array<Record<string, unknown>> = rows.map(row => ({ ...row, site, item: label, route: route.id, readAt }));
    count.read++; count.works += kept.length; count.routes[route.id] = (count.routes[route.id] ?? 0) + 1;
    const newest = kept.map(row => String(row.published ?? '')).filter(at => !Number.isNaN(Date.parse(at))).sort().at(-1);
    if (newest && (!count.newest || newest > count.newest)) count.newest = newest;
    ctx.onRows?.(kept);
    if (tried.length) note(ctx.record, `${label}: ${tried.map(item => `${item.route} ${item.why}`).join('; ')}; read through ${route.id}`);
    return kept;
  }
  return missed(step, ctx, count, label, tried, tried.some(item => item.why.startsWith('refused')));
}

function missed(step: ReadListStep, ctx: StepContext, count: SiteTally, label: string, tried: Attempt[], refused: boolean): unknown[] {
  const why = tried.map(item => `${item.route}: ${item.why}`).join('; ') || 'the pack has no route for it';
  if (refused) count.refused++; else count.failed++;
  count.missed.push(`${label} (${why})`);
  note(ctx.record, `${label} missed: ${why}`);
  if (step.onFail === 'skip') return [];
  throw new WaymarkError('NAVIGATION_FAILED', `The list "${step.purpose}" of ${label} could not be read: ${why}. Nothing was written for it.`, { reason: refused ? 'LIST_REFUSED' : 'LIST_UNREAD', tried });
}
