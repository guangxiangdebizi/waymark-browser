import { layoutOf } from '../input/phone.js';
import type { Page } from 'playwright-core';
import { currentActor, LOCAL_UI_ACTOR, SYSTEM_ACTOR, runAs } from '../../audit/Actor.js';
import { redactUrl } from '../../audit/AuditLog.js';
import { hygieneSettings, type ChallengeSummary, type PageSummary, type ReadyWhenSpec } from '../../core/options.js';
import { assertProfileAccess } from '../../core/auth/access.js';
import { LOCAL_PREVIEW } from '../../core/safetyTypes.js';
import { deadlineError, usedUp, limitMs, timeLeft, untilDeadline, withDeadline, type DeadlineArgs } from '../../core/deadline.js';
import type { WaitSpec } from '../../core/ports.js';
import { activeTask, describeTab, matchesCloseFilter, partitionTabs, type CloseFilter } from '../../core/taskPorts.js';
import { errorPayload, usage, WaymarkError } from '../../errors.js';
import { checkProfile, DEFAULT_PROFILE } from '../../profiles.js';
import { parsePageRef, type CloseCause, type PageFrom, type PageRef } from '../PageRef.js';
import { allocateTab, waitForAdoption } from '../hygiene/ProfileParking.js';
import { enforceProfileTabCap, findReusableTabForProfile } from '../hygiene/TabEvictor.js';
import { personAt } from '../hygiene/PersonWindow.js';
import { passkeyNotice } from '../input/passkeys.js';
import { assertMayClose, closedTabs, isAgent, othersTask, personsTab } from '../hygiene/tabOwners.js';
import { settleDom } from '../actions/settle.js';
import { untilOnShow } from '../perception/onShow.js';
import { framesNote } from '../perception/shownFrames.js';
import { prepareRefWorld } from '../perception/refWorld.js';
import { grepMatcher, message, waitPageClosed } from '../runtimeHelpers.js';
import { fastPace } from './pauses.js';
import { DispatchLog, dispatchLogs } from './dispatchLog.js';
import { appLinkNotice, appLinksAsked, ledToApp } from './appLinks.js';
import { bindingOf, closedOpenError, markFailedOpen, settleFailedOpen, type TabBinding } from './failedOpen.js';
import { commitWithReadiness, gotoCommitWithReadiness, navOutcome, safePageTitle, type CommitNavOptions, type NavOutcome, type NavResult } from './ReadinessWaiter.js';
import { assertPageAccess, pageVisible, visibleTabs } from './pageAccess.js';
import { noticing } from './looking.js';
import type { ParkedTab, ResolvedPage, RuntimeState } from './RuntimeState.js';
import { assertOwn, declareTemporary } from '../hygiene/temporaryTabs.js';
import { reuseHint, staysHint } from './reuseHint.js';
import { closeExternalTab } from './unresponsive.js';
import { saveNavigationDownload } from './tabDownload.js';
import { refreshTabTitles } from './TabTitles.js';
import { isTabProtectedFromTidy } from './tabDirtyProbe.js';

const COMMIT_TIMEOUT_MS = 30_000;
/** What a navigation still gets to load after a long wait at the gate. */
const MIN_COMMIT_TIMEOUT_MS = 5_000;
/** The navigation never started: the caller retries, so the tab opened for it goes. */
const REFUSED: ReadonlySet<string> = new Set(['ENGINE_BUSY', 'BROWSER_RESUMING', 'EGRESS_DEGRADED', 'PAUSED', 'TASK_STOPPED', 'SITE_ONE_PAGE']);

function prepareSnapshot(page: Page, nav: NavResult | undefined): void {
  if (nav?.outcome === 'complete' && nav.response) void prepareRefWorld(page).catch(() => undefined);
}

export interface WaitReply { matched: boolean; note?: string; page: number; pageFrom?: PageFrom; waitedMs: number; url: string; title: string; challenge?: ChallengeSummary }

export interface NavigateCallOptions extends DeadlineArgs {
  newTab?: boolean;
  profile?: string;
  reuseTab?: boolean;
  readyWhen?: ReadyWhenSpec;
  readinessMs?: number;
  /** How long the server may say nothing, where the caller has another way to it. Not in the tool: an agent has none. */
  commitTimeoutMs?: number;
  /** Keep a tab this call opened when its address does not load (a task's tab closes by default). */
  keepOnError?: boolean;
  /** Nobody needs the page later: it closes by itself, so many minutes after its last use (hygiene/temporaryTabs.ts). */
  temporary?: boolean | number;
}

export class NavigationService {
  constructor(private readonly s: RuntimeState, private readonly lifecycle: {
    noteClosing(pageId: number, reason: any): void;
    closeReasonOf(actor: any, cause?: CloseCause): any;
    endParked(tab: ParkedTab, reason: any): void;
    dropRefs(id: number): void;
    rememberOpened(id: number, actor: any): void;
  }) {}

  async listPages(cachedTitles = false): Promise<PageSummary[]> {
    if (!cachedTitles) await refreshTabTitles(this.s, this.s.pages.keys());
    const active = this.s.activePage;
    const listed = await Promise.all([...this.s.pages].map(async ([id, page]): Promise<PageSummary[]> => {
      if (page.isClosed()) return [];
      const opener = this.s.openers.get(id);
      const lazy = this.s.lazyTabs.get(id);
      const title = lazy?.title ?? this.s.titles.get(id) ?? '';
      const profile = cachedTitles ? (this.s.pageProfiles.get(id) ?? DEFAULT_PROFILE) : await this.s.profileOf(id);
      if (this.s.pages.get(id) !== page || page.isClosed()) return [];
      const engine = this.s.externalEngines.engineOf(page);
      return [{ id, url: lazy?.url ?? page.url(), title, active: id === active, ...(profile !== DEFAULT_PROFILE ? { profile } : {}), ...(engine ? { engine } : {}), ...(opener ? { openedBy: { agent: opener.agent, session: opener.session, window: opener.window } } : {}) }];
    }));
    const result = listed.flat();
    for (const tab of this.s.parked.values()) {
      if (this.s.pages.has(tab.id)) continue;
      const engine = this.s.externalEngines.chooseExternal(tab.profile, tab.url, Boolean(this.s.driver));
      result.push({ id: tab.id, url: tab.url, title: tab.title, active: false, profile: tab.profile, ...(engine ? { engine } : {}),
        ...(tab.openedBy ? { openedBy: tab.openedBy } : {}), ...(tab.notRestored ? { notRestored: tab.notRestored } : {}) });
    }
    if (this.s.shards) return [...result, ...this.s.shards.summaries()].sort((a, b) => a.id - b.id);
    return result;
  }

  private gateBucket(profile?: string): string {
    return profile && profile !== DEFAULT_PROFILE ? `p:${profile}` : (this.s.keyOf(currentActor()) ?? 'default');
  }

  /** Page loads queue at the gate. Waymark's own pages do not, nor does an address another application takes: it may never settle. */
  private queues(url: string): boolean {
    const { host, port } = this.s.config.server;
    return /^https?:/i.test(url) && !url.startsWith(`http://${host}:${port}/`);
  }

  async goto(page: Page, url: string, profile?: string, options: CommitNavOptions & { recheck?: () => void } = {}): Promise<NavResult | undefined> {
    if (profile && /^https?:/i.test(url)) await this.s.ops.maybeAutoReuse?.(profile, url);
    const id = this.s.ids.get(page);
    const resolvedProfile = profile ?? (id !== undefined ? await this.s.profileOf(id) : DEFAULT_PROFILE);
    const arrived = this.s.visits.enter(url, resolvedProfile, id), asked = appLinksAsked(page);
    // What the page before asked for is of no use any more.
    appLinkNotice(page);
    try { return await this.gotoGated(page, url, id, resolvedProfile, options); }
    catch (error) { throw ledToApp(page, asked) ?? error; }
    finally { arrived(); }
  }

  private async gotoGated(page: Page, url: string, id: number | undefined, resolvedProfile: string, options: CommitNavOptions & { recheck?: () => void }): Promise<NavResult | undefined> {
    const commitMs = options.commitTimeoutMs ?? this.s.config.browser.navCommitTimeoutMs ?? COMMIT_TIMEOUT_MS;
    const load = (commitTimeoutMs: number) => this.s.egress.run(page, id, url, resolvedProfile, async () => {
      if (await this.s.handleNavigation?.(page, url)) return undefined;
      return await gotoCommitWithReadiness(page, url, {
        commitTimeoutMs,
        readinessBudgetMs: options.readinessBudgetMs ?? this.s.config.browser.navReadinessMs,
        readyWhen: options.readyWhen,
      });
    });
    if (!this.queues(url)) return await load(commitMs);
    const queuedAt = Date.now();
    return await this.s.navGate.run(this.gateBucket(resolvedProfile), async () => {
      // The wait can be long: the tab may be gone, or a person may have paused or taken over meanwhile.
      if (id !== undefined && page.isClosed()) throw this.s.ops.missingPage(id);
      options.recheck?.();
      // One budget covers the queue and the load, so an answer comes before the client's own timeout.
      return await load(Math.max(Math.min(commitMs, MIN_COMMIT_TIMEOUT_MS), commitMs - (Date.now() - queuedAt)));
    });
  }

  /** A slow startup tab can outlive the final workspace save and even the closing of the ledger (#397). */
  private assertOpening(): void {
    if (this.s.closing) throw new WaymarkError('BROWSER_DEGRADED', 'Waymark is closing.');
  }

  async newPage(url: string, profile = DEFAULT_PROFILE, claim?: (id: number) => Promise<void>, navOptions: { readyWhen?: ReadyWhenSpec; readinessMs?: number; localPreview?: boolean } = {}): Promise<PageSummary & NavOutcome> {
    assertProfileAccess(profile);
    await this.s.privilegedHook({ kind: 'navigate', url, localPreview: navOptions.localPreview });
    this.s.egress.assert(profile, url);
    this.s.visits.check(url, profile);
    const reserved = this.s.takeReservedPageId();
    // Cold engine spawns acquire their own LaunchGate slot in open(); only page navigation waits on navGate (#43).
    const actor = currentActor();
    const still = () => {
      this.assertOpening();
      const task = this.s.tasks?.get(actor?.taskId ?? '');
      if (task && !activeTask(task)) throw new WaymarkError('TASK_STOPPED', 'This task ended while the tab waited to open.');
      if (actor && actor.source !== 'local-ui') this.s.assertNotPaused();
    };
    still();
    const tab = await this.createPage(url, profile, reserved, claim, still);
    this.assertOpening();
    const nav = await this.loadNewPage(tab.page, tab.id, url, profile, navOptions);
    this.assertOpening();
    const { page, id } = tab;
    this.s.activePage = id;
    const cap = hygieneSettings(this.s.config).maxTabsPerProfile;
    if (cap > 0) void enforceProfileTabCap(this.s, profile, cap, id, 'open_tab').catch(() => undefined);
    const engine = this.s.externalEngines.engineOf(page);
    const title = await safePageTitle(page, this.s.titles.get(id) ?? '');
    const outcome: NavOutcome = nav?.outcome === 'download' ? await saveNavigationDownload(this.s, id, page, nav, url) : nav?.outcome === 'partial' ? navOutcome(nav) : {};
    this.assertOpening();
    this.s.titles.set(id, title);
    this.s.ops.persistWorkspace();
    prepareSnapshot(page, nav);
    return { id, url: page.url(), title, active: this.s.activePage === id, ...(profile !== DEFAULT_PROFILE ? { profile } : {}), ...(engine ? { engine } : {}), ...outcome, ...appLinkNotice(page) };
  }

  private async createPage(url: string, profile: string, reserved: number | undefined, claim: ((id: number) => Promise<void>) | undefined, still: () => void): Promise<{ page: Page; id: number }> {
    const { page, id } = await allocateTab(this.s, profile, url, reserved, still);
    if (!layoutOf(page) && this.s.config.browser.automationViewport) await page.setViewportSize(this.s.config.browser.automationViewport);
    await claim?.(id);
    return { page, id };
  }

  private async loadNewPage(page: Page, id: number, url: string, profile: string, navOptions: { readyWhen?: ReadyWhenSpec; readinessMs?: number }): Promise<NavResult | undefined> {
    try { return await this.goto(page, url, profile, { readyWhen: navOptions.readyWhen, readinessBudgetMs: navOptions.readinessMs }); }
    catch (error) {
      this.assertOpening();
      if (error instanceof WaymarkError && REFUSED.has(error.code)) {
        await runAs(SYSTEM_ACTOR, () => this.closeTab(id)).catch(() => undefined);
        throw error;
      }
      this.s.activePage = id;
      markFailedOpen(this.s, id);
      const failure = this.s.egress.typedError(error, id, this.s.openFailed(id, error)) as WaymarkError;
      const proxy = await this.s.proxyDetails(id, url, { error }).catch(() => undefined);
      throw proxy ? new WaymarkError(failure.code, failure.message, { ...failure.data, ...proxy }) : failure;
    }
  }

  closeGuard(pageId: number): void {
    const actor = currentActor();
    if (actor?.source === 'local-ui') return;
    const opener = this.s.openers.get(pageId);
    const help = this.s.humanHelp?.pending(pageId);
    const awaiting = this.s.humanHelp?.awaitingAccount?.(pageId);
    const owns = (!!opener && !!actor && opener.agent === actor.agent && actor.agent !== 'unknown'
      && (opener.taskId ? opener.taskId === actor.taskId : !!opener.session && opener.session === actor.session))
      || (!!actor?.taskId && this.s.tabOwnership.get(pageId)?.taskId === actor.taskId);
    const ownsHelp = Boolean(actor?.taskId && ((help && help.taskId === actor.taskId) || (awaiting && awaiting.taskId === actor.taskId)));
    const closingOwnHelp = (owns && Boolean(this.s.challengeOpen(pageId) || help || awaiting)) || ownsHelp;
    this.s.writeGuard(pageId, closingOwnHelp);
    assertMayClose(this.s, pageId);
    if (closingOwnHelp) this.s.assertNotPaused();
    else this.s.assertAllowed(pageId);
  }

  async closeTab(pageId: number, shouldClose?: () => boolean, cause?: CloseCause): Promise<{ closed: number }> {
    if (this.s.parked.has(pageId)) await waitForAdoption(this.s, pageId);
    const parked = this.s.parked.get(pageId);
    if (parked && !this.s.pages.has(pageId)) {
      if (shouldClose && !shouldClose()) return { closed: 0 };
      this.lifecycle.endParked(parked, this.lifecycle.closeReasonOf(currentActor(), cause));
      this.s.audit.record({ pageId, action: 'tabs.close', before: { url: parked.url, title: parked.title }, status: 'success' });
      return { closed: pageId };
    }
    const closing = this.s.page(pageId);
    const before = await this.s.ops.pageState(closing);
    if (shouldClose && !shouldClose()) return { closed: 0 };
    this.lifecycle.noteClosing(pageId, this.lifecycle.closeReasonOf(currentActor(), cause));
    try {
      if (this.s.pageCloser && !this.s.externalEngines.has(closing)) await this.s.pageCloser(closing);
      else await closeExternalTab(this.s, pageId, closing);
      if (!await waitPageClosed(closing, this.s.tabCloseWaitMs)) {
        throw new WaymarkError('TIMEOUT', `Tab ${pageId} did not close within ${this.s.tabCloseWaitMs / 1000} s; it is still open and still listed in tabs.`, { page: pageId, hint: `Try tabs {"action": "close", "page": ${pageId}} again, or close it in the Waymark window.` });
      }
    } catch (error) { this.s.pendingClose.delete(pageId); throw error; }
    this.s.ops.unregister(pageId);
    this.s.audit.record({ pageId, action: 'tabs.close', before, status: 'success' });
    return { closed: pageId };
  }

  async tabs(action: 'list' | 'new' | 'close' | 'active', pageRef?: PageRef, url?: string, options: { profile?: string; keepOnError?: boolean; temporary?: boolean | number; filter?: CloseFilter; exceptPage?: number; [LOCAL_PREVIEW]?: boolean } = {}): Promise<unknown> {
    await this.s.ops.launch();
    const source = currentActor()?.source;
    if (action !== 'list' && source !== 'local-ui' && !(source === 'system' && action === 'active')) this.s.assertNotPaused();
    if (action !== 'list') await this.s.ambient.yield();
    const profile = options.profile === undefined ? undefined : checkProfile(this.s.config, options.profile);
    if (profile !== undefined) assertProfileAccess(profile);
    if (action === 'new') return await this.openTab(url, profile, options, options[LOCAL_PREVIEW] === true);
    if (action === 'active') return await this.activateTab(pageRef);
    if (action === 'close') return await this.closeTabsAction(pageRef, profile, options);
    const pages = visibleTabs(await this.listPages()).filter(page => profile === undefined || (page.profile ?? DEFAULT_PROFILE) === profile);
    this.s.audit.record({ action: 'tabs.list', status: 'info', detail: { count: pages.length, ...(profile ? { profile } : {}) } });
    return pages;
  }

  private async openTab(url: string | undefined, profile: string | undefined, { keepOnError, temporary }: Pick<NavigateCallOptions, 'keepOnError' | 'temporary'>, localPreview = false) {
    const actor = currentActor(), before = bindingOf(this.s);
    let created: PageSummary & NavOutcome;
    try {
      created = await this.newPage(url ?? 'about:blank', profile, async id => {
        this.s.ownTab(id, actor);
        if (actor?.taskId) declareTemporary(this.s, id, actor, temporary);
        if (actor) actor.pageUsed = id;
        this.lifecycle.rememberOpened(id, actor);
        const key = this.s.keyOf(actor);
        if (key) this.s.focus.set(key, id);
        try { await this.s.tabOpenedHook?.(id, actor, this.s.page(id)); } catch { /* badge only */ }
      }, { localPreview });
    } catch (error) {
      // It never began, and what was opened for it is gone: a tab that this error names is another one.
      if (error instanceof WaymarkError && REFUSED.has(error.code)) throw error;
      const payload = errorPayload(error);
      if (typeof payload.page !== 'number' || !(error instanceof WaymarkError)) throw error;
      const id = payload.page, opened = await this.s.profileOf(id);
      this.assertOpening();
      if (!await settleFailedOpen(this.s, id, before, keepOnError, (tab, ours) => this.closeTab(tab, ours))) throw error;
      return { ok: false, ...errorPayload(closedOpenError(error, id, opened)) };
    }
    this.assertOpening();
    this.s.visits.saw(created.id);
    const event = this.s.audit.record({ pageId: created.id, action: 'tabs.new', target: { url }, after: { url: created.url, title: created.title }, status: 'success' });
    if (created.url && !created.url.startsWith('about:blank')) void this.s.capturePage(this.s.page(created.id), event);
    const opened = { ...created, openedBy: actor ? { agent: actor.agent, session: actor.session, window: actor.window } : undefined };
    if (actor?.taskId) {
      const challenge = url && created.outcome === undefined ? await this.s.settledHook(created.id) : undefined;
      const note = staysHint(this.s, created.id) ?? reuseHint(this.s, created.id);
      return { ...describeTab(opened, this.s.tabOwnership.get(created.id), this.s.tasks), challenge, ...(note ? { note } : {}) };
    }
    return opened;
  }

  private async activateTab(pageRef: PageRef | undefined) {
    if (pageRef === undefined || pageRef === 0) throw usage('page is required for tabs.active, e.g. {"action": "active", "page": 3}', { action: 'active', page: 3 });
    const pageId = (await this.s.ops.resolvePage(pageRef, 'write')).id;
    this.s.writeGuard(pageId);
    await this.s.ops.materializeLazyTab(pageId, 'read');
    const page = this.s.page(pageId);
    await page.bringToFront();
    this.s.person?.shown(page);
    await this.s.externalEngines.windows.shown(page);
    let note: string | undefined;
    try { await this.s.pageActivator?.(page); }
    catch (error) {
      // A page of another browser is in front there; a page of the window without a tab is going away.
      if (!this.s.externalEngines.has(page)) throw error;
      note = `The Waymark window has no tab for page ${pageId}: it is in front in its own browser (${this.s.externalEngines.engineOf(page)}), and the window keeps showing the tab it had.`;
    }
    this.s.activePage = pageId;
    this.s.audit.record({ pageId, action: 'tabs.active', status: 'success' });
    return { pageId, ...(note ? { note } : {}) };
  }

  private async closeTabsAction(pageRef: PageRef | undefined, profile: string | undefined, options: { filter?: CloseFilter; exceptPage?: number; spared?: number[] }) {
    if (options.filter) {
      const { filter, exceptPage } = options;
      const closed: number[] = [], errors: Array<Record<string, unknown>> = [];
      const caller = currentActor(), kept = { otherTasks: [] as number[], user: [] as number[] };
      // A suspended tab is as open as any other: it stands in the list, and comes back when it is used.
      const open = [...[...this.s.pages].flatMap(([id, page]) => page.isClosed() ? [] : [[id, this.s.pageProfiles.get(id), this.s.tabOwnership.get(id)] as const]),
        ...[...this.s.parked.values()].flatMap(tab => this.s.pages.has(tab.id) ? [] : [[tab.id, tab.profile, tab.ownership] as const])];
      for (const [id, its, ownership] of open) {
        if (id === exceptPage || profile && (its ?? DEFAULT_PROFILE) !== profile || !this.s.alive(id) && !this.s.parked.has(id)) continue;
        if (!await pageVisible(this.s, id)) continue;
        if (!matchesCloseFilter(ownership ?? { lastUsed: this.s.observedAt.get(id) ?? Date.now() }, caller?.taskId, filter)) continue;
        // "Idle for half an hour" is true of what others left open as well. That was not asked for (Z10).
        if (options.spared?.includes(id) || othersTask(this.s, id)) { kept.otherTasks.push(id); continue; }
        if (isAgent(caller) && (personsTab(this.s, id) || await personAt(this.s, id))) { kept.user.push(id); continue; }
        try { this.closeGuard(id); await this.closeTab(id); closed.push(id); }
        catch (error) { errors.push({ page: id, ...errorPayload(error) }); }
      }
      return closedTabs({ closed, errors, kept });
    }
    if (pageRef === undefined || pageRef === 0) throw usage('page is required for tabs.close, e.g. {"action": "close", "page": 3}', { action: 'close', page: 3 });
    const asleep = await this.ownAsleep(pageRef);
    if (asleep !== undefined) return await this.closeTab(asleep);
    const pageId = (await this.s.ops.resolvePage(pageRef, 'write')).id;
    this.closeGuard(pageId);
    return await this.closeTab(pageId);
  }

  /** A tab that rests, named by whoever may close it: it goes without its browser being started for that. */
  private async ownAsleep(pageRef: PageRef): Promise<number | undefined> {
    const ref = parsePageRef(pageRef), tab = ref.kind === 'id' ? this.s.parked.get(ref.id) : undefined, actor = currentActor();
    if (!tab || this.s.pages.has(tab.id)) return undefined;
    await assertPageAccess(this.s, tab.id);
    const own = actor?.source === 'local-ui' || Boolean(actor?.taskId && (tab.ownership?.taskId ?? tab.opener?.taskId) === actor.taskId);
    return own ? tab.id : undefined;
  }

  /** One navigation inside the caller's deadline (#154). */
  async navigateAction(pageRef: PageRef | undefined, action: 'url' | 'back' | 'forward' | 'reload', url?: string, options: NavigateCallOptions = {}): Promise<unknown> {
    const log = new DispatchLog();
    return await withDeadline(options, () => untilDeadline(() => dispatchLogs.run(log, () => this.navigate(pageRef, action, url, options)), () => log.report()));
  }

  private async navigate(pageRef: PageRef | undefined, action: 'url' | 'back' | 'forward' | 'reload', url: string | undefined, options: NavigateCallOptions): Promise<unknown> {
    if (action === 'url' && !url) throw usage('url is required: navigate {"url": "https://example.com"}', { url: 'https://example.com' });
    this.s.health?.assertEngineReady('navigate');
    if (action === 'url') await this.s.privilegedHook({ kind: 'navigate', url: url! });
    if (action === 'url' && (options.profile !== undefined || options.newTab)) this.s.egress.assert(options.profile === undefined ? DEFAULT_PROFILE : checkProfile(this.s.config, options.profile), url!);
    const binding = bindingOf(this.s), named = parsePageRef(pageRef);
    // Before the call counts as somebody's use of the page.
    if (options.temporary !== undefined && named.kind === 'id' && this.s.tabOwnership.has(named.id)) assertOwn(this.s, named.id, currentActor());
    const target = await this.resolveNavigationTarget(pageRef, action, url, options);
    try {
      declareTemporary(this.s, target.id, currentActor(), options.temporary);
      const stays = target.from === 'new-tab' ? staysHint(this.s, target.id) : undefined;
      if (stays) target.note = target.note ? `${target.note} ${stays}` : stays;
      const result = await this.navigateTab(target, action, url, options, binding) as { outcome?: string; readyState?: string };
      if (result.outcome === 'partial' && usedUp()) throw deadlineError({ dispatched: 'all', page: target.id, committed: true, url: this.s.pages.get(target.id)?.url(), readyState: result.readyState });
      return result;
    } finally { this.s.reusing.delete(target.id); }
  }

  private async navigateTab(target: ResolvedPage, action: 'url' | 'back' | 'forward' | 'reload', url: string | undefined, options: NavigateCallOptions, binding: TabBinding): Promise<unknown> {
    const pageId = target.id;
    if (action === 'url') await this.assertTargetEgress(target, url!);
    const targetProfile = await this.s.profileOf(pageId);
    this.s.agentPage = pageId;
    const page = this.s.page(pageId);
    const before = await this.s.ops.pageState(page);
    const start = Date.now(), epoch = this.s.disconnects;
    let shownLines: number | undefined, loaded = false;
    await this.s.claim(pageId, true);
    this.s.audit.record({ pageId, action: 'navigate', target: { action, url }, before, status: 'started' });
    try {
      const recheck = () => { this.s.writeGuard(pageId); this.s.assertAllowed(pageId); };
      const navResult = action === 'url'
        ? await this.goto(page, url!, targetProfile, { readyWhen: options.readyWhen, readinessBudgetMs: options.readinessMs, commitTimeoutMs: options.commitTimeoutMs, recheck })
        : await this.step(page, action, targetProfile, options, recheck);
      loaded = true;
      if (navResult?.outcome === 'download') {
        const saved = await saveNavigationDownload(this.s, pageId, page, navResult, url);
        const after = { url: page.url(), title: await safePageTitle(page, before.title) };
        const event = this.s.audit.record({ pageId, action: 'navigate', target: { action, url }, before, after, durationMs: Date.now() - start, status: 'success', detail: { outcome: 'download', ...(saved.downloadId ? { downloadId: saved.downloadId } : {}) } });
        return { pageId, ...this.s.echo(target), ...after, committed: false, ...saved, traceId: event.id, challenge: null };
      }
      const partial = navResult?.outcome === 'partial';
      // Compile selectors beside the existing settling wait. Without one, give the reply priority.
      const settling = !partial && !navResult?.matchedReadyWhen && this.s.config.browser.settleMs > 0;
      if (settling) {
        prepareSnapshot(page, navResult);
        await (fastPace() ? settleDom(page, 80, this.s.config.browser.settleMs, true) : page.waitForTimeout(limitMs(this.s.config.browser.settleMs)));
      }
      this.s.ops.markNavigated(pageId, page.url());
      this.s.visits.saw(pageId);
      this.lifecycle.dropRefs(pageId);
      this.s.fresh.delete(pageId); this.s.pinnedPages.delete(pageId);
      shownLines = 2;
      const after = { url: page.url(), title: await safePageTitle(page, this.s.titles.get(pageId) ?? '') };
      this.s.titles.set(pageId, after.title);
      const outcome = navResult ? { committed: true as const, ...navOutcome(navResult) } : {};
      const egressDetail = action === 'url' ? this.s.egress.detailFor(pageId) : undefined;
      const detail = egressDetail || partial ? { ...egressDetail, ...(partial ? outcome : {}) } : undefined;
      const event = this.s.audit.record({ pageId, action: 'navigate', target: { action, url }, before, after, durationMs: Date.now() - start, status: 'success', detail });
      this.s.ops.persistWorkspace();
      await this.s.capturePage(page, event);
      // A page still loading is not judged yet: no solver starts on it, and the next read looks again.
      const status = Number(egressDetail?.httpStatus), refused = status >= 400 ? { httpStatus: status, ...await this.s.proxyDetails(pageId, url, { status }).catch(() => undefined) } : {};
      const challenge = partial ? null : await this.s.settledHook(pageId);
      if (!settling) prepareSnapshot(page, navResult);
      return { pageId, ...this.s.echo(target), ...after, ...outcome, ...refused, ...appLinkNotice(page), traceId: event.id, ...(partial ? {} : await passkeyNotice(this.s, pageId)), challenge };
    } catch (raw) {
      if (raw instanceof WaymarkError && REFUSED.has(raw.code)) {
        if (target.from === 'new-tab') await runAs(SYSTEM_ACTOR, () => this.closeTab(pageId)).catch(() => undefined);
        throw raw;
      }
      const error = this.s.unlessDisconnected(raw, epoch, pageId);
      const failed = this.s.audit.record({ pageId, action: 'navigate', target: { action, url }, before, durationMs: Date.now() - start, status: 'failure', error: message(error), detail: action === 'url' ? this.s.egress.detailFor(pageId) : undefined });
      if (raw === error) await this.s.capturePage(page, failed);
      const created = target.from === 'new-tab' && action === 'url' && raw === error;
      const failure = raw === error ? this.s.egress.typedError(raw, pageId, created ? this.s.openFailed(pageId, raw) : undefined) : error;
      const proxy = raw === error ? await this.s.proxyDetails(pageId, url, { error: raw }).catch(() => undefined) : undefined;
      const told = proxy ? new WaymarkError(failure instanceof WaymarkError ? failure.code : 'NAVIGATION_FAILED', message(failure), { ...(failure instanceof WaymarkError ? failure.data : { page: pageId }), ...proxy }) : failure;
      // Only an address that never loaded: a page that did, or a tab that was there before, stays.
      if (!created || loaded || !(told instanceof WaymarkError)) throw told;
      markFailedOpen(this.s, pageId);
      throw await settleFailedOpen(this.s, pageId, binding, options.keepOnError, (tab, ours) => this.closeTab(tab, ours)) ? closedOpenError(told, pageId, targetProfile) : told;
    } finally { this.s.release(pageId, shownLines); }
  }

  /** Back, forward and reload, under the same gate and readiness budget as an address. */
  private step(page: Page, action: 'back' | 'forward' | 'reload', profile: string, options: NavigateCallOptions, recheck: () => void): Promise<NavResult> {
    return this.s.navGate.run(this.gateBucket(profile), () => {
      recheck();
      return commitWithReadiness(page, wait => action === 'back' ? page.goBack(wait) : action === 'forward' ? page.goForward(wait) : page.reload(wait), {
        commitTimeoutMs: this.s.config.browser.navCommitTimeoutMs, readinessBudgetMs: options.readinessMs ?? this.s.config.browser.navReadinessMs, readyWhen: options.readyWhen,
      });
    });
  }

  private async assertTargetEgress(target: ResolvedPage, url: string): Promise<void> {
    try { this.s.egress.assert(await this.s.profileOf(target.id), url); }
    catch (error) {
      if (target.from === 'new-tab') await runAs(SYSTEM_ACTOR, () => this.closeTab(target.id)).catch(() => undefined);
      throw error;
    }
  }

  private async resolveNavigationTarget(pageRef: PageRef | undefined, action: 'url' | 'back' | 'forward' | 'reload', url?: string, options: NavigateCallOptions = {}): Promise<ResolvedPage> {
    const profile = options.profile === undefined ? undefined : checkProfile(this.s.config, options.profile);
    if (options.reuseTab && !options.newTab && pageRef === undefined && action === 'url') {
      await this.s.ops.launch();
      this.s.assertNotPaused();
      const targetProfile = profile ?? DEFAULT_PROFILE;
      assertProfileAccess(targetProfile);
      const reusedId = await findReusableTabForProfile(this.s, targetProfile);
      if (reusedId !== undefined) {
        try { return await this.s.ops.enter(reusedId, 'navigate', { url }); }
        catch (error) { this.s.reusing.delete(reusedId); throw error; }
      }
      const opened = await this.s.ops.openForCaller('navigate', targetProfile);
      const key = this.s.keyOf(currentActor());
      if (key) this.s.focus.set(key, opened.id);
      this.s.assertAllowed(opened.id);
      return opened;
    }
    let newTab = options.newTab, profileNote: string | undefined;
    if (profile !== undefined && !newTab) {
      await this.s.ops.launch();
      if (pageRef !== undefined) {
        const given = await this.s.ops.resolvePage(pageRef, action === 'url' ? 'navigate' : 'write', { url });
        const has = await this.s.profileOf(given.id);
        if (has !== profile) throw usage(`Tab ${given.id} is in profile ${has}, not ${profile}; a tab keeps its profile. Open the address in a new tab of ${profile}: navigate {"url": ..., "profile": "${profile}", "newTab": true}.`, { url: url ?? 'https://example.com', profile, newTab: true });
      } else {
        const key = this.s.keyOf(currentActor()), focus = key ? this.s.focus.meant(key).page : undefined;
        if (focus !== undefined && this.s.parked.has(focus)) await this.s.ops.unpark?.(focus);
        if (focus === undefined || !this.s.alive(focus) || await this.s.profileOf(focus) !== profile) {
          if (action !== 'url') throw usage(`This session has no tab in profile ${profile} to go ${action} in; pass page, or navigate with a url to open one.`, { url: 'https://example.com', profile });
          newTab = true;
          profileNote = focus !== undefined && this.s.alive(focus) ? `Tab ${focus} is in profile ${await this.s.profileOf(focus)}; opened a tab in profile ${profile} instead.` : undefined;
        }
      }
    }
    if (!newTab) return await this.s.ops.enter(pageRef, action === 'url' ? 'navigate' : 'write', { url });
    await this.s.ops.launch();
    this.s.assertNotPaused();
    const target = await this.s.ops.openForCaller('navigate', profile);
    const note = profileNote ?? reuseHint(this.s, target.id);
    if (note) target.note = note;
    const key = this.s.keyOf(currentActor());
    if (key) this.s.focus.set(key, target.id);
    this.s.assertAllowed(target.id);
    return target;
  }

  async wait(pageRef: PageRef | undefined, spec: WaitSpec): Promise<WaitReply> {
    return await withDeadline(spec, () => untilDeadline(() => this.waitFor(pageRef, spec), () => ({ dispatched: 'none' })));
  }

  private async waitFor(pageRef: PageRef | undefined, spec: WaitSpec): Promise<WaitReply> {
    const target = await this.s.ops.enter(pageRef, 'read'), started = Date.now();
    return await this.waitOn(target.id, page => noticing(this.s, target.id, async () => {
      const { matched, silent } = await this.waitFrom(page, spec, limitMs(spec.timeout ?? 10000));
      if (!matched && usedUp()) throw deadlineError({ dispatched: 'none', page: target.id });
      const now = this.s.page(target.id), state = await this.s.ops.pageState(now).catch(() => ({ url: now.url(), title: '' }));
      if (spec.kind !== 'time') this.s.audit.record({ pageId: target.id, action: 'wait', target: { for: spec.kind, value: spec.kind === 'url' ? redactUrl(String(spec.value)) : String(spec.value).slice(0, 200) }, status: matched ? 'success' : 'failure', detail: { matched } });
      const echo = this.s.echo(target), note = [echo.note, framesNote(silent)].filter(Boolean).join(' ');
      return { matched, ...echo, ...(note ? { note } : {}), waitedMs: Date.now() - started, ...state };
    }, { patient: true }));
  }

  private async waitFrom(page: Page, spec: WaitSpec, timeout: number): Promise<{ matched: boolean; silent: number[] }> {
    const matched = (matched: boolean) => ({ matched, silent: [] });
    if (spec.kind === 'time') { const ms = Math.min(Number(spec.value), spec.timeout ?? Infinity), cut = timeLeft() < ms; await page.waitForTimeout(limitMs(ms)); return matched(!cut); }
    if (spec.kind === 'url') {
      const match = grepMatcher(String(spec.value), 'url');
      return matched(match(page.url()) || await page.waitForURL(url => match(url.href), { timeout, waitUntil: 'commit' }).then(() => true, () => false));
    }
    return await untilOnShow(page, spec.kind, String(spec.value), timeout);
  }

  async waitOn<T>(pageId: number, work: (page: Page) => Promise<T>): Promise<T> {
    await this.s.ops.launch();
    await this.s.ambient.yield();
    this.s.waiting.add(pageId);
    this.s.painting.use(pageId);
    try { return await work(this.s.page(pageId)); }
    finally { this.s.waiting.delete(pageId); if (this.s.pages.has(pageId)) this.s.observedAt.set(pageId, Date.now()); }
  }

  async taskTabs(taskId?: string, profile?: string, mine?: boolean, options: { cachedTitles?: boolean } = {}) {
    if (profile !== undefined) assertProfileAccess(profile);
    await this.s.ops.launch().catch(error => { if (!this.s.connectionFailed) throw error; });
    const pages = this.s.connectionFailed
      ? [...this.s.pages].map(([id, page]) => ({ id, url: page.url(), title: this.s.titles.get(id) ?? '', active: id === this.s.activePage, profile: this.s.pageProfiles.get(id) }))
      : await this.listPages(Boolean(options.cachedTitles));
    const sections = partitionTabs(visibleTabs<Omit<PageSummary, 'engine'>>(pages).filter(page => profile === undefined || (page.profile ?? DEFAULT_PROFILE) === profile)
      .map(page => describeTab(page, this.s.tabOwnership.get(page.id) ?? this.s.parked.get(page.id)?.ownership, this.s.tasks)), taskId, Boolean(this.s.connectionFailed));
    return mine ? { ...sections, otherAgents: [], user: [] } : sections;
  }

  markUserTab(shellId: number, detach = false, selected = false): void {
    for (const [id, native] of this.s.shellIds) {
      if (shellId !== native) continue;
      if (selected) { this.s.activePage = id; this.s.audit.record({ actor: LOCAL_UI_ACTOR, pageId: id, action: 'tabs.active', status: 'success' }); }
      const entry = this.s.tabOwnership.get(id);
      if (entry) { entry.touched = true; if (detach) delete entry.groupId; this.s.onTaskTabChange?.(id, 'updated'); }
      break;
    }
  }

  setTaskTakeover(taskId: string, held: boolean): boolean {
    if (!this.s.tasks?.get(taskId)) return false;
    if (held) { this.s.takeover.add(taskId); for (const [k, ev] of this.s.work) if (ev.taskId === taskId) this.s.endWork(k); }
    else this.s.takeover.delete(taskId);
    this.s.onTakeover?.();
    return true;
  }

  setTabTakeover(pageId: number, held: boolean, owner?: symbol): boolean {
    const taskId = this.s.tabOwnership.get(pageId)?.taskId, task = taskId ? this.s.tasks?.get(taskId) : undefined;
    if (!this.s.alive(pageId) || (!owner && (!task || !activeTask(task)))) return false;
    if (held) { this.s.tabTakeovers.add(pageId, owner); for (const [k, ev] of this.s.work) if (ev.tabId === pageId) this.s.endWork(k); }
    else if (!this.s.tabTakeovers.delete(pageId, owner) && owner) return false;
    this.s.onTakeover?.();
    return true;
  }

  clearTaskTakeovers(taskId: string): void {
    let changed = this.s.takeover.delete(taskId);
    for (const [id, tab] of this.s.tabOwnership) if (tab.taskId === taskId) changed = this.s.tabTakeovers.delete(id, true) || changed;
    if (changed) this.s.onTakeover?.();
  }

  async setGroupMembership(page: PageRef | undefined, taskId: string, groupId?: string) {
    if (page === undefined) throw usage('A tab id is required to change its group.');
    await this.s.ops.launch();
    this.s.assertNotPaused();
    const { id } = await this.s.ops.resolvePage(page, 'write');
    const tab = this.s.tabOwnership.get(id);
    if (tab?.taskId !== taskId || tab.groupId && tab.groupId !== this.s.tasks?.get(taskId)?.groupId) throw new WaymarkError('TAB_OWNED_BY_OTHER_TASK', 'Only tabs belonging to your task can be moved.');
    this.s.writeGuard(id); this.s.assertNotPaused(); this.s.assertAllowed(id);
    if (groupId === undefined) delete tab.groupId; else tab.groupId = groupId;
    this.s.onTaskTabChange?.(id, 'updated');
    return id;
  }

  /** The page a task is at: the one it used last, among those still open. Brought to the front unless `show` is false. */
  async watchTask(taskId: string, page?: number, show = true): Promise<number | undefined> {
    const latest = page ?? this.s.tasks?.page(taskId);
    const id = latest !== undefined && this.s.alive(latest) ? latest
      : [...this.s.tabOwnership].filter(([tid, entry]) => entry.taskId === taskId && this.s.alive(tid)).sort((a, b) => b[1].lastUsed - a[1].lastUsed)[0]?.[0];
    if (show && id !== undefined) await runAs({ ...SYSTEM_ACTOR }, () => this.tabs('active', id));
    return id;
  }

  async tidyTask(taskId: string, cause?: CloseCause): Promise<number[]> {
    const closed: number[] = [], tabs = [...this.s.tabOwnership].filter(([, entry]) => entry.taskId === taskId), held = this.s.takeover.has(taskId);
    const status = this.s.tasks?.get(taskId)?.status;
    const resolvedCause: CloseCause = cause ?? (status === 'idle' ? 'tidy_on_idle' : status === 'stopped' ? 'stop_task' : 'tidy_on_finish');
    const protectedTabs = new Set(tabs.filter(([id]) => held || this.s.tabTakeovers.has(id) || this.s.humanHelp?.pending(id)).map(([id]) => id));
    for (const [id, parked] of [...this.s.parked]) {
      if (parked.ownership?.taskId !== taskId) continue;
      if (!held && !parked.ownership.touched && parked.ownership.groupId) {
        if ((await runAs(SYSTEM_ACTOR, () => this.closeTab(id, () => this.s.parked.get(id) === parked, resolvedCause))).closed) closed.push(id);
      } else if (parked.ownership.groupId) {
        delete parked.ownership.groupId;
      }
    }
    for (const [id, entry] of tabs) {
      if (!this.s.alive(id)) continue;
      const shouldClose = () => this.s.tabOwnership.get(id) === entry && !!entry.groupId && !entry.touched && !protectedTabs.has(id) && !this.s.tabTakeovers.has(id) && !this.s.humanHelp?.pending(id) && !this.s.held(id);
      try {
        if (shouldClose()) {
          const retained = await isTabProtectedFromTidy(this.s, id) ? 'dirty_or_active' : await personAt(this.s, id) ? 'person_at_window' : undefined;
          if (retained) {
            this.s.audit.record({ pageId: id, action: 'task.tidy', status: 'info', detail: { taskId, cause: resolvedCause, retained } });
          } else if ((await runAs(SYSTEM_ACTOR, () => this.closeTab(id, shouldClose, resolvedCause))).closed) {
            closed.push(id); continue;
          }
        }
      } catch (error) { this.s.audit.record({ pageId: id, action: 'task.tidy', status: 'warning', error: message(error), detail: { taskId } }); }
      if (this.s.tabOwnership.get(id) === entry && entry.groupId) { delete entry.groupId; this.s.onTaskTabChange?.(id, 'updated'); }
    }
    return closed;
  }

  releaseTask(taskId: string, idle = false): void {
    for (const [workId, work] of this.s.work) if (work.taskId === taskId) this.s.endWork(workId);
    if (idle) return;
    const key = `task:${taskId}`;
    this.s.focus.delete(key); this.s.lastOpened.delete(key); this.s.notices.delete(key);
    this.clearTaskTakeovers(taskId);
  }
}
