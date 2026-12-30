import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { compareVisits, siteReport, visitsTo } from '../../audit/netlog/analyze.js';
import { toHar } from '../../audit/netlog/har.js';
import type { KeepRule } from '../../audit/netlog/keepRules.js';
import { netLogOf, type NetLog } from '../../audit/netlog/netlog.js';
import { listRequests, showRequest, shownRows, windowOf, type RequestFilter } from '../../audit/netlog/query.js';
import { newerSegments } from '../../audit/netlog/read.js';
import type { NetRow } from '../../audit/netlog/rows.js';
import type { AuditEvent } from '../../audit/AuditEvent.js';
import { assertAccess, currentPrincipal, profileVisible } from '../../core/auth/access.js';
import { runtimeBuildInfo } from '../../core/buildInfo.js';
import { StandingThread } from '../../core/thread.js';
import { usage, WaymarkError } from '../../errors.js';
import { checkPattern, checkProfile, DEFAULT_PROFILE } from '../../profiles.js';
import type { PageRef } from '../PageRef.js';
import type { RuntimeState } from '../session/RuntimeState.js';
import { windowsOf, type Asker, type countSteps, type requestsOfStep } from './stepRequests.js';

/** What an agent can ask of the network record (docs/network-record.md). */
export const RECORD_ACTIONS = ['requests', 'request', 'site', 'keep', 'har'] as const;
export interface RecordArgs {
  action: typeof RECORD_ACTIONS[number];
  id?: string;
  page?: PageRef;
  profile?: string;
  url?: string;
  visit?: string;
  compare?: string;
  refused?: boolean;
  path?: string;
  offset?: number;
  limit?: number;
  types?: string[];
  days?: number;
  reads?: boolean;
}

const DAY = 86400_000;
const KEEP_DAYS = { usual: 1, most: 365 };
const ANSWER_BYTES = 8 * 1024 * 1024, VISIT_BYTES = 64 * 1024 * 1024;

/** Who reads: the person at this computer, or an agent and the task it works in, if it has one. Every caller has to say it (#507). */
export type Reader = 'person' | { task?: string };
const isToken = (): boolean => currentPrincipal()?.kind === 'token';
/** Where AIs keep to their own tabs: what an agent may read of the record. Undefined for whoever may read all of it. */
function ownOf(s: RuntimeState, reader: Reader): ((row: NetRow) => boolean) | undefined {
  return reader === 'person' || !s.config.taskSettings?.forbidCrossTask ? undefined : row => row.task !== undefined && row.task === reader.task;
}
const whyHidden = (reader: Reader): string => 'They are not of your own tabs, and the person here has turned on "AIs may only use their own tabs" (forbidCrossTask).'
  + (reader !== 'person' && !reader.task ? ' You have no task here yet; connections with the same job name share one: ?job=NAME in the MCP address, waymark --job NAME.' : '');
/** What an answer says of the requests that it leaves out. */
const hiddenIn = (requests: number, reader: Reader) => requests ? { hidden: { requests, why: whyHidden(reader) } } : {};

export async function recordAction(s: RuntimeState, args: RecordArgs, reader: Reader): Promise<unknown> {
  const log = netLogOf(s.config);
  if (!log?.enabled && args.action === 'keep') throw usage('The network record is off (netlog.enabled in the settings), so nothing can be kept.');
  if (!log) throw usage('This instance has no audit folder, so it keeps no network record.');
  if (args.action === 'keep') return await keep(s, log, args);
  // A token is not told that there is more.
  const mine = ownOf(s, reader), visible = (row: NetRow) => profileVisible(row.profile) && (!mine || !isToken() || mine(row)), own = isToken() ? undefined : mine;
  if (args.action === 'request') return await request(log, args, { visible, own }, reader);
  const filter: RequestFilter = { ...await place(s, args), ...(args.visit ? { visit: args.visit } : {}), visible, own };
  if (args.action === 'site') return await site(log, args, filter, reader);
  if (args.action === 'har') return await har(s, log, args, filter, reader);
  if (args.id) Object.assign(filter, await during(s, args.id));
  const { hidden, ...found } = await listRequests(log, { ...filter, ...(args.url ? { url: args.url } : {}), ...(args.refused ? { refused: true } : {}) }, args.limit);
  const engine = filter.profile && s.externalEngines.activeState(filter.profile).engine, silent = engine === 'firefox' || engine === 'camoufox';
  return {
    ...hiddenIn(hidden, reader), ...found, ...(log.enabled ? {} : { note: 'The network record is off (netlog.enabled in the settings). These are older entries.' }),
    ...(silent ? { note: `${engine} does not tell what it sends, so nothing is recorded for ${filter.profile}. Chrome, Edge and Chromium do.` } : {}),
    ...(newerSegments.size ? { unread: `${newerSegments.size} parts were written by a later Waymark and are left out.` } : {})
  };
}

/** A tab by its number, open or not, or by one of the names an open one has. */
async function place(s: RuntimeState, { page, profile }: RecordArgs): Promise<Pick<RequestFilter, 'page' | 'target' | 'profile'>> {
  const named = profile === undefined ? {} : { profile: checkProfile(s.config, profile) };
  if (page === undefined) return named;
  const id = typeof page === 'number' || /^\d+$/.test(page) ? Number(page) : (await s.ops.resolvePage(page, 'read')).id, target = s.pageTargets.get(id);
  return { ...named, page: id, ...(target ? { target } : {}) };
}

async function during(s: RuntimeState, id: string): Promise<{ since: number; until: number; page?: number }> {
  const event = (await s.audit.get(id))?.event;
  if (!event) throw usage(`The ledger has no action ${JSON.stringify(id)}. An id of a request belongs to {"action": "request"}.`, { action: 'requests', id: 'traceId of an act' });
  const later = s.audit.list(1000, item => item.pageId === event.pageId && item.sequence > event.sequence), page = event.pageId, target = page === undefined ? undefined : s.pageTargets.get(page);
  // A look at the page in between ends nothing that a click began.
  const { since, until } = windowsOf([event], later).find(({ id: of }) => of === event.id) ?? windowOf(event, later);
  return { since, until, ...(page === undefined ? {} : { page }), ...(target ? { target } : {}) };
}

/** For the pages that show a task. It reads what is there; nothing is kept of it. */
const READING = new StandingThread(), STEPS = new URL('./stepRequests.js', import.meta.url).href;
/** What the steps of a task set off (b79): `step`, all of one; otherwise how many each of `steps` did, or of all. `timeline`: the ledger's entries of the task. */
export async function requestsOfTask(s: RuntimeState, timeline: AuditEvent[], { task, step, steps }: { task: string; step?: string; steps?: string[] }, reader: Reader): Promise<unknown> {
  const log = netLogOf(s.config), principal = currentPrincipal(), token = principal?.kind === 'token' ? principal : undefined, others = !token && ownOf(s, reader) && reader !== 'person' && reader.task !== task;
  const asker: Asker = { ...(token && token.profiles !== '*' ? { profiles: [...token.profiles] } : {}), ...(token && s.config.taskSettings?.forbidCrossTask ? { none: true } : {}) };
  const pages = new Set(timeline.map(({ pageId }) => pageId)), { run } = s.audit, targetOf = (event: AuditEvent) => event.run === run ? s.pageTargets.get(event.pageId!) : undefined;
  const windows = windowsOf(timeline, s.audit.list(1000, event => event.pageId !== undefined && pages.has(event.pageId)), targetOf);
  if (step && !windows.some(({ id }) => id === step)) throw usage(`The task has no step ${JSON.stringify(step)} that could have asked a site for anything.`);
  const nothing = step ? { requests: [], apart: [], files: 0 } : { steps: {} };
  if (!log) return nothing;
  await log.store.flush();
  if (step) {
    const found = await READING.until<typeof requestsOfStep>(undefined, STEPS, 'requestsOfStep', log.root, windows, step, asker);
    return others ? { ...nothing, ...hiddenIn(found.requests.length, reader) } : found;
  }
  const counted = await READING.until<typeof countSteps>(undefined, STEPS, 'countSteps', log.root, windows, steps, asker);
  return others ? { ...nothing, ...hiddenIn(Object.values(counted).reduce((all, { requests }) => all + requests, 0), reader) } : { steps: counted };
}

async function request(log: NetLog, args: RecordArgs, { visible, own }: Pick<RequestFilter, 'visible' | 'own'>, reader: Reader): Promise<unknown> {
  if (!args.id) throw usage('request needs the id of one, from {"action": "requests"}.', { action: 'request', id: 'n20261224-…', path: 'data.items.0' });
  let hidden = false;
  const found = await showRequest(log, args.id, { path: args.path, offset: args.offset, limit: args.limit === undefined ? undefined : args.limit * 100, visible: row => visible!(row) && !(hidden = Boolean(own && !own(row))) });
  if (hidden) throw usage(`The request ${JSON.stringify(args.id)} is not shown. ${whyHidden(reader)}`);
  if (!found) throw usage(`There is no request ${JSON.stringify(args.id)} in the record; it keeps ${log.settings.retentionDays} days and ${log.settings.maxMb} MB.`);
  return found;
}

async function site(log: NetLog, args: RecordArgs, filter: RequestFilter, reader: Reader): Promise<unknown> {
  if (args.compare) {
    if (!args.visit) throw usage('compare needs visit as well: the two visits to hold against each other.', { action: 'site', visit: 'n…', compare: 'n…' });
    const [a, b] = await Promise.all([shownRows(log, filter), shownRows(log, { ...filter, visit: args.compare })]);
    return { ...await compareVisits(log.root, a.rows, b.rows), ...hiddenIn(a.hidden + b.hidden, reader) };
  }
  if (!args.url && !args.visit) throw usage('site needs url, the host of the site, or visit.', { action: 'site', url: 'example.com' });
  const { rows, hidden } = await shownRows(log, filter, all => args.visit ? all : visitsTo(all, args.url!));
  if (!rows.length) throw usage(hidden ? `No visit of yours to ${args.visit ?? args.url} is in the record, and ${hidden} requests of others are not shown. ${whyHidden(reader)}` : `No visit to ${args.visit ?? args.url} is in the record.`);
  return { ...await siteReport(log.root, args.url ?? args.visit!, rows), ...hiddenIn(hidden, reader) };
}

async function har(s: RuntimeState, log: NetLog, args: RecordArgs, filter: RequestFilter, reader: Reader): Promise<unknown> {
  const { rows, hidden } = await shownRows(log, filter, all => args.url ? visitsTo(all, args.url) : all), requests = rows.filter(row => row.k === 'x').length;
  if (!requests) throw usage(hidden ? `Nothing of yours in the record matches, so no file was written, and ${hidden} requests of others are not shown. ${whyHidden(reader)}` : 'Nothing in the record matches, so no file was written.');
  const folder = join(log.root, 'exports'), file = join(folder, `waymark-${new Date().toISOString().slice(0, 19).replaceAll(':', '')}-${randomBytes(2).toString('hex')}.har`);
  const text = JSON.stringify(await toHar(log.root, rows, runtimeBuildInfo().version));
  await mkdir(folder, { recursive: true });
  await writeFile(file, text);
  s.audit.record({ action: 'network.export', status: 'success', detail: { requests, bytes: text.length } });
  return { file, requests, bytes: text.length, ...hiddenIn(hidden, reader), note: 'Secrets are masked in it. It is removed with the record it came from.' };
}

/** `www.shop.example.co.uk` → `*.example.co.uk`: a site answers its pages from other hosts of its own. */
function siteOf(address: string): string {
  const { hostname } = new URL(address);
  if (/^[\d.]+$|:|^[^.]+$/.test(hostname)) return hostname;
  const labels = hostname.split('.'), short = labels.length > 2 && labels.at(-1)!.length === 2 && labels.at(-2)!.length <= 3;
  return `*.${labels.slice(short ? -3 : -2).join('.')}`;
}

async function keep(s: RuntimeState, log: NetLog, args: RecordArgs): Promise<unknown> {
  const { page, target } = await place(s, args), profile = args.profile ?? (page === undefined ? DEFAULT_PROFILE : s.shards?.summaries().find(tab => tab.id === page)?.profile ?? await s.profileOf(page));
  assertAccess({ scope: 'act', profile });
  const days = args.days ?? KEEP_DAYS.usual, until = Date.now() + days * DAY, mine = (rule: { profile: string; target?: string }) => rule.profile === profile && (page === undefined || rule.target === target);
  if (!(days >= 0 && days <= KEEP_DAYS.most)) throw usage(`days is from 0, which ends it, to ${KEEP_DAYS.most}.`);
  if (args.reads !== undefined) return reads(s, log, profile, args.reads && days > 0 ? until : 0);
  if (days === 0) {
    const ended = log.rules.remove(mine);
    s.audit.record({ action: 'network.keep', status: 'success', profile, detail: { ended: ended.length } });
    return { profile, ended: ended.length, keeping: listed(log, profile) };
  }
  if (!log.mayKeep(profile)) throw new WaymarkError('USAGE', `Profile ${profile} may be signed in to something, so its answers are not kept. Nothing was changed.`, {
    next: 'Open the page in an anonymous profile, or ask the owner to add the profile to netlog.keepSignedIn in the settings. Refused answers (400 and more) are recorded anyway.'
  });
  const address = args.url ?? (page === undefined ? undefined : s.pages.get(page)?.url());
  if (!address) throw usage('keep needs url, the host whose answers to keep, or the page that loads them.', { action: 'keep', profile, url: '*.example.com' });
  const hosts = address.split(/[\s,]+/).filter(Boolean).map(part => checkPattern(/^https?:/i.test(part) ? siteOf(part) : part, 'url'));
  const rule: KeepRule = {
    id: randomBytes(4).toString('hex'), profile, hosts, types: args.types?.length ? args.types.map(type => type.toLowerCase()) : ['json'], maxBytes: ANSWER_BYTES, maxVisitBytes: VISIT_BYTES, until,
    ...(page !== undefined && target ? { target } : {})
  };
  // The same request again extends it.
  log.rules.remove(old => mine(old) && JSON.stringify([old.hosts, old.types]) === JSON.stringify([rule.hosts, rule.types]));
  log.rules.add(rule);
  s.audit.record({ action: 'network.keep', status: 'success', profile, ...(page === undefined ? {} : { pageId: page }), detail: { hosts, types: rule.types, until: new Date(until).toISOString() } });
  return { profile, keeping: listed(log, profile), next: 'Open or reload the page: answers are kept from now on. Then {"action": "requests", "url": host} lists them and {"action": "request", "id", "path"} reads one, without another visit.' };
}

const listed = (log: NetLog, profile: string) => log.rules.all().filter(rule => rule.profile === profile).map(({ hosts, types, until, target }) => ({ hosts, types, until: new Date(until).toISOString(), ...(target ? { oneTab: true } : {}) }));

function reads(s: RuntimeState, log: NetLog, profile: string, until: number): unknown {
  if (until && !log.isAnonymous(profile)) throw new WaymarkError('USAGE', `Profile ${profile} is not anonymous. What scripts read is recorded by hooks in the page, which a site can notice, so it is refused for a profile that may be signed in. Nothing was changed.`, {
    next: 'Use an anonymous profile (profiles: cookies.anonymous), or `waymark experiment` for a comparison.'
  });
  log.rules.setReads(profile, until);
  s.audit.record({ action: 'network.reads', status: 'success', profile, detail: { on: until > 0 } });
  return { profile, reads: until > 0, ...(until ? { until: new Date(until).toISOString(), next: 'From the next document on. {"action": "site", "url": host} shows what was read.' } : {}) };
}
