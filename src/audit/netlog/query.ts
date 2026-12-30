import type { AuditEvent } from '../AuditEvent.js';
import type { NetLog } from './netlog.js';
import { findRow, pick, readBody, readRows } from './read.js';
import { hasBody, type Body, type ExchangeRow, type NetRow, type VisitRow } from './rows.js';

export interface RequestFilter {
  page?: number;
  /** The DevTools target of an open tab, which names it better than a number that a later run gives again. */
  target?: string;
  profile?: string;
  /** Part of the address, or of the host. */
  url?: string;
  visit?: string;
  /** `refused`: 400 and more, or no answer. */
  refused?: boolean;
  since?: number;
  until?: number;
  visible?: (row: NetRow) => boolean;
  /** Which of those are shown; how many the others are is told. Without it all are shown. */
  own?: (row: NetRow) => boolean;
}

/** A row is often written before its tab has a number; the others of the same tab know it. */
export function withTabs<Row extends NetRow>(rows: Row[]): Row[] {
  const tabs = new Map<string, number>();
  for (const row of rows) if (row.target && row.tab !== undefined) tabs.set(row.target, row.tab);
  return rows.map(row => row.tab === undefined && row.target && tabs.has(row.target) ? { ...row, tab: tabs.get(row.target) } : row);
}

export const isRefused = (row: ExchangeRow): boolean => (row.status ?? 0) >= 400 || row.error !== undefined && row.error !== 'canceled';

export async function rowsFor(log: NetLog, filter: RequestFilter): Promise<NetRow[]> {
  await log.store.flush();
  const { page, target, profile, visit, visible } = filter;
  const rows = withTabs(await readRows(log.root, { since: filter.since, until: filter.until, want: row => (!profile || row.profile === profile) && (!visit || row.visit === visit) && (!visible || visible(row)) }));
  return page === undefined ? rows : rows.filter(row => target ? row.target === target : row.tab === page);
}

/** The rows a question is about that are shown, and how many requests it is about beside them. */
export async function shownRows(log: NetLog, filter: RequestFilter, about: (rows: NetRow[]) => NetRow[] = rows => rows): Promise<{ rows: NetRow[]; hidden: number }> {
  const rows = await rowsFor(log, filter), { own } = filter;
  return own ? { rows: about(rows.filter(own)), hidden: about(rows.filter(row => !own(row))).filter(({ k }) => k === 'x').length } : { rows: about(rows), hidden: 0 };
}

const sizeOf = (body: Body | undefined): number | undefined => body?.size;
const isoTime = (at: number) => new Date(at).toISOString();

/** One line of a list. */
export function shortRow(row: ExchangeRow) {
  return {
    id: row.id, at: isoTime(row.at), type: row.type, ...(row.from !== 'page' ? { from: row.from } : {}), method: row.method, url: row.url.length > 200 ? `${row.url.slice(0, 199)}…` : row.url,
    ...(row.status !== undefined ? { status: row.status } : {}), ...(row.error ? { error: row.error } : {}), ...(row.ms !== undefined ? { ms: row.ms } : {}), ...(row.bytes ? { bytes: row.bytes } : {}),
    ...(row.body ? { sent: sizeOf(row.body) } : {}), ...(hasBody(row.answer) ? { kept: row.answer.size } : row.answer ? { notKept: row.answer.dropped } : {}),
    ...(row.leaving ? { leaving: true } : {}), ...(!row.open ? {} : row.status === undefined ? { unanswered: true } : { unfinished: true }), ...(row.tab !== undefined ? { page: row.tab } : {}), ...(row.visit ? { visit: row.visit } : {})
  };
}

export async function listRequests(log: NetLog, filter: RequestFilter, limit = 50) {
  const needle = filter.url?.toLowerCase(), asked = (row: NetRow): boolean => row.k !== 'x' || (!needle || row.url.toLowerCase().includes(needle)) && (!filter.refused || isRefused(row));
  const { rows, hidden } = await shownRows(log, filter, all => all.filter(asked)), found = rows.filter(row => row.k === 'x');
  const visits = new Set(found.map(row => row.visit)), dropped = found.filter(row => row.answer && !hasBody(row.answer)).length;
  return {
    total: found.length, refused: found.filter(isRefused).length, ...(dropped ? { answersNotKept: dropped } : {}), hidden,
    visits: rows.filter((row): row is VisitRow => row.k === 'v' && visits.has(row.id)).slice(0, 20).map(row => ({ visit: row.id, at: isoTime(row.at), url: row.url.slice(0, 200), profile: row.profile, ...(row.tab !== undefined ? { page: row.tab } : {}) })),
    requests: found.slice(0, limit).map(shortRow)
  };
}

const TEXT_CHARS = 4000;
async function show(log: NetLog, body: Body | undefined, options: { path?: string; offset?: number; limit?: number }): Promise<Record<string, unknown> | undefined> {
  if (!body) return undefined;
  if (!hasBody(body)) return { size: body.size, notKept: body.dropped };
  const content = await readBody(log.root, body);
  if (!content) return { size: body.size, notKept: 'removed' };
  const about = { size: body.size, ...(body.cut ? { cut: true } : {}), ...(body.unpacked ? { unpacked: true } : {}) };
  if (!body.text) return { ...about, binary: true, start: content.subarray(0, 48).toString('base64') };
  const { offset = 0, limit = TEXT_CHARS } = options;
  let text = content.toString('utf8');
  if (options.path !== undefined) {
    let data: unknown;
    try { data = JSON.parse(text); } catch { return { ...about, error: body.cut ? 'The answer was cut and is not complete JSON.' : 'This is not JSON, so it has no path.' }; }
    const value = pick(data, options.path);
    if (value === undefined) return { ...about, error: `There is nothing at ${options.path}.`, fields: data && typeof data === 'object' ? Object.keys(data).slice(0, 50) : [] };
    text = typeof value === 'string' ? value : JSON.stringify(value);
    if (text.length <= limit && !offset) return { ...about, value };
  }
  return { ...about, text: text.slice(offset, offset + limit), ...(text.length > offset + limit ? { nextOffset: offset + limit, chars: text.length } : {}) };
}

/** One request in full, or one field of its answer. */
export async function showRequest(log: NetLog, id: string, options: { path?: string; offset?: number; limit?: number; visible?: (row: NetRow) => boolean } = {}) {
  await log.store.flush();
  const row = await findRow(log.root, id);
  if (!row || options.visible && !options.visible(row)) return undefined;
  if (row.k !== 'x') return { ...row, at: isoTime(row.at) };
  const answer = await show(log, row.answer, options);
  if (options.path !== undefined) return { id, url: row.url, status: row.status, answer };
  const frames = row.type === 'WebSocket' ? (await readRows(log.root, { since: row.at, want: item => (item.k === 'f' || item.k === 'e') && item.of === id })).reverse() : [];
  const { body: _body, answer: _answer, at, ...rest } = row;
  const { path: _path, ...cut } = options;
  return {
    ...rest, at: isoTime(at), ...(row.body ? { sentBody: await show(log, row.body, cut) } : {}), ...(answer ? { answer } : {}),
    ...(frames.length ? { frames: await Promise.all(frames.slice(0, 50).map(async item => item.k === 'f' ? { at: isoTime(item.at), ...(item.answer ? { answer: true } : {}), ...await show(log, item.body, { limit: 500 }) } : item.k === 'e' ? { closed: isoTime(item.at), sent: item.sent, received: item.received } : {})) } : {})
  };
}

/** After the last action on a tab this much more counts to it. */
export const AFTER_LAST_MS = 10_000;
export const startOf = (event: AuditEvent) => Date.parse(event.timestamp) - (event.durationMs ?? 0);
/**
 * What an action set off: from its start to the next one on that tab. The next is one that began after this one had ended;
 * the call it was part of is noted later as well, but began before it (#285).
 */
export function windowOf(event: AuditEvent, noted: AuditEvent[]): { since: number; until: number; page?: number } {
  const end = Date.parse(event.timestamp), next = noted.filter(item => item !== event && item.durationMs !== undefined && startOf(item) >= end).map(startOf);
  return { since: startOf(event), until: Math.min(...next, end + AFTER_LAST_MS), ...(event.pageId !== undefined ? { page: event.pageId } : {}) };
}
