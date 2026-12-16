import type { Page } from 'playwright-core';
import { currentActor, LOCAL_UI_ACTOR, SYSTEM_ACTOR, runAs } from '../../audit/Actor.js';
import { redactUrl } from '../../audit/AuditLog.js';
import { hygieneSettings, type PageSummary, type ReadyWhenSpec } from '../../core/options.js';
import type { WaitSpec } from '../../core/ports.js';
import { activeTask, describeTab, matchesCloseFilter, partitionTabs, type CloseFilter } from '../../core/taskPorts.js';
import { errorPayload, usage, WaymarkError } from '../../errors.js';
import { checkProfile, DEFAULT_PROFILE } from '../../profiles.js';
import type { PageFrom, PageRef } from '../PageRef.js';
import { allocateTab, waitForAdoption } from '../hygiene/ProfileParking.js';
import { enforceProfileTabCap, findReusableTabForProfile } from '../hygiene/TabEvictor.js';
import { grepMatcher, message, waitPageClosed } from '../runtimeHelpers.js';
import { commitWithReadiness, gotoCommitWithReadiness, navOutcome, safePageTitle, type CommitNavOptions, type CommitNavResult, type NavOutcome } from './ReadinessWaiter.js';
import type { ResolvedPage, RuntimeState } from './RuntimeState.js';
import { refreshTabTitles } from './TabTitles.js';

const COMMIT_TIMEOUT_MS = 30_000;
/** What a navigation still gets to load after a long wait at the gate. */
const MIN_COMMIT_TIMEOUT_MS = 5_000;
/** The navigation never started: the caller retries, so the tab opened for it goes. */
const REFUSED: ReadonlySet<string> = new Set(['ENGINE_BUSY', 'BROWSER_RESUMING', 'PAUSED', 'TASK_STOPPED']);

export interface NavigateCallOptions {
  newTab?: boolean;
  profile?: string;
  reuseTab?: boolean;
  readyWhen?: ReadyWhenSpec;
  readinessMs?: number;
}

export class NavigationService {
  constructor(private readonly s: RuntimeState, private readonly lifecycle: {
    noteClosing(pageId: number, reason: any): void;
    closeReasonOf(actor: any): any;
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
      result.push({ id: tab.id, url: tab.url, title: tab.title, active: false, profile: tab.profile, ...(engine ? { engine } : {}), ...(tab.openedBy ? { openedBy: tab.openedBy } : {}) });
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

  async goto(page: Page, url: string, profile?: string, options: CommitNavOptions & { recheck?: () => void } = {}): Promise<CommitNavResult | undefined> {
    if (profile && /^https?:/i.test(url)) await this.s.ops.maybeAutoReuse?.(profile, url);
    const id = this.s.ids.get(page);
    const resolvedProfile = profile ?? (id !== undefined ? await this.s.profileOf(id) : DEFAULT_PROFILE);
    const commitMs = options.commitTimeoutMs ?? this.s.config.browser.navCommitTimeoutMs ?? COMMIT_TIMEOUT_MS;
    const load = (commitTimeoutMs: number) => this.s.navTracker.run(page, id, url, resolvedProfile, async () => {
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

  async newPage(url: string, profile = DEFAULT_PROFILE, claim?: (id: number) => Promise<void>, navOptions: { readyWhen?: ReadyWhenSpec; readinessMs?: number } = {}): Promise<PageSummary & NavOutcome> {
    const reserved = this.s.takeReservedPageId();
    // Cold engine spawns acquire their own LaunchGate slot in open(); only page navigation waits on navGate (#43).
    const open = async () => {
      const task = this.s.tasks?.get(currentActor()?.taskId ?? '');
      if (task && !activeTask(task)) throw new WaymarkError('TASK_STOPPED', 'This task ended while the tab waited to open.');
      return await this.createPage(url, profile, reserved, claim);
    };
    const tab = await open();
    const nav = await this.loadNewPage(tab.page, tab.id, url, profile, navOptions);
    const { page, id } = tab;
    this.s.activePage = id;
    const cap = hygieneSettings(this.s.config).maxTabsPerProfile;
    if (cap > 0) void enforceProfileTabCap(this.s, profile, cap, id, 'open_tab').catch(() => undefined);
    const engine = this.s.externalEngines.engineOf(page);
    const title = await safePageTitle(page, this.s.titles.get(id) ?? '');
    this.s.titles.set(id, title);
    this.s.ops.persistWorkspace();
    return { id, url: page.url(), title, active: this.s.activePage === id, ...(profile !== DEFAULT_PROFILE ? { profile } : {}), ...(engine ? { engine } : {}), ...(nav?.outcome === 'partial' ? navOutcome(nav) : {}) };
  }

  private async createPage(url: string, profile: string, reserved: number | undefined, claim?: (id: number) => Promise<void>): Promise<{ page: Page; id: number }> {
    const { page, id } = await allocateTab(this.s, profile, url, reserved);
    if (this.s.config.browser.automationViewport) await page.setViewportSize(this.s.config.browser.automationViewport);
    await claim?.(id);
    return { page, id };
  }

  private async loadNewPage(page: Page, id: number, url: string, profile: string, navOptions: { readyWhen?: ReadyWhenSpec; readinessMs?: number }): Promise<CommitNavResult | undefined> {
    try { return await this.goto(page, url, profile, { readyWhen: navOptions.readyWhen, readinessBudgetMs: navOptions.readinessMs }); }
    catch (error) {
      if (error instanceof WaymarkError && REFUSED.has(error.code)) {
        await runAs(SYSTEM_ACTOR, () => this.closeTab(id)).catch(() => undefined);
        throw error;
      }
      this.s.activePage = id;
      const ownership = this.s.tabOwnership.get(id);
      if (ownership) { ownership.error = 'NAVIGATION_FAILED'; this.s.onTaskTabChange?.(id, 'updated'); }
      const failure = this.s.navTracker.typedError(error, id, this.s.openFailed(id, error)) as WaymarkError;
      const proxy = await this.s.proxyDetails(id, url, error).catch(() => undefined);
      throw proxy ? new WaymarkError(failure.code, failure.message, { ...failure.data, ...proxy }) : failure;
    }
  }

  closeGuard(pageId: number): void {
    const actor = currentActor();
    if (actor?.source === 'local-ui') return;
    const opener = this.s.openers.get(pageId);
    const owns = !!opener && !!actor && opener.agent === actor.agent && actor.agent !== 'unknown' &&
      (opener.taskId ? opener.taskId === actor.taskId : !!opener.session && opener.session === actor.session);
    const closingOwnChallenge = owns && this.s.challengeOpen(pageId);
    this.s.writeGuard(pageId, closingOwnChallenge);
    if (closingOwnChallenge) this.s.assertNotPaused();
    else this.s.assertAllowed(pageId);
  }

  async closeTab(pageId: number, shouldClose?: () => boolean): Promise<{ closed: number }> {
    if (this.s.parked.has(pageId)) await waitForAdoption(this.s, pageId);
    const parked = this.s.parked.get(pageId);
    if (parked && !this.s.pages.has(pageId)) {
      if (shouldClose && !shouldClose()) return { closed: 0 };
      this.s.parked.delete(pageId);
      this.s.tabOwnership.delete(pageId);
      this.s.audit.record({ pageId, action: 'tabs.close', before: { url: parked.url, title: parked.title }, status: 'success' });
      this.s.ops.persistWorkspace();
      return { closed: pageId };
    }
    const closing = this.s.page(pageId);
    const before = await this.s.ops.pageState(closing);
    if (shouldClose && !shouldClose()) return { closed: 0 };
    this.lifecycle.noteClosing(pageId, this.lifecycle.closeReasonOf(currentActor()));
    try {
      if (this.s.pageCloser && !this.s.externalEngines.has(closing)) await this.s.pageCloser(closing);
      else await closing.close();
      if (!await waitPageClosed(closing, this.s.tabCloseWaitMs)) {
        throw new WaymarkError('TIMEOUT', `Tab ${pageId} did not close within ${this.s.tabCloseWaitMs / 1000} s; it is still open and still listed in tabs.`, { page: pageId, hint: `Try tabs {"action": "close", "page": ${pageId}} again, or close it in the Waymark window.` });
      }
    } catch (error) { this.s.pendingClose.delete(pageId); throw error; }
    this.s.ops.unregister(pageId);
    this.s.audit.record({ pageId, action: 'tabs.close', before, status: 'success' });
    return { closed: pageId };
  }

  async tabs(action: 'list' | 'new' | 'close' | 'active', pageRef?: PageRef, url?: string, options: { profile?: string; keepOnError?: boolean; filter?: CloseFilter; exceptPage?: number } = {}): Promise<unknown> {
    await this.s.ops.launch();
    const source = currentActor()?.source;
    if (action !== 'list' && source !== 'local-ui' && !(source === 'system' && action === 'active')) this.s.assertNotPaused();
    if (action !== 'list') await this.s.ambient.yield();
    const profile = options.profile === undefined ? undefined : checkProfile(this.s.config, options.profile);
    if (action === 'new') return await this.openTab(url, profile, options.keepOnError);
    if (action === 'active') return await this.activateTab(pageRef);
    if (action === 'close') return await this.closeTabsAction(pageRef, profile, options);
    const pages = (await this.listPages()).filter(page => profile === undefined || (page.profile ?? DEFAULT_PROFILE) === profile);
    this.s.audit.record({ action: 'tabs.list', status: 'info', detail: { count: pages.length, ...(profile ? { profile } : {}) } });
    return pages;
  }

  private async openTab(url: string | undefined, profile: string | undefined, keepOnError?: boolean) {
    const actor = currentActor();
    let created: PageSummary & NavOutcome;
    try {
      created = await this.newPage(url ?? 'about:blank', profile, async id => {
        this.s.ownTab(id, actor);
        if (actor) actor.pageUsed = id;
        this.lifecycle.rememberOpened(id, actor);
        const key = this.s.keyOf(actor);
        if (key) this.s.focus.set(key, id);
        try { await this.s.tabOpenedHook?.(id, actor, this.s.page(id)); } catch { /* badge only */ }
      });
    } catch (error) {
      const payload = errorPayload(error);
      if (typeof payload.page !== 'number' || !actor?.taskId) throw error;
      const id = payload.page;
      if (keepOnError || !this.s.alive(id)) throw error;
      await this.closeTab(id);
      return { ok: false, closed: true, error: payload.error.replace(' The tab stays open on the browser\'s error page.', ''), code: payload.code, page: id };
    }
    const event = this.s.audit.record({ pageId: created.id, action: 'tabs.new', target: { url }, after: { url: created.url, title: created.title }, status: 'success' });
    if (created.url && !created.url.startsWith('about:blank')) void this.s.capturePage(this.s.page(created.id), event);
    const opened = { ...created, openedBy: actor ? { agent: actor.agent, session: actor.session, window: actor.window } : undefined };
    if (actor?.taskId) {
      const challenge = url && created.outcome !== 'partial' ? await this.s.settledHook(created.id) : undefined;
      return { ...describeTab(opened, this.s.tabOwnership.get(created.id), this.s.tasks), challenge };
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
    await (this.s.externalEngines.has(page) ? this.s.pageActivator?.(page).catch(() => undefined) : this.s.pageActivator?.(page));
    this.s.activePage = pageId;
    this.s.audit.record({ pageId, action: 'tabs.active', status: 'success' });
    return { pageId };
  }

  private async closeTabsAction(pageRef: PageRef | undefined, profile: string | undefined, options: { filter?: CloseFilter; exceptPage?: number }) {
    if (options.filter) {
      const { filter, exceptPage } = options;
      const closed: number[] = [], errors: Array<Record<string, unknown>> = [];
      const caller = currentActor();
      for (const [id, page] of this.s.pages) {
        if (id === exceptPage || page.isClosed() || profile && (this.s.pageProfiles.get(id) ?? DEFAULT_PROFILE) !== profile) continue;
        if (!matchesCloseFilter(this.s.tabOwnership.get(id) ?? { lastUsed: this.s.observedAt.get(id) ?? Date.now() }, caller?.taskId, filter)) continue;
        try { this.closeGuard(id); await this.closeTab(id); closed.push(id); }
        catch (error) { errors.push({ page: id, ...errorPayload(error) }); }
      }
      return { closed, errors };
    }
    if (pageRef === undefined || pageRef === 0) throw usage('page is required for tabs.close, e.g. {"action": "close", "page": 3}', { action: 'close', page: 3 });
    const pageId = (await this.s.ops.resolvePage(pageRef, 'write')).id;
    this.closeGuard(pageId);
    return await this.closeTab(pageId);
  }

  async navigateAction(pageRef: PageRef | undefined, action: 'url' | 'back' | 'forward' | 'reload', url?: string, options: NavigateCallOptions = {}): Promise<unknown> {
    if (action === 'url' && !url) throw usage('url is required: navigate {"url": "https://example.com"}', { url: 'https://example.com' });
    this.s.health?.assertEngineReady('navigate');
    const target = await this.resolveNavigationTarget(pageRef, action, url, options);
    try { return await this.navigateTab(target, action, url, options); }
    finally { this.s.reusing.delete(target.id); }
  }

  private async navigateTab(target: ResolvedPage, action: 'url' | 'back' | 'forward' | 'reload', url: string | undefined, options: NavigateCallOptions): Promise<unknown> {
    const pageId = target.id;
    const targetProfile = await this.s.profileOf(pageId);
    this.s.agentPage = pageId;
    const page = this.s.page(pageId);
    const before = await this.s.ops.pageState(page);
    const start = Date.now(), epoch = this.s.disconnects;
    let shownLines: number | undefined;
    await this.s.claim(pageId, true);
    this.s.audit.record({ pageId, action: 'navigate', target: { action, url }, before, status: 'started' });
    try {
      const recheck = () => { this.s.writeGuard(pageId); this.s.assertAllowed(pageId); };
      const navResult = action === 'url'
        ? await this.goto(page, url!, targetProfile, { readyWhen: options.readyWhen, readinessBudgetMs: options.readinessMs, recheck })
        : await this.step(page, action, targetProfile, options, recheck);
      const partial = navResult?.outcome === 'partial';
      if (!partial && !navResult?.matchedReadyWhen && this.s.config.browser.settleMs > 0) await page.waitForTimeout(this.s.config.browser.settleMs);
      this.s.ops.markNavigated(pageId, page.url());
      this.s.refs.delete(pageId); this.s.refFrames.delete(pageId); this.s.frameSeq.delete(pageId);
      this.s.fresh.delete(pageId); this.s.pinnedPages.delete(pageId);
      shownLines = 2;
      const after = { url: page.url(), title: await safePageTitle(page, this.s.titles.get(pageId) ?? '') };
      this.s.titles.set(pageId, after.title);
      const outcome = navResult ? { committed: true as const, ...navOutcome(navResult) } : {};
      const navDetail = action === 'url' ? this.s.navTracker.detailFor(pageId) : undefined;
      const detail = navDetail || partial ? { ...navDetail, ...(partial ? outcome : {}) } : undefined;
      const event = this.s.audit.record({ pageId, action: 'navigate', target: { action, url }, before, after, durationMs: Date.now() - start, status: 'success', detail });
      this.s.ops.persistWorkspace();
      await this.s.capturePage(page, event);
      // A page still loading is not judged yet: no solver starts on it, and the next read looks again.
      return { pageId, ...this.s.echo(target), ...after, ...outcome, traceId: event.id, challenge: partial ? null : await this.s.settledHook(pageId) };
    } catch (raw) {
      if (raw instanceof WaymarkError && REFUSED.has(raw.code)) {
        if (target.from === 'new-tab') await runAs(SYSTEM_ACTOR, () => this.closeTab(pageId)).catch(() => undefined);
        throw raw;
      }
      const error = this.s.unlessDisconnected(raw, epoch, pageId);
      const failed = this.s.audit.record({ pageId, action: 'navigate', target: { action, url }, before, durationMs: Date.now() - start, status: 'failure', error: message(error), detail: action === 'url' ? this.s.navTracker.detailFor(pageId) : undefined });
      if (raw === error) await this.s.capturePage(page, failed);
      const opened = target.from === 'new-tab' && action === 'url' && raw === error ? this.s.openFailed(pageId, raw) : undefined;
      const failure = raw === error ? this.s.navTracker.typedError(raw, pageId, opened) : error;
      const proxy = raw === error ? await this.s.proxyDetails(pageId, url, raw).catch(() => undefined) : undefined;
      if (proxy) throw new WaymarkError(failure instanceof WaymarkError ? failure.code : 'NAVIGATION_FAILED', message(failure), { ...(failure instanceof WaymarkError ? failure.data : { page: pageId }), ...proxy });
      throw failure;
    } finally { this.s.release(pageId, shownLines); }
  }

  /** Back, forward and reload, under the same gate and readiness budget as an address. */
  private step(page: Page, action: 'back' | 'forward' | 'reload', profile: string, options: NavigateCallOptions, recheck: () => void): Promise<CommitNavResult> {
    return this.s.navGate.run(this.gateBucket(profile), () => {
      recheck();
      return commitWithReadiness(page, wait => action === 'back' ? page.goBack(wait) : action === 'forward' ? page.goForward(wait) : page.reload(wait), {
        commitTimeoutMs: this.s.config.browser.navCommitTimeoutMs, readinessBudgetMs: options.readinessMs ?? this.s.config.browser.navReadinessMs, readyWhen: options.readyWhen,
      });
    });
  }

  private async resolveNavigationTarget(pageRef: PageRef | undefined, action: 'url' | 'back' | 'forward' | 'reload', url?: string, options: NavigateCallOptions = {}): Promise<ResolvedPage> {
    const profile = options.profile === undefined ? undefined : checkProfile(this.s.config, options.profile);
    if (options.reuseTab && !options.newTab && pageRef === undefined && action === 'url') {
      await this.s.ops.launch();
      this.s.assertNotPaused();
      const targetProfile = profile ?? DEFAULT_PROFILE;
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
        const key = this.s.keyOf(currentActor()), focus = key ? this.s.focus.get(key) : undefined;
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
    if (profileNote) target.note = profileNote;
    const key = this.s.keyOf(currentActor());
    if (key) this.s.focus.set(key, target.id);
    this.s.assertAllowed(target.id);
    return target;
  }

  async wait(pageRef: PageRef | undefined, spec: WaitSpec): Promise<{ matched: boolean; page: number; pageFrom?: PageFrom; waitedMs: number; url: string; title: string }> {
    const target = await this.s.ops.enter(pageRef, 'read');
    const started = Date.now(), timeout = spec.timeout ?? 10000;
    const matched = await this.waitOn(target.id, async page => {
      if (spec.kind === 'time') { await page.waitForTimeout(Math.min(Number(spec.value), spec.timeout ?? 30000)); return true; }
      if (spec.kind === 'selector') return await page.waitForSelector(String(spec.value), { timeout }).then(() => true, () => false);
      if (spec.kind === 'url') {
        const match = grepMatcher(String(spec.value));
        return match(page.url()) || await page.waitForURL(url => match(url.href), { timeout, waitUntil: 'commit' }).then(() => true, () => false);
      }
      return await page.getByText(String(spec.value)).first().waitFor({ timeout, state: spec.kind === 'noText' ? 'hidden' : 'visible' }).then(() => true, () => false);
    });
    const page = this.s.page(target.id);
    const state = await this.s.ops.pageState(page).catch(() => ({ url: page.url(), title: '' }));
    if (spec.kind !== 'time') this.s.audit.record({ pageId: target.id, action: 'wait', target: { for: spec.kind, value: spec.kind === 'url' ? redactUrl(String(spec.value)) : String(spec.value).slice(0, 200) }, status: matched ? 'success' : 'failure', detail: { matched } });
    return { matched, ...this.s.echo(target), waitedMs: Date.now() - started, ...state };
  }

  async waitOn<T>(pageId: number, work: (page: Page) => Promise<T>): Promise<T> {
    await this.s.ops.launch();
    await this.s.ambient.yield();
    this.s.waiting.add(pageId);
    try { return await work(this.s.page(pageId)); }
    finally { this.s.waiting.delete(pageId); this.s.observedAt.set(pageId, Date.now()); }
  }

  async taskTabs(taskId?: string, profile?: string, mine?: boolean, options: { cachedTitles?: boolean } = {}) {
    await this.s.ops.launch().catch(error => { if (!this.s.connectionFailed) throw error; });
    const pages = this.s.connectionFailed
      ? [...this.s.pages].map(([id, page]) => ({ id, url: page.url(), title: this.s.titles.get(id) ?? '', active: id === this.s.activePage, profile: this.s.pageProfiles.get(id) }))
      : await this.listPages(Boolean(options.cachedTitles));
    const sections = partitionTabs(pages.filter(page => profile === undefined || (page.profile ?? DEFAULT_PROFILE) === profile)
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

  setTabTakeover(pageId: number, held: boolean): boolean {
    const taskId = this.s.tabOwnership.get(pageId)?.taskId, task = taskId ? this.s.tasks?.get(taskId) : undefined;
    if (!this.s.alive(pageId) || !task || !activeTask(task)) return false;
    if (held) { this.s.tabTakeovers.add(pageId); for (const [k, ev] of this.s.work) if (ev.tabId === pageId) this.s.endWork(k); }
    else this.s.tabTakeovers.delete(pageId);
    this.s.onTakeover?.();
    return true;
  }

  clearTaskTakeovers(taskId: string): void {
    let changed = this.s.takeover.delete(taskId);
    for (const [id, tab] of this.s.tabOwnership) if (tab.taskId === taskId) changed = this.s.tabTakeovers.delete(id) || changed;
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

  async watchTask(taskId: string, page?: number): Promise<number | undefined> {
    const latest = page ?? this.s.tasks?.page(taskId);
    const id = latest !== undefined && this.s.alive(latest) ? latest
      : [...this.s.tabOwnership].filter(([tid, entry]) => entry.taskId === taskId && this.s.alive(tid)).sort((a, b) => b[1].lastUsed - a[1].lastUsed)[0]?.[0];
    if (id !== undefined) await runAs({ ...SYSTEM_ACTOR }, () => this.tabs('active', id));
    return id;
  }

  async tidyTask(taskId: string): Promise<number[]> {
    const closed: number[] = [], tabs = [...this.s.tabOwnership].filter(([, entry]) => entry.taskId === taskId), held = this.s.takeover.has(taskId);
    const protectedTabs = new Set(tabs.filter(([id]) => held || this.s.tabTakeovers.has(id) || this.s.humanHelp?.pending(id)).map(([id]) => id));
    for (const [id, parked] of [...this.s.parked]) {
      if (parked.ownership?.taskId !== taskId) continue;
      if (!held && !parked.ownership.touched && parked.ownership.groupId) {
        this.s.parked.delete(id);
        closed.push(id);
      } else if (parked.ownership.groupId) {
        delete parked.ownership.groupId;
      }
    }
    for (const [id, entry] of tabs) {
      if (!this.s.alive(id)) continue;
      const shouldClose = () => this.s.tabOwnership.get(id) === entry && !!entry.groupId && !entry.touched && !protectedTabs.has(id) && !this.s.tabTakeovers.has(id) && !this.s.humanHelp?.pending(id) && !this.s.held(id);
      try { if (shouldClose() && (await runAs(SYSTEM_ACTOR, () => this.closeTab(id, shouldClose))).closed) { closed.push(id); continue; } }
      catch (error) { this.s.audit.record({ pageId: id, action: 'task.tidy', status: 'warning', error: message(error), detail: { taskId } }); }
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
