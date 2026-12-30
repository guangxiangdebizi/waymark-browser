import type { AuditEvent } from '../../audit/AuditEvent.js';
import { AFTER_LAST_MS, isRefused, startOf, withTabs } from '../../audit/netlog/query.js';
import { readBody, readRows } from '../../audit/netlog/read.js';
import { hasBody, type ExchangeRow, type NetRow } from '../../audit/netlog/rows.js';
import { siteOfUrl } from '../network/place.js';
import { header, isStatic } from './exchange.js';
import { fieldsOfAddress, fieldsOfBody, type SentField } from './sentFields.js';

/**
 * What a step of a task set off (b79, docs/network-record.md), from what is in the record already. This is read and counted
 * in a thread of its own: a page that shows a task asks for all of its steps, and the record can have hundreds of MB.
 */

/** The time of one step on its tab. `from`: before it no input had gone out yet, so nothing that began earlier is of the step. */
export interface StepWindow { id: string; since: number; until: number; from: number; page: number; target?: string }
/** Who asks. `profiles`: only of these, for a token; `none`: not even its own, as HTTP does not know which task a token works on. */
export interface Asker { profiles?: string[]; none?: boolean }

const add = <T>(all: Map<string, T[]>, key: string, item: T): void => { const same = all.get(key); if (same) same.push(item); else all.set(key, [item]); };

/** They look at the page as it is, and whatever it asks for meanwhile is its own doing. The parts of a batch are steps of their own. */
const LOOKING = new Set(['read', 'snapshot', 'screenshot', 'wait', 'copy', 'tabs.close', 'batch']);
const isStep = ({ action, status, pageId, durationMs }: AuditEvent): boolean => pageId !== undefined && durationMs !== undefined && (status === 'success' || status === 'failure')
  && !LOOKING.has(action) && !/^(?:mcp|challenge|human|safety|request_human|await_human)\b/.test(action);
/** The ledger has no time for the opening of a tab. Nothing on a new one is of an earlier step, however long its page took. */
const OPENING_MS = 60_000;
const timed = (event: AuditEvent): AuditEvent => event.action === 'tabs.new' ? { ...event, durationMs: event.durationMs ?? OPENING_MS } : event;

/** The windows of the steps: from the start of one to the next that does something on its tab. `others`: what was done there beside the task, such as a scroll while nobody asked for anything. */
export function windowsOf(timeline: readonly AuditEvent[], others: readonly AuditEvent[], targetOf: (event: AuditEvent) => string | undefined = () => undefined): StepWindow[] {
  const acts = new Map<string, number[]>(), tabOf = ({ run, pageId }: AuditEvent) => `${run} ${pageId}`, steps = timeline.map(timed).filter(isStep);
  for (const event of new Map([...steps, ...others.map(timed).filter(isStep)].map(item => [item.id, item])).values()) add(acts, tabOf(event), startOf(event));
  for (const starts of acts.values()) starts.sort((a, b) => a - b);
  return steps.map(event => {
    const since = startOf(event), end = Date.parse(event.timestamp), starts = acts.get(tabOf(event))!, paced = Number((event.detail as { pacedMs?: number } | undefined)?.pacedMs) || 0, target = targetOf(event);
    // One that took no time begins where it ends, and is not the next one to itself.
    const next = starts[firstFrom(starts, end) + (since === end ? 1 : 0)] ?? Infinity;
    return { id: event.id, since, until: Math.min(next, end + AFTER_LAST_MS), from: since + paced, page: event.pageId!, ...(target ? { target } : {}) };
  });
}
/** Where in a sorted list the first one is that is not smaller. */
function firstFrom(sorted: readonly number[], value: number): number {
  let low = 0, high = sorted.length;
  while (low < high) { const middle = (low + high) >> 1; if (sorted[middle] < value) low = middle + 1; else high = middle; }
  return low;
}

/** Why a request of the same moment is not counted to the step. */
export type Apart = 'before' | 'beacon' | 'worker' | 'repeats' | 'other_site';
interface Told { set: ExchangeRow[]; apart: Array<{ row: ExchangeRow; why: Apart }>; /** Pictures, scripts and styles that came. */ files: number; first?: string }
/** What a page is dressed with, and the icon that the browser itself asks for. */
const isFile = ({ type, by }: ExchangeRow): boolean => isStatic(type) || type === 'Other' && !by;

/** A page that asks the same again and again shows it within this time on either side of a step. */
const AROUND_MS = 5 * 60_000;
/** So many times in even steps are no coincidence. What comes closer together than this is one burst and no beat. */
const BEATS = 4, EVEN = 0.2, BURST_MS = 300;
const bare = (row: ExchangeRow): string => `${row.method} ${row.url.split(/[?#]/)[0]}`;

/** The requests of one tab in the order in which they began, when each address was asked for, the pages it was on, and when each step on it began. */
interface TabRows { rows: ExchangeRow[]; asked: Map<string, number[]>; pages: ReadonlyMap<string, string>; steps: number[] }
function tabsOf(rows: readonly NetRow[], windows: readonly StepWindow[]): (window: Pick<StepWindow, 'target' | 'page'>) => TabRows {
  const pages = new Map(rows.flatMap(row => row.k === 'v' ? [[row.id, row.url] as const] : [])), tabs = new Map<string, ExchangeRow[]>(), told = new Map<string, TabRows>();
  for (const row of rows) if (row.k === 'x') { if (row.target) add(tabs, row.target, row); if (row.tab !== undefined) add(tabs, String(row.tab), row); }
  return ({ target, page }) => {
    const key = target ?? String(page), known = told.get(key);
    if (known) return known;
    const mine = (tabs.get(key) ?? []).sort((a, b) => a.at - b.at), tab: TabRows = { rows: mine, asked: new Map(), pages, steps: windows.filter(window => (window.target ?? String(window.page)) === key).map(({ since }) => since).sort((a, b) => a - b) };
    for (const row of mine) add(tab.asked, bare(row), row.at);
    told.set(key, tab);
    return tab;
  };
}

/**
 * Whether this address is asked for by a clock of the page: several times, always about as long after the last one. An
 * agent that does the same for each of many things sends in even steps too, but then each request has a step of its own.
 */
function beats(row: ExchangeRow, { asked, steps }: TabRows): boolean {
  const all = asked.get(bare(row))!.filter(at => Math.abs(at - row.at) <= AROUND_MS), times = all.filter((at, i) => at === row.at || !i || at - all[i - 1] >= BURST_MS);
  if (times.length < BEATS || new Set(times.map(at => firstFrom(steps, at + 1))).size > times.length - 2) return false;
  const gaps = times.slice(1).map((at, i) => at - times[i]), usual = [...gaps].sort((a, b) => a - b)[gaps.length >> 1], place = times.indexOf(row.at);
  // The ones next to it count, not all: a step may ask for the same address too, out of turn.
  const near = [gaps[place - 1], gaps[place]].filter(gap => gap !== undefined);
  return usual > 0 && near.some(gap => Math.abs(gap - usual) <= usual * EVEN) && gaps.filter(gap => Math.abs(gap - usual) <= usual * EVEN).length >= BEATS - 1;
}

const siteOf = (address: string | undefined): string | undefined => { try { return address ? siteOfUrl(address) : undefined; } catch { return undefined; } };
/** `url:line` of a script. */
const scriptOf = (by: string | undefined): string | undefined => by?.replace(/:\d+$/, '');

/** Undefined: nothing speaks against the step. That it came after it is all that is known, and no more is said. */
function whyApart(row: ExchangeRow, { from }: StepWindow, tab: TabRows): Apart | undefined {
  if (row.at < from) return 'before';
  if (row.from.endsWith('worker')) return 'worker';
  if (row.leaving || row.type === 'Ping' || row.type === 'CSPViolationReport') return 'beacon';
  if (row.type === 'Document') return undefined;
  if (beats(row, tab)) return 'repeats';
  // A script that another site lent to the page, and that asks its own site: statistics, advertising, a chat.
  const script = siteOf(scriptOf(row.by)), page = siteOf(row.frame ?? tab.pages.get(row.visit ?? ''));
  return script && page && script !== page && script === siteOf(row.url) ? 'other_site' : undefined;
}

function split(window: StepWindow, tab: TabRows): Told {
  const told: Told = { set: [], apart: [], files: 0 };
  for (const row of tab.rows.filter(({ at }) => at >= window.since && at <= window.until)) {
    const why = whyApart(row, window, tab);
    // Before a request to another site the browser asks whether it may. That is worth a line only where the answer was no.
    if (!isRefused(row) && (isFile(row) || row.type === 'Preflight')) { if (!why && row.type !== 'Preflight') told.files++; }
    else if (why) told.apart.push({ row, why });
    else told.set.push(row);
  }
  const refused = told.set.filter(isRefused);
  told.first = (refused.find(row => !isFile(row)) ?? refused[0])?.id;
  return told;
}

/** An answer that ends late is noted when it does. */
const LATE_MS = 10 * 60_000;
async function rowsOf(root: string, windows: readonly StepWindow[], { profiles, none }: Asker): Promise<NetRow[]> {
  if (none || !windows.length) return [];
  const since = Math.min(...windows.map(window => window.since)) - AROUND_MS, until = Math.max(...windows.map(window => window.until)) + AROUND_MS;
  return withTabs(await readRows(root, { since, until, began: until + LATE_MS, want: row => (row.k === 'x' || row.k === 'v') && (!profiles || profiles.includes(row.profile)) }));
}

/** How many each of these steps set off, or each at all; only of those that set off any. `all`: every step of the task, as the others tell what is a habit of the page. */
export async function countSteps(root: string, all: StepWindow[], ids: string[] | undefined, asker: Asker = {}): Promise<Record<string, { requests: number; refused: number }>> {
  const windows = ids ? all.filter(({ id }) => ids.includes(id)) : all, tabOf = tabsOf(await rowsOf(root, windows, asker), all);
  return Object.fromEntries(windows.flatMap(window => {
    const { set } = split(window, tabOf(window));
    return set.length ? [[window.id, { requests: set.length, refused: set.filter(isRefused).length }]] : [];
  }));
}

/** A line of a page has room for so much; `waymark requests show <id>` has all of it. */
const SAID_SIGNS = 600;
export interface StepRequest {
  id: string; at: string; type: string; method: string; url: string; status?: number; error?: string; ms?: number; refused?: true; first?: true; unanswered?: true; why?: Apart;
  fields: SentField[]; /** What was sent and has no fields that can be read. */ unread?: { size: number; notKept?: string }; /** What a refused request was told. */ said?: string;
}

async function told(root: string, row: ExchangeRow, more: { first?: true; why?: Apart }): Promise<StepRequest> {
  const { id, at, type, method, url, status, error, ms, body, answer } = row, fields = fieldsOfAddress(url), refused = isRefused(row);
  const sent = hasBody(body) ? await readBody(root, body) : undefined, read = sent && fieldsOfBody(sent, header(row.sent, 'content-type'));
  const said = refused && hasBody(answer) && answer.text ? (await readBody(root, answer))?.toString('utf8').trim() : undefined;
  return {
    id, at: new Date(at).toISOString(), type, method, url: url.split(/[?#]/)[0], ...(status === undefined ? {} : { status }), ...(error ? { error } : {}), ...(ms === undefined ? {} : { ms }),
    ...(refused ? { refused: true as const } : {}), ...(row.open && status === undefined ? { unanswered: true as const } : {}), ...more, fields: [...fields, ...(read ?? [])],
    ...(body?.size && !read ? { unread: { size: body.size, ...(hasBody(body) ? {} : { notKept: body.dropped }) } } : {}),
    // A whole page in answer to a refusal is no message.
    ...(said && !/^\s*<(?:!doctype|html)/i.test(said) ? { said: said.length > SAID_SIGNS ? `${said.slice(0, SAID_SIGNS)}…` : said } : {})
  };
}

/** All that one step set off, and what the page did at the same time, each in the order in which it began. */
export async function requestsOfStep(root: string, all: StepWindow[], id: string, asker: Asker = {}): Promise<{ requests: StepRequest[]; apart: StepRequest[]; files: number }> {
  const window = all.find(item => item.id === id)!, { set, apart, files, first } = split(window, tabsOf(await rowsOf(root, [window], asker), all)(window));
  return { requests: await Promise.all(set.map(row => told(root, row, row.id === first ? { first: true } : {}))), apart: await Promise.all(apart.map(({ row, why }) => told(root, row, { why }))), files };
}
