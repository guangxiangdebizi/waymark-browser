import type { BrowserContext, Page } from 'playwright-core';
import { SYSTEM_ACTOR, type Actor } from '../../audit/Actor.js';
import { runtimeBuildInfo } from '../../core/buildInfo.js';
import { fromRoot } from '../../core/paths.js';
import { WaymarkError } from '../../errors.js';
import { browserRecords, FIRST_VERSION, WINDOW_VERSION, type BrowserRecord, type HandoverPage, type StripTab } from '../../core/state/handoverRecord.js';
import type { TabOwnership } from '../../core/taskPorts.js';
import { DEFAULT_PROFILE, profileDataDir, profileNames, proxyPlan, requiresLocalBridge } from '../../profiles.js';
import { sharedProxyBridgePool } from '../network/ProxyBridge.js';
import { adoptedTabs, liveBrowserOf, liveBrowsers, type LiveBrowser } from '../engine/attachedBrowser.js';
import { handoverSettings, type HandoverOutcome, type PresentedIdentity, type TakenOver } from '../engine/handover/adopt.js';
import { leaveBrowser } from '../engine/handover/leave.js';
import { processMark } from '../engine/handover/processMark.js';
import { reopenKept } from '../engine/stealthChromium.js';
import { adoptPage } from '../hygiene/ProfileParking.js';
import { isRestorableUrl } from '../WorkspaceStore.js';
import { endLeases } from './CdpLeases.js';
import type { ParkedTab, RuntimeState } from './RuntimeState.js';

/** How long a browser waits for the next Waymark when nobody says otherwise, and at most. */
export const HANDOVER_SECONDS = 60, MAX_HANDOVER_SECONDS = 300;

/** What the runtime knows about tabs beside what is written for each browser. JSON, because another release reads it. */
export interface RuntimeMemory {
  nextPageId: number;
  activePage: number;
  agentPage: number;
  focus: Array<[string, number]>;
  lastOpened: Array<[string, number]>;
  tabTakeovers: number[];
  taskTakeovers: string[];
  parked: ParkedTab[];
  /** Whose each tab is, for one whose browser did not wait long enough. */
  owners?: Array<[number, TabOwnership]>;
  /** The tabs of the desktop's window from left to right (#496). */
  strip?: StripTab[];
}

/** The one reason that passes by itself: the restart waits for it like for any other work. */
export const DOWNLOAD_RUNS = 'a download is running';

export interface HandoverPlan { profile: string; engine: string; pages: number[]; reason?: string }

/** Browsers left to the next process, and those the one before left to us. */
const left = new WeakSet<RuntimeState>();
const outcomes = new WeakMap<RuntimeState, HandoverOutcome[]>();
export const hasLeft = (s: RuntimeState): boolean => left.has(s);

/** From here a step that ends in an error was cut off by the restart, and pages that vanish were not closed by anyone. */
export function beginLeaving(s: RuntimeState): void { left.add(s); }

/** What the caller of a step hears that the restart cut off. Waymark never repeats one. */
export function cutOffByRestart(s: RuntimeState | undefined, failure: unknown, writes: boolean): unknown {
  if (!s || !left.has(s) || failure instanceof WaymarkError && !['CONNECTION_LOST', 'PAGE_CLOSED', 'USER_ABORTED', 'TIMEOUT'].includes(failure.code)) return failure;
  return new WaymarkError('CONNECTION_LOST', `Waymark restarted for an update while this step ran, and does not repeat it. ${writes ? 'The step may or may not have taken effect: look at the page before you do it again.' : 'It changed nothing: ask again.'}`, { mayHaveTakenEffect: writes });
}
export const handoverOutcomes = (s: RuntimeState): HandoverOutcome[] => outcomes.get(s) ?? [];

const pagesOf = (s: RuntimeState, context: BrowserContext): Array<[number, Page]> => [...s.pages].filter(([, page]) => !page.isClosed() && page.context() === context);

/** Every running profile, the tabs a handover would keep open, and why a profile cannot take part. */
export function handoverPlan(s: RuntimeState): HandoverPlan[] {
  const rows = new Map<BrowserContext, HandoverPlan>();
  for (const [id, page] of s.pages) {
    if (page.isClosed()) continue;
    const context = page.context();
    const row = rows.get(context) ?? rows.set(context, {
      profile: s.externalEngines.profileOfContext(context) ?? s.contextProfiles.get(context) ?? DEFAULT_PROFILE,
      engine: s.externalEngines.engineOf(page) ?? (s.driver ? 'electron' : 'chromium'), pages: [], ...reasonFor(s, context)
    }).get(context)!;
    row.pages.push(id);
  }
  // A browser may run without a tab, for example with only its blank start page.
  for (const live of liveBrowsers()) if (!rows.has(live.context) && owns(s, live)) rows.set(live.context, { profile: live.profile, engine: live.engine, pages: [], ...reasonFor(s, live.context) });
  if (s.shards?.isEnabled()) for (const tab of s.shards.summaries()) rows.set({} as BrowserContext, { profile: tab.profile ?? DEFAULT_PROFILE, engine: tab.engine ?? 'chromium', pages: [tab.id], reason: 'it runs in an engine shard' });
  return [...rows.values()];
}

const owns = (s: RuntimeState, live: LiveBrowser): boolean => live.config === s.config;

function listenerOf(s: RuntimeState, live: LiveBrowser): BrowserRecord['listener'] {
  const { profile } = live, plan = proxyPlan(s.config, profile, 'DIRECT');
  if (plan.mode === 'pool') {
    const port = s.pool?.portOf(profile), node = s.pool?.selected(profile);
    if (port && node && node !== 'REJECT') return { kind: 'pool', port, node };
  } else if (requiresLocalBridge(plan)) {
    const external = s.externalEngines.profileOfContext(live.context);
    const port = (external ? s.externalEngines.handoverBridge() : sharedProxyBridgePool()).portOf(profile);
    if (port) return { kind: 'bridge', port };
  }
}

async function restoreListener(s: RuntimeState, profile: string, own: boolean, listener: NonNullable<BrowserRecord['listener']>) {
  if (listener.kind === 'pool') {
    if (!s.pool) throw new Error('No pool');
    await s.pool.resumeEndpoint(profile, listener.port, listener.node);
  } else {
    const bridge = own ? sharedProxyBridgePool() : s.externalEngines.handoverBridge();
    await bridge.ensurePort(profile, proxyPlan(s.config, profile), listener.port);
  }
}

function reasonFor(s: RuntimeState, context: BrowserContext): { reason?: string } {
  const live = liveBrowserOf(context);
  if (!live) return { reason: s.driver && context === s.driver.context ? 'its tabs run inside the Waymark window' : 'this engine cannot be handed over' };
  if (s.driver && !s.driver.strip) return { reason: 'this window cannot say which tabs it shows' };
  const { reason } = handoverSettings(s.config, live.profile, listenerOf(s, live));
  return reason ? { reason } : live.downloads() ? { reason: DOWNLOAD_RUNS } : {};
}

async function rowsOf(s: RuntimeState, context: BrowserContext): Promise<{ pages: HandoverPage[]; helper?: string }> {
  const pages: HandoverPage[] = [];
  for (const [id, page] of pagesOf(s, context)) {
    const targetId = await s.targetIdOf(page);
    if (!targetId) continue;
    const opener = s.openers.get(id), ownership = s.tabOwnership.get(id), pinnedReason = s.pinnedPages.get(id);
    pages.push({ targetId, id, url: page.url(), title: s.titles.get(id) ?? '', ...(opener ? { opener: plainActor(opener) } : {}), ...(ownership ? { ownership } : {}), ...(pinnedReason ? { pinnedReason } : {}) });
  }
  const helper = context.pages().find(page => s.helperPages.has(page) && !page.isClosed()), target = helper && await s.targetIdOf(helper);
  return { pages, ...(target ? { helper: target } : {}) };
}

/** Who opened a tab, without what belongs to one call or to one token. */
function plainActor({ agent, source, session, sessionSource, window, client, transport, taskId, isolation }: Actor): Actor {
  return { agent, source, session, sessionSource, window, client, transport, taskId, isolation };
}

/**
 * Leaves every browser that can be handed over to a keeper (#142). Called when nothing may start any more; the
 * process ends afterwards. A browser that cannot be left stays with this process and is closed with it.
 */
export async function handOver(s: RuntimeState, deadlineMs: number): Promise<{ profiles: HandoverOutcome[]; memory: RuntimeMemory }> {
  // A program's connection does not come along: it would drive tabs that no Waymark watches.
  await endLeases(s, 'restart');
  s.ops.persistWorkspaceNow();
  const plans = handoverPlan(s), memory = remember(s);
  beginLeaving(s);
  s.closing = true;
  s.externalEngines.drainQueued(() => new WaymarkError('BROWSER_DEGRADED', 'Waymark is restarting. Nothing was opened; try again in a moment.', { retryAfterMs: 5000 }));
  s.lostAt = Date.now();
  s.ambient.stop();
  const profiles = await Promise.all(plans.map(async ({ profile, engine, pages, reason }): Promise<HandoverOutcome> => {
    const live = liveBrowsers().find(item => owns(s, item) && item.profile === profile && item.engine === engine);
    if (reason || !live) return { profile, engine, result: 'restarted', reason: reason ?? 'its browser is not running' };
    try { await leaveOne(s, live, deadlineMs); return { profile, engine, result: 'handed_over', tabs: pages.length }; }
    catch (error) { return { profile, engine, result: 'restarted', reason: error instanceof Error ? error.message.split('\n')[0] : String(error) }; }
  }));
  for (const outcome of profiles) s.audit.record({ action: 'browser.handover', status: outcome.result === 'handed_over' ? 'success' : 'warning', detail: { ...outcome, side: 'leaving' } });
  return { profiles, memory };
}

async function leaveOne(s: RuntimeState, live: LiveBrowser, deadlineMs: number): Promise<void> {
  const { pid } = live.proc, started = pid && processMark(pid);
  if (!pid || !started) throw new Error('the system does not say when its browser started');
  const rows = await rowsOf(s, live.context);
  const listener = listenerOf(s, live), settings = handoverSettings(s.config, live.profile, listener);
  if (settings.reason) throw new Error(settings.reason);
  const identity: PresentedIdentity = { launched: live.identity, ...(live.persona ? { persona: live.persona } : {}) };
  const record: Omit<BrowserRecord, 'keeperPort' | 'token' | 'deadline'> = {
    version: s.driver ? WINDOW_VERSION : FIRST_VERSION, app: runtimeBuildInfo().version, createdAt: new Date().toISOString(), profile: live.profile, engine: live.engine, executablePath: live.executablePath,
    pid, started, port: live.port, engineVersion: live.engineChrome ?? '', route: settings.route, listener, identity, ...rows
  };
  const pause = live.persona && { persona: live.persona };
  await leaveBrowser(live, record, deadlineMs, pause);
}

/** By the numbers of the tabs: a tab of the window's own engine has the same one after the restart, too. */
function stripOf(s: RuntimeState): StripTab[] | undefined {
  const pages = new Map([...s.shellIds].map(([page, shell]) => [shell, page]));
  return s.driver?.strip?.().flatMap(({ shell, ...tab }) => tab.path !== undefined ? [tab] : pages.has(shell) ? [{ page: pages.get(shell)!, ...tab }] : []);
}

function remember(s: RuntimeState): RuntimeMemory {
  const strip = stripOf(s);
  return {
    ...(strip ? { strip } : {}),
    nextPageId: s.nextPageId, activePage: s.activePage, agentPage: s.agentPage, focus: [...s.focus], lastOpened: [...s.lastOpened],
    tabTakeovers: s.tabTakeovers.kept(), taskTakeovers: [...s.takeover],
    owners: [...s.tabOwnership],
    parked: [...s.parked.values()].map(({ opener, ...tab }) => ({ ...tab, ...(opener ? { opener: plainActor(opener) } : {}) }))
  };
}

/** What the runtime before this one knew. Tabs whose browser is gone wait as parked tabs, as after any restart. */
export function recall(s: RuntimeState, memory: RuntimeMemory): void {
  s.nextPageId = Math.max(s.nextPageId, memory.nextPageId);
  s.activePage = memory.activePage;
  s.agentPage = memory.agentPage;
  for (const [key, id] of memory.focus) s.focus.set(key, id);
  for (const [key, id] of memory.lastOpened) s.lastOpened.set(key, id);
  for (const id of memory.tabTakeovers) s.tabTakeovers.add(id);
  for (const id of memory.taskTakeovers) s.takeover.add(id);
  for (const [id, ownership] of memory.owners ?? []) s.tabOwnership.set(id, ownership);
  for (const tab of memory.parked) if (!s.parked.has(tab.id)) s.parked.set(tab.id, tab);
}

function note(s: RuntimeState, { outcome, record }: TakenOver): void {
  outcomes.set(s, [...handoverOutcomes(s).filter(({ profile, engine }) => profile !== outcome.profile || engine !== outcome.engine), outcome]);
  s.audit.record({ actor: SYSTEM_ACTOR, action: 'browser.handover', status: outcome.result === 'handed_over' ? 'success' : 'warning', detail: { ...outcome, side: 'starting', from: record.app } });
  if (outcome.result === 'restarted') for (const page of record.pages ?? []) park(s, outcome.profile, page);
}
export const noteHandover = (s: RuntimeState) => (taken: TakenOver): void => note(s, taken);

/** A tab that lost its page keeps its id and comes back on its next use. */
function park(s: RuntimeState, profile: string, { id, url, title, opener, ownership, pinnedReason }: HandoverPage): void {
  s.nextPageId = Math.max(s.nextPageId, id + 1);
  // The workspace file may have brought it back already, without its task.
  if (s.pages.has(id)) return;
  const { host, port } = s.config.server, openedBy = opener as Actor | undefined;
  if (!isRestorableUrl(url, pinnedReason, host, port)) {
    s.tombstones.set(id, { page: id, closedAt: new Date().toISOString(), closedBy: { kind: 'restart' }, lastUrl: url, lastTitle: title, openedBy, profile });
    return;
  }
  s.parked.set(id, { id, url, title, profile, ...(openedBy ? { opener: openedBy, openedBy: { agent: openedBy.agent, session: openedBy.session, window: openedBy.window } } : {}), ...(ownership ? { ownership: ownership as TabOwnership } : {}), wholeContext: false, restored: true });
}

/** At the start: takes over the browsers that were left open, with their tabs, before anyone can ask for one. */
export async function takeOverBrowsers(s: RuntimeState, bringIn: (profile: string, engine: BrowserRecord['engine'], own: boolean) => Promise<BrowserContext>): Promise<void> {
  // A server's own browser lies in the folder of a profile itself. The desktop has its window there and no place for that one.
  const found = profileNames(s.config).flatMap(profile => {
    const folder = profile === DEFAULT_PROFILE ? fromRoot(s.config.browser.userDataDir) : profileDataDir(s.config, profile);
    return browserRecords(folder).map(userDir => ({ profile, userDir, own: userDir === folder }));
  }).filter(({ own }) => !own || !s.driver);
  await Promise.all(found.map(async ({ profile, userDir, own }) => {
    const taken = await reopenKept({ config: s.config, profile, userDir, handedOver: noteHandover(s),
      restoreListener: listener => restoreListener(s, profile, own, listener) });
    if (taken?.browser) await bringIn(profile, taken.record.engine, own).catch(async error => {
      await taken.browser!.close().catch(() => undefined);
      note(s, { record: taken.record, outcome: { ...taken.outcome, result: 'restarted', reason: error instanceof Error ? error.message.split('\n')[0] : String(error) } });
    });
  }));
  // The browsers come back in any order; their tabs keep the one they had.
  const pages = [...s.pages].sort(([a], [b]) => a - b);
  s.pages.clear();
  for (const [id, page] of pages) s.pages.set(id, page);
}

/** The saved workspace may have opened a tab of the window's own engine, still empty, for one that is still there elsewhere. */
async function clearPlaceOf(s: RuntimeState, id: number, page: Page): Promise<void> {
  const holder = s.pages.get(id);
  if (!holder || holder === page) return;
  s.ops.unregister(id, null);
  await holder.close().catch(() => undefined);
}

/** Gives the tabs of a browser that was taken over their ids, owners and titles back. False: this browser was started here. */
export async function restoreTabs(s: RuntimeState, profile: string, context: BrowserContext): Promise<boolean> {
  const known = adoptedTabs(context);
  if (!known) return false;
  const rows = new Map(known.pages.map(row => [row.targetId, row]));
  const open = await Promise.all(context.pages().map(async page => ({ page, target: await s.targetIdOf(page) })));
  // In the order the tabs had: DevTools lists the newest first.
  const place = ({ target }: { target?: string }) => { const at = known.pages.findIndex(({ targetId }) => targetId === target); return at < 0 ? Infinity : at; };
  for (const { page, target } of open.sort((a, b) => Math.sign(place(a) - place(b)) || 0)) {
    const row = target ? rows.get(target) : undefined;
    if (target && target === known.helper) { s.helperPages.add(page); continue; }
    if (!row) { s.ops.register(page); continue; }
    rows.delete(row.targetId);
    await clearPlaceOf(s, row.id, page);
    s.nextPageId = Math.max(s.nextPageId, row.id + 1);
    s.parked.delete(row.id);
    adoptPage(s, page, row.id);
    s.titles.set(row.id, row.title);
    if (profile !== DEFAULT_PROFILE) s.pageProfiles.set(row.id, profile);
    if (row.opener) s.openers.set(row.id, row.opener as Actor);
    if (row.ownership) s.tabOwnership.set(row.id, row.ownership as TabOwnership);
    if (row.pinnedReason) s.pinnedPages.set(row.id, row.pinnedReason);
    s.reportedTabs.add(row.id);
  }
  // Closed while no Waymark ran: by the site, or by a person at the browser's own window.
  for (const { id, url, title } of rows.values()) {
    s.parked.delete(id);
    s.tombstones.set(id, { page: id, closedAt: new Date().toISOString(), closedBy: { kind: 'unknown' }, lastUrl: url, lastTitle: title, profile });
  }
  return true;
}
