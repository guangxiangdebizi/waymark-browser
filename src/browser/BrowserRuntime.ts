import { dirname, resolve } from 'node:path';
import type { Page } from 'playwright-core';
import { currentActor, type Actor } from '../audit/Actor.js';
import type { AuditLog } from '../audit/AuditLog.js';
import type { CapabilityRegistry } from '../capabilities/CapabilityRegistry.js';
import type { ClipboardCapability } from '../capabilities/ClipboardProvider.js';
import { CAPABILITY_SLOTS, fitsSlot, type CapabilitySlot } from '../capabilities/slots.js';
import { hygieneSettings, type AppConfig, type ChallengeSummary, type IdlePlanner, type KeyboardActor, type PacingModel, type PointerActor } from '../core/options.js';
import { fromRoot } from '../core/paths.js';
import { settingsProvenance } from '../core/settingsProvenance.js';
import type { WaitSpec } from '../core/ports.js';
import { taskDefaults, type CloseFilter, type HumanHelpPort, type TaskStorePort } from '../core/taskPorts.js';
import { UiConfigStore } from '../core/uiConfig.js';
import { redactUrl } from '../audit/AuditLog.js';
import { parkNamedProfile, updateProfile } from './session/ProfileUpdate.js';
import type { AgentPointerPosition } from './AgentPointer.js';
import type { AuthCheckInput } from './AuthProbe.js';
import { runBatch, type BatchStep } from './Batch.js';
import type { CookieRecord } from './Cookies.js';
import { executeScriptCommand, type ManageScriptsInput } from './DeclarativeScripts.js';
import type { DownloadRecord, DownloadStore } from './Downloads.js';
import type { PdfOptions } from './media/Pdf.js';
import { imageSize } from './media/imageSize.js';
import { countProfileTabs, ProfileReport } from './network/ProfileReport.js';
import type { CloseReason, Notice, PageRef } from './PageRef.js';
import type { TargetQuery } from './perception/isolatedTarget.js';
import { checkDrag, checkRefs, grepMatcher, matchesSite, readNote, snapshotNote } from './runtimeHelpers.js';
import { onShellTabEnd } from './TabEvents.js';
import { ActionRunner } from './actions/ActionRunner.js';
import { CookieAuthService, type CookieActionOptions } from './auth/CookieAuthService.js';
import { RuntimePerception } from './perception/RuntimePerception.js';
import { TypedReader, type TypedReadOptions } from './perception/TypedRead.js';
import { ConnectionManager } from './session/ConnectionManager.js';
import { LifecycleController, type LivenessSnapshot, type ReadinessSnapshot } from './session/LifecycleState.js';
import { NavigationService, type NavigateCallOptions } from './session/NavigationService.js';
import { PageResolver } from './session/PageResolver.js';
import { buildHealthReport, type HealthReport } from './hygiene/healthReport.js';
import { unparkFor } from './hygiene/ProfileParking.js';
import { ResourceReconciler, type ReconcileTrigger } from './hygiene/ResourceReconciler.js';
import { SelfHealthMonitor } from './hygiene/SelfHealthMonitor.js';
import { ShardCoordinator, type ShardCallOptions } from './shard/ShardCoordinator.js';
import type { ShardMethod } from './shard/ShardProtocol.js';
import { createWorkerPort } from './shard/workerPort.js';
import { CONNECTION_LOST, RuntimeState, type ActInput, type FrameInfo, type InputMeter, type ResolvedPage, type RuntimeDriver, type ViewportPoint, type WorkEvent } from './session/RuntimeState.js';

export { checkDrag, checkRefs, CONNECTION_LOST, grepMatcher, imageSize, matchesSite, readNote, snapshotNote };
export type { ActInput, FrameInfo, InputMeter, ResolvedPage, RuntimeDriver, ViewportPoint, WorkEvent };

export class BrowserRuntime {
  private readonly s: RuntimeState;
  private readonly lifecycle: TabLifecycleRef;
  private readonly conn: ConnectionManager;
  private readonly resolver: PageResolver;
  private readonly nav: NavigationService;
  private readonly perception: RuntimePerception;
  private readonly actions: ActionRunner;
  private readonly auth: CookieAuthService;
  private readonly reader: TypedReader;
  private readonly monitor: SelfHealthMonitor;
  private readonly reconciler: ResourceReconciler;
  private readonly shard: ShardCoordinator;
  readonly lifecycleState: LifecycleController;

  constructor(config: AppConfig, audit: AuditLog, capabilities: CapabilityRegistry, driver?: RuntimeDriver) {
    this.s = new RuntimeState(config, audit, capabilities, driver);
    const hygiene = hygieneSettings(config);
    this.monitor = this.s.health = new SelfHealthMonitor(hygiene, driver?.appMetrics ? () => driver.appMetrics!() : undefined);
    this.monitor.bindNavigationCounts(() => ({ inFlight: this.s.navGate.inFlight, queued: this.s.navGate.waiting }));
    this.monitor.start();
    this.shard = new ShardCoordinator(this.s, this.monitor);
    this.reconciler = new ResourceReconciler(this.s, this.monitor, hygiene);
    if (this.shard.isEnabled()) this.s.shards = this.reconciler.shards = this.shard;
    this.reconciler.start();
    this.lifecycle = new TabLifecycle(this.s);
    this.conn = new ConnectionManager(this.s);
    this.resolver = new PageResolver(this.s);
    this.nav = new NavigationService(this.s, this.lifecycle);
    this.perception = new RuntimePerception(this.s);
    this.actions = new ActionRunner(this.s);
    this.auth = new CookieAuthService(this.s);
    this.reader = new TypedReader(this.s, { perception: this.perception, navigate: (ref, url, o) => this.nav.navigateAction(ref, 'url', url, o), slot: slot => this.slotProvider(slot) });
    this.lifecycleState = new LifecycleController(this.s, {
      resetNetworkSessions: mode => driver?.resetNetworkSessions?.(mode) ?? Promise.resolve(),
      verifyAndReconnectCdp: () => this.conn.verifyAndReconnectCdp(),
      awake: () => this.monitor.resetLag(),
      drainQueuedNavigations: err => this.s.navGate.drainQueued(err),
    });
    this.s.lifecycleCheck = intent => this.lifecycleState.assertOperational(intent);
    this.lifecycleState.startNetworkWatch();
    this.wireProfileReport(config);
    this.wireOps();
    this.s.stopShellEvents = onShellTabEnd(event => this.lifecycle.shellTabEnded(event));
  }

  private wireProfileReport(config: AppConfig): void {
    (this.s as unknown as { profileReport: ProfileReport }).profileReport = new ProfileReport(config, {
      counts: async () => this.shard.counts(await countProfileTabs(this.s.pages, id => this.s.profileOf(id)))
    });
  }

  private wireOps(): void {
    this.s.ops = {
      launch: () => this.launch(),
      contextFor: p => this.conn.contextFor(p),
      connectionLost: (c, b) => this.conn.connectionLost(c, b),
      persistWorkspace: () => this.lifecycle.persistWorkspace(),
      persistWorkspaceNow: () => this.lifecycle.persistWorkspaceNow(),
      restoreWorkspaceOnLaunch: () => this.lifecycle.restoreWorkspaceOnLaunch(),
      materializeLazyTab: (id, intent) => this.lifecycle.materializeLazyTab(id, intent),
      fitViewport: page => this.lifecycle.fitViewport(page),
      register: (page, keep) => this.lifecycle.register(page, keep),
      unregister: (id, reason) => this.lifecycle.unregister(id, reason),
      pageCrashed: id => this.lifecycle.pageCrashed(id),
      listPages: () => this.nav.listPages(),
      enter: (r, i, o) => this.resolver.enter(r, i, o),
      resolvePage: (r, i, o) => this.resolver.resolvePage(r, i, o),
      missingPage: id => this.resolver.missingPage(id),
      openForCaller: (via, p) => this.resolver.openForCaller(via, p),
      goto: (page, url, profile, options) => this.nav.goto(page, url, profile, options),
      newPage: (url, p, claim, navOptions) => this.nav.newPage(url, p, claim, navOptions),
      closeTab: (id, sc) => this.nav.closeTab(id, sc),
      tabs: (a, r, u, o) => this.nav.tabs(a, r, u, o),
      markNavigated: (id, url) => this.perception.markNavigated(id, url),
      pageState: page => this.perception.pageState(page),
      liveLocator: (id, ref) => this.perception.liveLocator(id, ref),
      locator: (id, ref) => this.perception.locator(id, ref),
      capture: (id, page, u) => this.perception.capture(id, page, u),
      changes: (id, page, p, b, bu) => this.perception.changes(id, page, p, b, bu),
      basisFor: input => this.perception.basisFor(input),
      staleRef: (id, ref, gone) => this.perception.staleRef(id, ref, gone),
      maybeAutoReuse: (p, u) => this.auth.maybeAutoReuse(p, u),
      unpark: id => unparkFor(this.s, id)
    };
  }

  get audit(): AuditLog { return this.s.audit; }
  get capabilities(): CapabilityRegistry { return this.s.capabilities; }
  get tasks(): TaskStorePort | undefined { return this.s.tasks; }
  set tasks(value: TaskStorePort | undefined) { this.s.tasks = value; }
  get humanHelp(): HumanHelpPort | undefined { return this.s.humanHelp; }
  set humanHelp(value: HumanHelpPort | undefined) { this.s.humanHelp = value; }
  get tabOwnership() { return this.s.tabOwnership; }
  get taskSettings() { return this.s.config.taskSettings ?? taskDefaults; }
  get refs() { return this.s.refs; }
  get snapshotHashes() { return this.s.snapshotHashes; }
  get notices() { return this.s.notices; }
  get idleNotices() { return this.s.idleNotices; }
  get work() { return this.s.work; }
  get fittedPages() { return this.s.fittedPages; }
  get tombstones() { return this.s.tombstones; }

  get downloads(): DownloadStore { return this.s.downloads; }
  get tabCloseWaitMs(): number { return this.s.tabCloseWaitMs; }
  set tabCloseWaitMs(ms: number) { this.s.tabCloseWaitMs = ms; }
  get onTaskTabChange() { return this.s.onTaskTabChange; }
  set onTaskTabChange(fn) { this.s.onTaskTabChange = fn; }
  get onWork() { return this.s.onWork; }
  set onWork(fn) { this.s.onWork = fn; }
  get onStatus() { return this.s.onStatus; }
  set onStatus(fn) { this.s.onStatus = fn; }
  get onTakeover() { return this.s.onTakeover; }
  set onTakeover(fn) { this.s.onTakeover = fn; }

  isDegraded(): boolean { return Boolean(this.s.connectionFailed) || this.lifecycleState.state === 'degraded'; }
  liveness(): LivenessSnapshot { return this.lifecycleState.liveness(); }
  readiness(): ReadinessSnapshot { return this.lifecycleState.readiness(); }
  onSystemSuspend(reason?: string): void { this.lifecycleState.handleSuspend(reason); }
  onSystemResume(reason?: string): Promise<void> { return this.lifecycleState.handleResume(reason); }
  onNetworkChanged(prev?: string, next?: string): Promise<void> { return this.lifecycleState.handleNetworkChange(prev, next); }
  getUiConfigStore(): UiConfigStore {
    this.s.uiConfigStore ??= new UiConfigStore(this.s.config.settingsFile ? fromRoot(this.s.config.settingsFile) : resolve(dirname(this.s.audit.root), 'settings.json'));
    return this.s.uiConfigStore;
  }
  setUiConfigStore(store: UiConfigStore): void { this.s.uiConfigStore = store; }
  externalEngine(page: Page) { return this.s.externalEngines.engineOf(page); }
  livePage(id: number) { return this.s.page(id); }
  bindMirror(id: number, shell: number) { this.s.shellIds.set(id, shell); }
  loginMirror(id: number, shell: number) {
    const page = this.s.pages.get(id);
    if (!page || this.s.shellIds.get(id) !== shell || this.s.ids.get(page) !== id) return;
    const binding = this.s.externalEngines.loginBinding(page);
    if (binding && !this.s.updatingProfiles.has(binding.profile)) return binding;
  }
  shellTabOf(pageId: number): number | undefined { return this.s.shellIds.get(pageId); }
  pageLocation(pageId: number): { origin?: string; title?: string } {
    let origin: string | undefined;
    try { const url = new URL(this.s.pages.get(pageId)?.url() ?? ''); if (url.protocol === 'http:' || url.protocol === 'https:') origin = url.origin; } catch { /* empty */ }
    return { origin, title: this.s.titles.get(pageId) };
  }
  markUserTab(shellId: number, detach = false, selected = false): void { this.nav.markUserTab(shellId, detach, selected); }
  setTaskTakeover(taskId: string, held: boolean): boolean { return this.nav.setTaskTakeover(taskId, held); }
  isTaskTakenOver(taskId: string): boolean { return this.s.takeover.has(taskId); }
  setTabTakeover(pageId: number, held: boolean): boolean { return this.nav.setTabTakeover(pageId, held); }
  isTabTakenOver(pageId: number): boolean { return this.s.tabTakeovers.has(pageId); }
  clearTaskTakeovers(taskId: string): void { this.nav.clearTaskTakeovers(taskId); }
  assertTaskTabWrite(id: number): void { this.s.writeGuard(id); this.s.assertNotPaused(); }
  setGroupMembership(page: PageRef | undefined, taskId: string, groupId?: string) { return this.nav.setGroupMembership(page, taskId, groupId); }
  watchTask(taskId: string, page?: number) { return this.nav.watchTask(taskId, page); }
  tidyTask(taskId: string) { return this.nav.tidyTask(taskId); }
  releaseTask(taskId: string, idle = false): void { this.nav.releaseTask(taskId, idle); }
  taskTabs(taskId?: string, profile?: string, mine?: boolean, options?: { cachedTitles?: boolean }) { return this.nav.taskTabs(taskId, profile, mine, options); }
  setTabOpenedHook(hook: (pageId: number, actor: Actor | undefined, page: Page) => void | Promise<void>): void { this.s.tabOpenedHook = hook; }
  openerOf(pageId: number): Actor | undefined { return this.s.openers.get(pageId); }
  screenshot(pageRef: PageRef | undefined, options: { fullPage?: boolean; format?: 'png' | 'jpeg'; inline?: boolean; maxWidth?: number } = {}) { return this.via('screenshot', pageRef, [pageRef, options], () => this.perception.screenshot(pageRef, options)); }
  download(pageRef: PageRef | undefined, input: { url?: string; ref?: string; maxBytes?: number; timeoutMs?: number; inline?: boolean } & TargetQuery & { find?: TargetQuery }): Promise<DownloadRecord & { base64?: string; pageUrl: string; page: number; pageFrom?: any }> { return this.auth.download(pageRef, input); }
  listDownloads(): DownloadRecord[] { this.s.assertNotPaused(); return this.s.downloads.list(); }
  async readDownload(id: string, offset?: number, length?: number) { this.s.assertNotPaused(); return await this.s.downloads.read(id, offset, length); }
  deleteDownload(id: string): { deleted: string } { this.s.assertNotPaused(); const res = this.s.downloads.remove(id); this.s.audit.record({ action: 'download.delete', status: 'success', detail: { id } }); return res; }
  evaluate(pageRef: PageRef | undefined, expression: string, options: { timeoutMs?: number; maxChars?: number } = {}) {
    const local = () => (this.perception ?? new RuntimePerception(this as unknown as RuntimeState)).evaluate(pageRef, expression, options);
    return this.shard?.isEnabled() ? this.via('evaluate', pageRef, [pageRef, expression, options], local) : local();
  }
  waitOn<T>(pageId: number, work: (page: Page) => Promise<T>): Promise<T> { return this.nav.waitOn(pageId, work); }
  wait(pageRef: PageRef | undefined, spec: WaitSpec) { return this.via('wait', pageRef, [pageRef, spec], () => this.nav.wait(pageRef, spec)); }
  resolvePage(pageRef: PageRef | undefined, intent: 'read' | 'write' | 'navigate', options: { url?: string } = {}) { return this.resolver.resolvePage(pageRef, intent, options); }
  noteClosing(pageId: number, reason: CloseReason, options: { override?: boolean } = {}): void { this.lifecycle.noteClosing(pageId, reason, options); }
  takeNotices(actor: Actor | undefined): Notice[] { return this.lifecycle.takeNotices(actor); }
  setPageHooks(hooks: { factory?: (url: string, profile?: string) => Promise<Page>; navigate?: (page: Page, url: string) => Promise<boolean>; activate?: (page: Page) => Promise<void>; close?: (page: Page) => Promise<void>; filter?: (page: Page) => boolean; canClaimPopup?: (page: Page, source: Page) => Promise<boolean> }): void {
    this.s.pageFactory = hooks.factory; this.s.handleNavigation = hooks.navigate; this.s.pageActivator = hooks.activate; this.s.pageCloser = hooks.close; this.s.canClaimPopup = hooks.canClaimPopup; if (hooks.filter) this.s.pageFilter = hooks.filter;
  }
  setAutomationGuard(guard: (pageId: number) => void): void { this.s.guard = guard; }
  setSettledHook(hook: (pageId: number) => Promise<unknown>): void { this.s.settledHook = hook; }
  setRecheckHook(recheck: (pageId: number) => Promise<ChallengeSummary | undefined>, open: (pageId: number) => boolean): void { this.s.recheckHook = recheck; this.s.challengeOpen = open; }
  setChallengeCloseHook(cancel: (pageId: number) => void): void { this.s.cancelChallengeOnClose = cancel; }
  async launch(): Promise<void> {
    await this.conn.launch();
    if (this.lifecycleState.state === 'starting') this.lifecycleState.markRunning();
  }
  resolveExecutable() { return this.s.resolveExecutable(); }
  profileOf(pageId: number) { return this.s.profileOf(pageId); }
  async reconfigureProfile(name: string, patch: unknown) {
    await this.launch();
    return updateProfile(this.s, name, patch);
  }
  async profiles(only?: string) { await this.launch(); return this.s.profileReport.list(only); }
  async parkProfile(name: string) { await this.launch(); return parkNamedProfile(this.s, name); }
  /** Which settings files were read and which one profile changes write (issue #55): paths and names, never values. */
  settingsProvenance() { return settingsProvenance(this.s.config); }
  /** Issue #11: self-health for GET /api/health (process census, lag, DevTools round trips, open latency, shards). */
  async health(): Promise<HealthReport> {
    return buildHealthReport({ degraded: this.isDegraded(), busy: this.busyCount(), livePages: this.pageCount() + this.shard.table.tabs.size, monitor: this.monitor, census: await this.reconciler.census(), shards: this.shard.health(), reconciler: this.reconciler.stats });
  }
  reconcile(trigger: ReconcileTrigger = 'on-demand') { return this.reconciler.reconcile(trigger); }
  get selfHealth(): SelfHealthMonitor { return this.monitor; }
  get engineShards(): ShardCoordinator { return this.shard; }
  workerPort() { return createWorkerPort(this.s); }
  batch(input: { page?: PageRef; steps: BatchStep[]; stopOnFailure?: boolean; budgetMs?: number }) { return this.via('batch', input.page, [input], () => runBatch(this, input), { write: true }); }
  manageScripts(input: ManageScriptsInput) { return executeScriptCommand(this.s.scriptsStore, this.s.audit, this, input); }
  targetIdOf(page: Page) { return this.s.targetIdOf(page); }
  async close(): Promise<void> {
    this.lifecycleState.stop();
    this.reconciler.stop();
    await this.conn.close();
    await this.s.audit.flush();
  }
  cookieSources() { return this.auth.sources(); }
  cookies(action: 'export' | 'import' | 'sources', options: CookieActionOptions = {}) { return action === 'sources' ? this.auth.cookies(action, options) : this.viaProfile('cookies', options.profile, [action, options], () => this.auth.cookies(action, options)); }
  authStatus(input: AuthCheckInput & { profile?: string } = {}) { return this.viaProfile('authStatus', input.profile, [input], () => this.auth.authStatus(input)); }
  tabs(action: 'list' | 'new' | 'close' | 'active', pageRef?: PageRef, url?: string, options: { profile?: string; keepOnError?: boolean; filter?: CloseFilter; exceptPage?: number } = {}): Promise<unknown> {
    // The list must always answer, and a tab can always be closed.
    if (action === 'new' || action === 'active') this.lifecycleState.assertOperational('navigate');
    const local = () => this.nav.tabs(action, pageRef, url, options);
    if (!this.shard.isEnabled()) return action === 'new' ? this.opening(local) : local();
    if (action === 'list') return local();
    if (action === 'new') return this.opening(() => this.viaProfile('openTab', options.profile, [url, options], local, { reserve: true, open: true }));
    if (action === 'close' && options.filter) return this.closeEverywhere(local, [action, pageRef, url, options]);
    return this.via('tabs', pageRef, [action, pageRef, url, options], local, { write: true });
  }
  navigateAction(pageRef: PageRef | undefined, action: 'url' | 'back' | 'forward' | 'reload', url?: string, options: NavigateCallOptions = {}) {
    this.lifecycleState.assertOperational('navigate');
    this.monitor.assertEngineReady('navigate');
    const local = () => this.nav.navigateAction(pageRef, action, url, options);
    const opens = Boolean(options.newTab || (!options.reuseTab && options.profile !== undefined && pageRef === undefined));
    if (!this.shard.isEnabled()) return opens ? this.opening(local) : local();
    const args = [pageRef, action, url, options];
    if (opens) return this.opening(() => this.viaProfile('navigateAction', options.profile, args, local, { reserve: true, open: true, write: true }));
    if (options.reuseTab && options.profile !== undefined && pageRef === undefined) return this.viaProfile('navigateAction', options.profile, args, local, { reserve: true, write: true });
    return this.via('navigateAction', pageRef, args, local, { write: true, reserve: pageRef === undefined });
  }
  snapshot(pageRef: PageRef | undefined, options: { mode?: 'full' | 'interactive'; depth?: number; since?: string } = {}) { this.lifecycleState.assertOperational('read'); this.monitor.assertEngineReady('read'); return this.via('snapshot', pageRef, [pageRef, options], () => this.perception.snapshot(pageRef, options)); }
  grepSource(pageRef: PageRef | undefined, over: 'ax' | 'content') { return this.via('grepSource', pageRef, [pageRef, over], () => this.perception.grepSource(pageRef, over)); }
  upload(pageRef: PageRef | undefined, ref: string | undefined, files: string[], target?: Partial<TargetQuery> & { find?: TargetQuery; target?: TargetQuery }) {
    this.lifecycleState.assertOperational('write');
    return this.via('upload', pageRef, [pageRef, ref, files, target], () => this.auth.upload(pageRef, ref, files, target), { write: true });
  }
  diff(pageRef: PageRef | undefined) { return this.via('diff', pageRef, [pageRef], () => this.perception.diff(pageRef)); }
  pdf(pageRef: PageRef | undefined, options: PdfOptions) { return this.via('pdf', pageRef, [pageRef, options], () => this.perception.pdf(pageRef, options)); }
  /** Read page text with a typed outcome and the next read's cadence (#13); with options.url, open that address first. */
  read(pageRef: PageRef | undefined, limit?: number, format: 'text' | 'markdown' | 'html' = 'text', options: TypedReadOptions = {}) {
    this.lifecycleState.assertOperational(options.url ? 'navigate' : 'read');
    this.monitor.assertEngineReady(options.url ? 'navigate' : 'read');
    const local = () => this.reader.read(pageRef, limit, format, options);
    const opens = Boolean(options.url && (options.newTab || (!options.reuseTab && options.profile !== undefined && pageRef === undefined)));
    if (!this.shard.isEnabled()) return opens ? this.opening(local) : local();
    const args = [pageRef, limit, format, options];
    if (opens) return this.opening(() => this.viaProfile('read', options.profile, args, local, { reserve: true, open: true, write: true }));
    if (options.url && options.reuseTab && options.profile !== undefined && pageRef === undefined) return this.viaProfile('read', options.profile, args, local, { reserve: true, write: true });
    return this.via('read', pageRef, args, local, options.url ? { write: true, reserve: pageRef === undefined } : {});
  }
  act(input: ActInput) { this.lifecycleState.assertOperational('write'); this.monitor.assertEngineReady('act'); return this.via('act', input.page, [input], () => this.actions.act(input), { write: true }); }

  /** Issue #10: a call on a page goes to the shard holding it; with sharding off (the default) it stays here. */
  private async via<T>(method: ShardMethod, ref: PageRef | undefined, args: unknown[], local: () => T, options: ShardCallOptions = {}): Promise<Awaited<T>> {
    const shard = this.shard.isEnabled() ? await this.shard.routeRef(ref) : undefined;
    return shard === undefined ? await local() : await this.shard.call<Awaited<T>>(shard, method, args, { ref, ...options });
  }

  private async viaProfile<T>(method: ShardMethod, profile: string | undefined, args: unknown[], local: () => T, options: ShardCallOptions = {}): Promise<Awaited<T>> {
    const shard = this.shard.isEnabled() ? await this.shard.routeProfile(profile) : undefined;
    return shard === undefined ? await local() : await this.shard.call<Awaited<T>>(shard, method, args, options);
  }

  /** Issue #11: opening a tab is refused fast (ENGINE_BUSY) under overload, and its latency feeds openP90Ms. */
  private async opening<T>(work: () => T): Promise<Awaited<T>> {
    this.monitor.assertEngineReady('open');
    const done = this.monitor.beginOpen();
    const started = performance.now();
    try { return await work(); }
    finally { done(); this.monitor.recordOpenLatency(this.s.keyOf(currentActor()), performance.now() - started); }
  }

  private async closeEverywhere(local: () => Promise<unknown>, args: unknown[]): Promise<{ closed: number[]; errors: Array<Record<string, unknown>> }> {
    const merged = this.shard.ownsDefault() ? { closed: [] as number[], errors: [] as Array<Record<string, unknown>> } : await local() as { closed: number[]; errors: Array<Record<string, unknown>> };
    for (const { shardId, value, error } of await this.shard.each<{ closed: number[]; errors: Array<Record<string, unknown>> }>('tabs', args)) {
      if (value) { merged.closed.push(...value.closed); merged.errors.push(...value.errors); }
      else merged.errors.push({ shard: shardId, error: String(error) });
    }
    return merged;
  }
  isPaused(): boolean { return this.s.paused; }
  setPaused(paused: boolean): void { if (this.s.paused !== paused) { this.s.paused = paused; this.s.audit.record({ action: 'settings.control', status: 'info', detail: { paused } }); this.s.onStatus?.(); } }
  busyCount(): number { return this.s.busyPages.size; }
  pageCount(): number { return [...this.s.pages.values()].filter(page => !page.isClosed()).length; }
  getAmbientMouseState(): { enabled: boolean; moving: boolean } { return this.s.ambient.state(); }
  getAgentPointerState(pageId?: number): AgentPointerPosition | undefined { return this.s.pointerOverlay.getState(pageId); }
  setAmbientMouseEnabled(enabled: boolean): void { this.s.config.browser.ambientMouse.enabled = enabled; if (enabled) this.s.ambient.start(); else this.s.ambient.stop(); this.s.audit.record({ action: 'settings.ambientMouse', status: 'info', detail: { enabled } }); }

  slots(): Record<CapabilitySlot, { active: string; providers: Array<{ id: string; version: string; description: string; runtime: string }> }> {
    const result = {} as ReturnType<BrowserRuntime['slots']>;
    for (const slot of CAPABILITY_SLOTS) {
      result[slot] = {
        active: this.activeId(slot),
        providers: this.s.capabilities.list().filter(item => fitsSlot(slot, this.s.capabilities.get(item.id))).map(({ id, version, description, runtime }) => ({ id, version, description, runtime }))
      };
    }
    return result;
  }

  setSlot(slot: CapabilitySlot, id: string): void {
    if (this.activeId(slot) === id) return;
    const provider = this.s.capabilities.get(id);
    if (!fitsSlot(slot, provider)) throw new Error(`${id} cannot fill the ${slot} slot`);
    if (slot === 'pointer') { this.s.actor = provider as unknown as PointerActor; this.s.config.capabilities.pointer = id; }
    else if (slot === 'keyboard') { this.s.keyboard = provider as unknown as KeyboardActor; this.s.config.capabilities.keyboard = id; }
    else if (slot === 'pacing') { this.s.pacing = provider as unknown as PacingModel; this.s.config.capabilities.pacing = id; }
    else if (slot === 'idle') { this.s.idle = provider as unknown as IdlePlanner; this.s.config.capabilities.idle = id; }
    else if (slot === 'clipboard') { this.s.clipboard = provider as unknown as ClipboardCapability; this.s.config.capabilities.clipboard = id; }
    else if (slot === 'discriminator.content') this.s.config.capabilities.discriminatorContent = id;
    else if (slot === 'discriminator.risk') this.s.config.capabilities.discriminatorRisk = id;
    else if (slot === 'policy.browser') this.s.config.capabilities.policyBrowser = id;
    else if (slot === 'session.cadence') this.s.config.capabilities.sessionCadence = id;
    else this.s.config.capabilities.challengeOcr = id;
    this.s.audit.record({ action: `settings.${slot}`, status: 'info', detail: { provider: id } });
  }

  private activeId(slot: CapabilitySlot): string {
    const c = this.s.config.capabilities;
    const map: Record<CapabilitySlot, string> = {
      pointer: c.pointer, keyboard: c.keyboard ?? 'action.keyboard.human', pacing: c.pacing ?? 'action.pacing.human',
      idle: c.idle ?? 'idle.adaptive', ocr: c.challengeOcr, clipboard: c.clipboard,
      'discriminator.content': c.discriminatorContent ?? 'discriminator.content.heuristic',
      'discriminator.risk': c.discriminatorRisk ?? 'discriminator.risk.heuristic',
      'policy.browser': c.policyBrowser ?? 'policy.browser.declarative',
      'session.cadence': c.sessionCadence ?? 'session.cadence.adaptive',
    };
    return map[slot];
  }

  getConfig(): AppConfig { return this.s.config; }
  slotProvider<T>(slot: CapabilitySlot): T { return this.s.capabilities.get(this.activeId(slot)) as unknown as T; }

  getPointerProviderId(): string { return this.s.config.capabilities.pointer; }
  getClipboardProviderId(): string { return this.s.config.capabilities.clipboard; }
  setClipboardProvider(id: string): void { this.setSlot('clipboard', id); }
  findPageByUrl(fragment: string, shellId?: number) { return this.lifecycle.findPageByUrl(fragment, shellId); }
  async getPage(pageId: number): Promise<Page> { await this.launch(); if (this.s.parked.has(pageId)) await unparkFor(this.s, pageId); await this.lifecycle.materializeLazyTab(pageId, 'read'); return this.s.page(pageId); }
  lastSuccessfulActionId(): string | undefined { return this.s.lastSuccessfulActionId(); }
}

import { TabLifecycle } from './session/TabLifecycle.js';
type TabLifecycleRef = TabLifecycle;
