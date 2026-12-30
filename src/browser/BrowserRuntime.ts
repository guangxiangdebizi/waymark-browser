import { storedState, type StoredState } from '../core/state/upgrade.js';
import { dirname, resolve } from 'node:path';
import type { Page } from 'playwright-core';
import { currentActor, SYSTEM_ACTOR, type Actor } from '../audit/Actor.js';
import { type AuditLog, redactUrl } from '../audit/AuditLog.js';
import type { CapabilityRegistry } from '../capabilities/CapabilityRegistry.js';
import type { SessionCadence } from '../capabilities/providers/SessionCadence.js';
import { type CapabilitySlot } from '../capabilities/slots.js';
import type { GuideOverlayPort } from '../core/guideTypes.js';
import { hygieneSettings, type AppConfig, type ChallengeSummary, type RiskDiscriminator } from '../core/options.js';
import { assertAgentOffCockpit, isAgentActor } from './session/cockpitGuard.js';
import { assertAccess, assertProfileAccess, profileVisible, withoutAccess } from '../core/auth/access.js';
import { withControl } from '../core/abortRegistry.js';
import { callSignal } from '../core/callSignal.js';
import { fixDeadline } from '../core/deadline.js';
import { DEFAULT_SAFETY, LOCAL_PREVIEW, type ActionSafetyPolicy, type ConfirmPort } from '../core/safetyTypes.js';
import type { IdleGating } from '../core/idleSettings.js';
import { fromRoot } from '../core/paths.js';
import { secretsOf } from '../core/secrets/instance.js';
import { settingsProvenance } from '../core/settingsProvenance.js';
import type { WaitSpec } from '../core/ports.js';
import { wholeMs } from '../core/readTypes.js';
import { taskDefaults, type CloseFilter, type HumanHelpPort, type TaskStorePort } from '../core/taskPorts.js';
import { UiConfigStore } from '../core/uiConfig.js';
import { netLogOf } from '../audit/netlog/netlog.js';
import { recordAction, requestsOfTask, type Reader, type RecordArgs } from './netlog/recordActions.js';
import { followTabs } from './netlog/tabs.js';
import { parkNamedProfile, updateProfile, type ParkRequest, type UpdateRequest, deleteProfile, migrateProfileEngine } from './session/ProfileUpdate.js';
import { networkAction } from './network/poolActions.js';
import { awaitsRealign, noteRouteChange, realignIdentities } from './session/IdentityRealign.js';
import { pendingSettings, settingsError, syncSettings } from './session/SettingsSync.js';
import { identityLedger } from './persona/identityLedger.js';
import { hasOwnKey } from './cookies/engineCookies.js';
import { encryptingEngine, savedSignIns, SIGN_IN_WARNING } from './cookies/savedSignIns.js';
import { createTranslator } from '../i18n.js';
import { checkProfile, DEFAULT_PROFILE, isAnonymousProfile, profileNames } from '../profiles.js';
import type { AgentPointerPosition } from './AgentPointer.js';
import type { AuthCheckInput } from './AuthProbe.js';
import { runBatch, type BatchInput } from './Batch.js';
import { expectOn, type ExpectSpec } from './Expect.js';
import type { CookieRecord } from './Cookies.js';
import { executeScriptCommand, type ManageScriptsInput } from './DeclarativeScripts.js';
import type { DownloadRecord, DownloadStore } from './Downloads.js';
import type { PdfOptions } from './media/Pdf.js';
import { imageSize } from './media/imageSize.js';
import { idleEcho } from './network/idleEcho.js';
import { countProfileTabs, ProfileReport } from './network/ProfileReport.js';
import type { CloseReason, Notice, PageRef } from './PageRef.js';
import type { TargetQuery } from './perception/isolatedTarget.js';
import type { LiveProbeReport } from '../core/personaSpec.js';
import { benchmarkAllPersonas, rotateProfilePersona, watchIdentityApplications } from './persona/runtimePersona.js';
import { runLiveFingerprintProbe } from './persona/liveProbe.js';
import { checkDrag, checkRefs, grepMatcher, matchesSite, readNote, snapshotNote } from './runtimeHelpers.js';
import { onShellTabEnd } from './TabEvents.js';
import { ActionRunner } from './actions/ActionRunner.js';
import { ActionGuardBundle } from './session/ActionGuardBundle.js';
import { CookieAuthService, type CookieActionOptions } from './auth/CookieAuthService.js';
import { siteRiskDeps } from './session/siteRisk.js';
import type { EvaluateOptions } from './perception/evaluateResult.js';
import { RuntimePerception, type SnapshotOptions } from './perception/RuntimePerception.js';
import type { Extracted } from './perception/Extraction.js';
import type { ExtractRequest } from './perception/extractSpec.js';
import { TypedReader, type TypedReadOptions } from './perception/TypedRead.js';
import { ConnectionManager } from './session/ConnectionManager.js';
import { LifecycleController, type LivenessSnapshot, type ReadinessSnapshot } from './session/LifecycleState.js';
import { NavigationService, type NavigateCallOptions } from './session/NavigationService.js';
import { batchPauses } from './session/pauses.js';
import { assertPageAccess, pageVisible } from './session/pageAccess.js';
import { besides } from './session/looking.js';
import { PageResolver } from './session/PageResolver.js';
import { openContextOf } from './session/liveContexts.js';
import { buildHealthReport, type HealthReport } from './hygiene/healthReport.js';
import { assertUnleased } from './hygiene/leases.js'; import { closedTabs, isAgent, othersTabs, type ClosedTabs } from './hygiene/tabOwners.js';
import { unparkFor } from './hygiene/ProfileParking.js';
import { ResourceReconciler, type ReconcileTrigger } from './hygiene/ResourceReconciler.js';
import { SelfHealthMonitor } from './hygiene/SelfHealthMonitor.js';
import { countsOfTask, keepHeldTabs, stateOfTab } from './hygiene/tabOverview.js';
import { ShardCoordinator, type ShardCallOptions } from './shard/ShardCoordinator.js';
import type { ShardMethod } from './shard/ShardProtocol.js';
import { createWorkerPort } from './shard/workerPort.js';
import type { InputMeter } from './session/inputMeter.js';
import { CONNECTION_LOST } from './session/browserGone.js';
import { RuntimeState, type ActInput, type FrameInfo, type ResolvedPage, type RuntimeDriver, type ViewportPoint, type WorkEvent } from './session/RuntimeState.js';
import { activeSlotId, fillSlot, slotReport, type SlotReport } from './session/activeSlots.js'; import { closeProfileStore } from './session/ProfileLifecycle.js';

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
  private readonly stopIdentityAudit: () => void;
  private readonly stopPoolWatch?: () => void;
  readonly lifecycleState: LifecycleController;
  readonly guards: ActionGuardBundle;

  constructor(config: AppConfig, audit: AuditLog, capabilities: CapabilityRegistry, driver?: RuntimeDriver) {
    this.s = new RuntimeState(config, audit, capabilities, driver);
    const hygiene = hygieneSettings(config);
    this.monitor = this.s.health = new SelfHealthMonitor(hygiene, driver?.appMetrics ? () => driver.appMetrics!() : undefined);
    this.monitor.bindNavigationCounts(() => ({ inFlight: this.s.navGate.inFlight, queued: this.s.navGate.waiting }));
    this.monitor.start();
    this.shard = new ShardCoordinator(this.s, this.monitor);
    this.reconciler = new ResourceReconciler(this.s, this.monitor, hygiene);
    if (this.shard.isEnabled()) this.s.shards = this.reconciler.shards = this.reconciler.memory.shards = this.shard;
    this.reconciler.start();
    this.lifecycle = new TabLifecycle(this.s);
    followTabs(netLogOf(config), this.s);
    this.conn = new ConnectionManager(this.s);
    this.resolver = new PageResolver(this.s);
    this.nav = new NavigationService(this.s, this.lifecycle);
    this.guards = new ActionGuardBundle({
      audit, state: this.s, ...siteRiskDeps(this.s, () => { try { return this.slotProvider<SessionCadence>('session.cadence'); } catch { return undefined; } }),
      getSafetyConfig: () => this.s.config.safety,
      getSafetyPolicy: () => this.slotProvider<ActionSafetyPolicy>('policy.safety'),
      getRiskDiscriminator: () => { try { return this.slotProvider<RiskDiscriminator>('discriminator.risk'); } catch { return undefined; } }
    });
    this.lifecycle.guards = this.guards;
    this.lifecycle.afterCrash = () => { void this.reconciler.prune('crash').catch(() => undefined); };
    this.guards.setShardCancelHook(scope => this.shard.cancel(scope));
    // Safety probes read a ref in the very Frame the executor will act in.
    this.guards.observation.setFrameResolver((pageId, ref) => this.s.refFrames.get(pageId)?.get(ref));
    // Agent navigation, uploads and cookie export pass the same policy slot as element actions (#68).
    this.s.privilegedHook = async request => {
      if (!isAgentActor()) return;
      if (request.kind === 'navigate') assertAgentOffCockpit(this.s.config, request.url);
      // The windows tool validated this file:// URL as a local .html preview; arbitrary file:// stays denied.
      if (request.kind === 'navigate' && request.localPreview && /^file:/i.test(request.url)) return;
      return await this.guards.safetyGate.enforcePrivileged({ ...request, signal: callSignal() });
    };
    this.perception = new RuntimePerception(this.s, this.guards);
    this.actions = new ActionRunner(this.s, this.guards);
    this.auth = new CookieAuthService(this.s);
    this.reader = new TypedReader(this.s, { perception: this.perception, act: input => this.act(input), navigate: (ref, url, o) => this.monitor.strain.guard(() => this.nav.navigateAction(ref, 'url', url, o)), slot: slot => this.slotProvider(slot) });
    this.lifecycleState = new LifecycleController(this.s, {
      resetNetworkSessions: mode => driver?.resetNetworkSessions?.(mode) ?? Promise.resolve(),
      verifyAndReconnectCdp: () => this.conn.verifyAndReconnectCdp(),
      probeEgresses: async () => { await this.s.egressHealth.probeNow(); },
      awake: () => this.monitor.resetLag(),
      stalled: (lostMs, own) => this.monitor.strain.note(lostMs, own),
      relieve: () => { void this.reconciler.relieve(); },
      drainQueuedNavigations: err => this.s.navGate.drainQueued(err),
    });
    this.monitor.strain.overdue = () => this.lifecycleState.overdueMs();
    this.s.lifecycleCheck = () => this.lifecycleState.operational();
    this.lifecycleState.startNetworkWatch();
    this.wireProfileReport(config, driver);
    this.stopIdentityAudit = watchIdentityApplications(this.s.audit);
    this.wireOps();
    const routeChanged = (change: { profile: string; from: string; to: string; region?: string }) => { void noteRouteChange(this.s, change); };
    this.stopPoolWatch = driver?.onPoolChange?.(routeChanged) ?? this.s.networkPool?.onChange(routeChanged);
    this.s.stopShellEvents = onShellTabEnd(event => this.lifecycle.shellTabEnded(event));
  }

  private wireProfileReport(config: AppConfig, driver?: RuntimeDriver): void {
    (this.s as unknown as { profileReport: ProfileReport }).profileReport = new ProfileReport(config, {
      counts: async () => this.shard.counts(await countProfileTabs(this.s.pages, id => this.s.profileOf(id))),
      route: profile => driver?.poolSelection?.(profile) ?? this.s.networkPool?.selected(profile),
      region: profile => this.s.poolRegion(profile),
      realigning: profile => awaitsRealign(this.s, profile),
      signInWarning: profile => isAnonymousProfile(config, profile) ? undefined : this.signInWarning({ profile }, 'en'),
      pool: () => driver?.poolStatus?.() ?? this.s.networkPool?.status(),
      sessionFetch: profile => this.s.fetchFor(profile),
      openContext: profile => driver || this.shard.isEnabled() ? undefined : openContextOf(this.s, profile),
      engineState: profile => this.s.externalEngines.activeState(profile),
      health: profile => this.profileHealthOf(profile),
      idleEcho: async profile => {
        const route = await this.s.externalEngines.idleRoute(profile, this.s.networkPool?.status().state === 'running');
        return route && { read: idleEcho(route), done: route.done };
      },
      pending: profile => pendingSettings(this.s, profile),
      geoDrift: detail => this.s.audit.record({ action: 'persona.geo_drift', status: 'warning', actor: SYSTEM_ACTOR, detail })
    });
  }

  private wireOps(): void {
    this.s.ops = {
      launch: () => this.launch(),
      contextFor: p => withoutAccess(() => this.conn.contextFor(p)),
      connectionLost: (c, b) => this.conn.connectionLost(c, b),
      persistWorkspace: () => this.lifecycle.persistWorkspace(),
      persistWorkspaceNow: () => this.lifecycle.persistWorkspaceNow(),
      restoreWorkspaceOnLaunch: () => this.lifecycle.restoreWorkspaceOnLaunch(),
      materializeLazyTab: (id, intent) => this.lifecycle.materializeLazyTab(id, intent),
      fitViewport: page => this.lifecycle.fitViewport(page),
      register: (page, keep) => this.lifecycle.register(page, keep),
      unregister: (id, reason) => this.lifecycle.unregister(id, reason),
      forget: id => this.lifecycle.forget(id),
      pageCrashed: id => this.lifecycle.pageCrashed(id),
      listPages: () => this.nav.listPages(),
      enter: async (r, i, o) => { const target = await this.resolver.enter(r, i, o); await this.s.signIns.settled(target.id); await this.guards.shared.saw(target.id); this.s.visits.saw(target.id); return target; },
      resolvePage: (r, i, o) => this.resolver.resolvePage(r, i, o),
      missingPage: id => this.resolver.missingPage(id),
      openForCaller: (via, p) => this.resolver.openForCaller(via, p),
      goto: (page, url, profile, options) => this.nav.goto(page, url, profile, options),
      newPage: (url, p, claim, navOptions) => this.nav.newPage(url, p, claim, navOptions),
      closeTab: (id, sc, cause) => this.nav.closeTab(id, sc, cause),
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
  /** What sites received and answered (docs/network-record.md). */
  get netlog() { return netLogOf(this.s.config); }
  record(args: RecordArgs, reader: Reader) { return recordAction(this.s, args, reader); }
  requestsOfTask(timeline: Parameters<typeof requestsOfTask>[1], asked: Parameters<typeof requestsOfTask>[2], reader: Reader) { return requestsOfTask(this.s, timeline, asked, reader); }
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

  get dialogs() { return this.s.dialogs; }
  /** Whether the browser is attached, so that page dialogs reach the broker. */
  isAttached(): boolean { return Boolean(this.s.context) && !this.s.lostAt && !this.s.reconnecting && !this.s.connectionFailed; }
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
  externalWindowPages() {
    return [...this.s.pages.values()].filter(p => !p.isClosed() && (!this.s.driver || this.externalEngine(p)));
  }
  /** Only attached pages. Listing a view must never restore parked tabs or activate a window. */
  async liveTabs() {
    const entries = [...this.s.pages].filter(([id, page]) => !this.s.lazyTabs.has(id) && !page.isClosed());
    const ids = new Map(entries.map(([id, page]) => [page, id]));
    return Promise.all(entries.map(async ([id, page]) => {
      const opener = await page.opener().catch(() => null);
      return { id, title: this.s.titles.get(id) || page.url(), profile: await this.profileOf(id), opener: opener ? ids.get(opener) : undefined };
    }));
  }
  async manualInput(id: number, send: (page: Page) => Promise<void>): Promise<void> {
    const page = await this.getPage(id);
    await this.s.inputLanes.run(id, {}, async () => {
      if (page !== this.livePage(id)) throw new Error('Target changed');
      await send(page);
    });
  }
  bindMirror(id: number, shell: number) { this.s.shellIds.set(id, shell); }
  shellTabOf(pageId: number): number | undefined { return this.s.shellIds.get(pageId); }
  pageLocation(pageId: number): { origin?: string; title?: string } {
    let origin: string | undefined;
    try { const url = new URL(this.s.pages.get(pageId)?.url() ?? ''); if (url.protocol === 'http:' || url.protocol === 'https:') origin = url.origin; } catch { /* empty */ }
    return { origin, title: this.s.titles.get(pageId) };
  }
  markUserTab(shellId: number, detach = false, selected = false): void { this.nav.markUserTab(shellId, detach, selected); }
  setTaskTakeover(taskId: string, held: boolean): boolean { const r = this.nav.setTaskTakeover(taskId, held); if (held) this.guards.interruptTask(taskId, 'Operator took over task.'); return r; }
  isTaskTakenOver(taskId: string): boolean { return this.s.takeover.has(taskId); }
  setTabTakeover(pageId: number, held: boolean, owner?: symbol): boolean { const r = this.nav.setTabTakeover(pageId, held, owner); if (held) this.guards.interruptPage(pageId, 'Operator took over tab.'); return r; }
  isTabTakenOver(pageId: number, owner?: symbol): boolean { return this.s.tabTakeovers.has(pageId, owner); }
  clearTaskTakeovers(taskId: string): void { this.nav.clearTaskTakeovers(taskId); }
  assertTaskTabWrite(id: number): void { this.s.writeGuard(id); this.s.assertNotPaused(); }
  setGroupMembership(page: PageRef | undefined, taskId: string, groupId?: string) { return this.nav.setGroupMembership(page, taskId, groupId); }
  watchTask(taskId: string, page?: number, show = true) { return this.nav.watchTask(taskId, page, show); }
  tidyTask(taskId: string) { return this.nav.tidyTask(taskId); }
  keepHeldTabs(taskId: string): void { keepHeldTabs(this.s, taskId); }
  tabStates(taskId: string) { return countsOfTask(this.s, taskId); }
  tabState(id: number) { return stateOfTab(this.s, id); }
  releaseTask(taskId: string, idle = false): void {
    this.nav.releaseTask(taskId, idle); this.guards.shared.work.forget(taskId);
    // Idle behaviour still running on the task's tab stops and undoes itself now, not at the end of its tick (#162).
    void this.s.ambient.yield();
    this.shard.syncIdle(this.s.tasks?.get(taskId));
  }
  taskTabs(taskId?: string, profile?: string, mine?: boolean, options?: { cachedTitles?: boolean }) { return this.nav.taskTabs(taskId, profile, mine, options); }
  setTabOpenedHook(hook: (pageId: number, actor: Actor | undefined, page: Page) => void | Promise<void>): void { this.s.tabOpenedHook = hook; }
  openerOf(pageId: number): Actor | undefined { return this.s.openers.get(pageId); }
  screenshot(pageRef: PageRef | undefined, options: { fullPage?: boolean; format?: 'png' | 'jpeg'; inline?: boolean; maxWidth?: number } = {}) { return this.via('screenshot', pageRef, [pageRef, options], () => this.perception.screenshot(pageRef, options)); }
  download(pageRef: PageRef | undefined, input: { url?: string; ref?: string; maxBytes?: number; timeoutMs?: number; inline?: boolean } & TargetQuery & { find?: TargetQuery }): Promise<DownloadRecord & { base64?: string; pageUrl: string; page: number; pageFrom?: any }> { return this.auth.download(pageRef, input); }
  async listDownloads(): Promise<DownloadRecord[]> { this.s.assertNotPaused(); return await this.s.pageDownloads.list(); }
  async readDownload(id: string, offset?: number, length?: number) { this.s.assertNotPaused(); return await this.s.pageDownloads.read(id, offset, length); }
  async deleteDownload(id: string): Promise<{ deleted: string }> { this.s.assertNotPaused(); return await this.s.pageDownloads.remove(id); }
  evaluate(pageRef: PageRef | undefined, expression: string, options: EvaluateOptions = {}) {
    assertAccess({ scope: 'evaluate' });
    const local = () => (this.perception ?? new RuntimePerception(this as unknown as RuntimeState)).evaluate(pageRef, expression, options);
    return this.shard?.isEnabled() ? this.via('evaluate', pageRef, [pageRef, expression, options], local, { forMs: options.timeoutMs }) : this.guards ? this.asOneCall(local) : local();
  }
  waitOn<T>(pageId: number, work: (page: Page) => Promise<T>): Promise<T> { return this.nav.waitOn(pageId, work); }
  wait(pageRef: PageRef | undefined, given: WaitSpec) { const spec = fixDeadline(given); return this.via('wait', pageRef, [pageRef, spec], () => this.nav.wait(pageRef, spec), { forMs: spec.kind === 'time' ? Number(spec.value) : spec.timeout }); }
  resolvePage(pageRef: PageRef | undefined, intent: 'read' | 'write' | 'navigate', options: { url?: string } = {}) { return this.resolver.resolvePage(pageRef, intent, options); }
  noteClosing(pageId: number, reason: CloseReason, options: { override?: boolean } = {}): void { this.lifecycle.noteClosing(pageId, reason, options); }
  takeNotices(actor: Actor | undefined): Notice[] { return this.lifecycle.takeNotices(actor); }
  setPageHooks(hooks: { factory?: (url: string, profile?: string) => Promise<Page>; navigate?: (page: Page, url: string) => Promise<boolean>; activate?: (page: Page) => Promise<void>; close?: (page: Page) => Promise<void>; filter?: (page: Page) => boolean; canClaimPopup?: (page: Page, source: Page) => Promise<boolean>; windowTabs?: RuntimeState['windowTabs'] }): void {
    this.s.pageFactory = hooks.factory; this.s.handleNavigation = hooks.navigate; this.s.pageActivator = hooks.activate; this.s.pageCloser = hooks.close; this.s.canClaimPopup = hooks.canClaimPopup; this.s.windowTabs = hooks.windowTabs; if (hooks.filter) this.s.pageFilter = hooks.filter;
  }
  setAutomationGuard(guard: (pageId: number, asking?: boolean) => void): void { this.s.guard = guard; }
  setSettledHook(hook: (pageId: number) => Promise<unknown>): void { this.s.settledHook = besides(this.s, hook, null); }
  challengeOpen(pageId: number): boolean { return this.s.challengeOpen(pageId); }
  setRecheckHook(recheck: (pageId: number) => Promise<ChallengeSummary | undefined>, open: (pageId: number) => boolean): void { this.s.recheckHook = besides(this.s, recheck, undefined); this.s.challengeOpen = open; }
  setChallengeCloseHook(cancel: (pageId: number) => void): void { this.s.cancelChallengeOnClose = cancel; }
  async launch(): Promise<void> {
    // The connection outlives the call that opened it, and its events are not that caller's.
    await withoutAccess(() => this.conn.launch());
    if (this.lifecycleState.state === 'starting') this.lifecycleState.markRunning();
  }
  resolveExecutable() { return this.s.resolveExecutable(); }
  profileOf(pageId: number) { return this.s.profileOf(pageId); }
  /** For a list of things that name tabs, and for one of them (#112). */
  pageVisible(pageId: number) { return pageVisible(this.s, pageId); }
  assertPageAccess(pageId: number) { return assertPageAccess(this.s, pageId); }
  async reconfigureProfile(name: string, patch: unknown, options?: UpdateRequest) {
    assertProfileAccess(name);
    await this.launch();
    return updateProfile(this.s, name, patch, options);
  }
  /** The proxy pool: feeds, nodes and which profile leaves through which (src/browser/network/poolActions.ts). */
  async network(request: unknown, options?: UpdateRequest) {
    await this.launch();
    await syncSettings(this.s);
    return networkAction(this.s, request, options);
  }
  async deleteProfile(name: string) {
    assertProfileAccess(name);
    await this.launch();
    return deleteProfile(this.s, name);
  }
  async migrateProfile(name: string, options: Parameters<typeof migrateProfileEngine>[2] = {}) {
    assertProfileAccess(name);
    await this.launch();
    return migrateProfileEngine(this.s, name, options);
  }
  async profiles(only?: string) {
    if (only !== undefined) assertProfileAccess(only);
    await this.launch();
    await syncSettings(this.s);
    return (await this.s.profileReport.list(only)).filter(profile => profileVisible(profile.name));
  }
  async parkProfile(name: string, request: ParkRequest = {}) {
    assertProfileAccess(name);
    await this.launch();
    const profile = checkProfile(this.s.config, name);
    const local = () => parkNamedProfile(this.s, profile, request);
    if (!this.shard.isEnabled()) return local();
    if (!request.force) assertUnleased(this.s, profile, this.shard.liveTabs(profile).map(tab => tab.id), { ownTask: currentActor()?.taskId, quiet: isAgent(currentActor()) });
    const result = await this.viaProfile('parkProfile', profile, [profile, { ...request, tasksChecked: true }], local, { write: true });
    if (this.s.externalEngines.contextIfOpen(profile)) {
      const extra = await local();
      return { profile: result.profile, parked: [...new Set([...result.parked, ...extra.parked])] };
    }
    return result;
  }
  /** Which settings files were read and which one profile changes write (issue #55): paths and names, never values. */
  settingsProvenance() { const error = settingsError(this.s); return { ...settingsProvenance(this.s.config), ...(error ? { reloadError: error } : {}) }; }
  /** For a profile, or the profile of a tab, whose browser cannot save a sign-in on this Windows session: what to tell the person (#143). */
  async signInWarning(target: { profile?: string; page?: number }, language = this.s.config.uiLanguage): Promise<string | undefined> {
    if (await savedSignIns().check() !== 'fails' || hasOwnKey(this.s.config)) return undefined;
    const profile = target.profile ?? (target.page === undefined ? DEFAULT_PROFILE : await this.s.profileOf(target.page).catch(() => DEFAULT_PROFILE));
    const engine = encryptingEngine(this.s.config, profile, Boolean(this.s.driver));
    return engine && createTranslator(language).t(SIGN_IN_WARNING, [engine]);
  }

  /** Navigation health per profile: success rate, commit times, failures by layer, egress circuits, read outcomes (#9, #13). */
  async profilesHealth(only?: string) {
    if (only !== undefined) assertProfileAccess(only);
    const names = only !== undefined ? [checkProfile(this.s.config, only)] : profileNames(this.s.config).filter(profileVisible);
    return await Promise.all(names.map(name => this.profileHealthOf(name)));
  }
  private async profileHealthOf(name: string) {
    const shardId = this.shard.isEnabled() ? this.shard.router.shardOf(name) : undefined;
    if (shardId && shardId > 0) return (await this.shard.call<unknown[]>(shardId, 'profilesHealth', [name]))[0];
    const versionJump = identityLedger.versionJump(name);
    return { ...this.s.egressHealth.profileHealth(name), ...(versionJump ? { identity: { versionJump } } : {}) };
  }
  get egressHealth() { return this.s.egressHealth; }
  /** Saved sign-ins (docs/protected-login.md): for the person's settings and lists, never for a tool. */
  get signIns() { return this.s.signIns; }
  /** Issue #11: self-health for GET /api/health (process census, lag, DevTools round trips, open latency, shards). */
  stored(): StoredState { return storedState(this.s.config); }
  async health(): Promise<HealthReport> {
    return buildHealthReport({ degraded: this.isDegraded(), busy: this.busyCount(), livePages: this.pageCount() + this.shard.table.tabs.size, monitor: this.monitor, census: await this.reconciler.census(), shards: this.shard.health(), reconciler: this.reconciler.stats, memory: await this.reconciler.memory.report(), secrets: this.s.config.settingsFile ? secretsOf(this.s.config).health() : undefined, unresponsive: this.s.externalEngines.watch.waiting() });
  }
  reconcile(trigger: ReconcileTrigger = 'on-demand') { return this.reconciler.reconcile(trigger); }
  /** The browser processes this runtime runs, for a control plane that measures all of them at once (#100). */
  browserProcesses() { return this.reconciler.memory.localEngines(); }
  get selfHealth(): SelfHealthMonitor { return this.monitor; }
  get engineShards(): ShardCoordinator { return this.shard; }
  workerPort() { return createWorkerPort(this.s); }
  retireProfile(profile: string, region?: string) { assertProfileAccess(profile); return rotateProfilePersona(this.s.config, this.s.audit, profile, region); }
  benchmarkPersonas() { return benchmarkAllPersonas(this.s.config, this.s.audit); }
  async doctorFingerprint(profile?: string, options?: { compareProfile?: string }): Promise<LiveProbeReport> {
    await this.launch();
    return await runLiveFingerprintProbe({
      config: this.s.config,
      openTab: async (url, prof) => await this.tabs('new', undefined, url, { profile: prof }) as { id: number },
      closeTab: id => this.tabs('close', id),
      livePage: id => this.livePage(id),
      engineOf: page => this.externalEngine(page) ?? (this.s.driver ? 'electron' : 'chromium'),
      snapshot: id => this.snapshot(id)
    }, { profile, compareProfile: options?.compareProfile });
  }
  /** The pacing slot's pauses for one batch (#153). */
  batchPauses() { return batchPauses(this.s); }
  expectOn(page: number, spec: ExpectSpec) { return expectOn(this.s.page(page), spec); }
  batch(given: BatchInput) { const input = fixDeadline(given); return this.via('batch', input.page, [input], async () => { if (typeof input.page === 'number') await this.assertPageAccess(input.page); return await runBatch(this, input); }, { write: !input.dryRun }); }
  setConfirmPort(port?: ConfirmPort): void { this.guards.setConfirmPort(port); this.shard.setConfirmPort(port); }
  /** Replace the safety settings (the person changed them) and pass them on to engine shards. */
  /** How long a question to a person may hold up the work of an AI. */
  confirmTimeout(): number { return this.s.config.safety?.confirmTimeoutMs ?? DEFAULT_SAFETY.confirmTimeoutMs; }
  setSafetyConfig(safety: AppConfig['safety']): void { this.s.config.safety = safety; this.shard.syncSafety(); }
  /** Clear loop counters here and in every engine shard. */
  resetLoopGuard(pageId?: number): void {
    if (pageId !== undefined) this.guards.loopGuard.resetPage(pageId); else this.guards.loopGuard.resetAll();
    this.shard.syncSafety({ pageId });
  }
  setGuidePort(port?: GuideOverlayPort): void { this.guards.setGuidePort(port); }
  safetyStatus(sessionKey?: string, pageId?: number) { return this.guards.status(sessionKey, pageId); }
  manageScripts(input: ManageScriptsInput) { return executeScriptCommand(this.s.scriptsStore, this.s.audit, this, input); }
  targetIdOf(page: Page) { return this.s.targetIdOf(page); }
  async close(): Promise<void> {
    this.lifecycleState.stop();
    this.reconciler.stop();
    this.stopIdentityAudit();
    this.stopPoolWatch?.();
    await this.conn.close().finally(() => { if (this.s.config.settingsFile) closeProfileStore(this.s.config); });
    await Promise.all([this.s.audit.flush(), this.netlog?.store.flush()]);
  }
  cookieSources() { return this.auth.sources(); }
  cookies(action: 'export' | 'import' | 'sources', options: CookieActionOptions = {}) {
    // Another browser of this computer holds the sign-ins of every profile, and of the person.
    assertAccess({ scope: 'cookies', global: action === 'sources' || Boolean(options.fromBrowser || options.fromCdp) });
    return action === 'sources' ? this.auth.cookies(action, options) : this.viaProfile('cookies', options.profile, [action, options], () => this.auth.cookies(action, options));
  }
  authStatus(input: AuthCheckInput & { profile?: string } = {}) { return this.viaProfile('authStatus', input.profile, [input], () => this.auth.authStatus(input)); }
  tabs(action: 'list' | 'new' | 'close' | 'active', pageRef?: PageRef, url?: string, options: { profile?: string; keepOnError?: boolean; temporary?: boolean | number; filter?: CloseFilter; exceptPage?: number; [LOCAL_PREVIEW]?: boolean } = {}): Promise<unknown> {
    // The list must always answer, and a tab can always be closed.
    return action === 'new' || action === 'active' ? this.ready(() => this.tabsNow(action, pageRef, url, options)) : this.tabsNow(action, pageRef, url, options);
  }
  private tabsNow(action: 'list' | 'new' | 'close' | 'active', pageRef: PageRef | undefined, url: string | undefined, options: Parameters<BrowserRuntime['tabs']>[3] & object): Promise<unknown> {
    const local = () => this.nav.tabs(action, pageRef, url, options);
    if (!this.shard.isEnabled()) return action === 'new' ? this.opening(local) : local();
    if (action === 'list') return local();
    if (action === 'new') return this.opening(() => this.viaProfile('openTab', options.profile, [url, options], local, { reserve: true, open: true }));
    if (action === 'close' && options.filter) return this.closeEverywhere(local, [action, pageRef, url, options]);
    return this.via('tabs', pageRef, [action, pageRef, url, options], local, { write: true });
  }
  navigateAction(pageRef: PageRef | undefined, action: 'url' | 'back' | 'forward' | 'reload', url?: string, given: NavigateCallOptions = {}) {
    const options = fixDeadline(given);
    return this.ready(() => this.navigateNow(pageRef, action, url, options));
  }
  private navigateNow(pageRef: PageRef | undefined, action: 'url' | 'back' | 'forward' | 'reload', url: string | undefined, options: NavigateCallOptions) {
    this.monitor.assertEngineReady('navigate');
    const local = () => this.nav.navigateAction(pageRef, action, url, options);
    const opens = Boolean(options.newTab || (!options.reuseTab && options.profile !== undefined && pageRef === undefined));
    if (!this.shard.isEnabled()) return opens ? this.opening(local) : this.synced(options.profile, local, action === 'url');
    const args = [pageRef, action, url, options];
    if (opens) return this.opening(() => this.viaProfile('navigateAction', options.profile, args, local, { reserve: true, open: true, write: true }));
    if (options.reuseTab && options.profile !== undefined && pageRef === undefined) return this.viaProfile('navigateAction', options.profile, args, local, { reserve: true, write: true });
    return this.via('navigateAction', pageRef, args, local, { write: true, reserve: pageRef === undefined });
  }
  snapshot(pageRef: PageRef | undefined, options: SnapshotOptions = {}) { return this.ready(() => { this.monitor.assertEngineReady('read'); return this.via('snapshot', pageRef, [pageRef, options], () => this.perception.snapshot(pageRef, options)); }); }
  grepSource(pageRef: PageRef | undefined, over: 'ax' | 'content') { return this.via('grepSource', pageRef, [pageRef, over], () => this.perception.grepSource(pageRef, over)); }
  upload(pageRef: PageRef | undefined, ref: string | undefined, files: string[], target?: Partial<TargetQuery> & { find?: TargetQuery; target?: TargetQuery }) {
    return this.ready(() => this.via('upload', pageRef, [pageRef, ref, files, target], () => this.auth.upload(pageRef, ref, files, target), { write: true }));
  }
  diff(pageRef: PageRef | undefined) { return this.via('diff', pageRef, [pageRef], () => this.perception.diff(pageRef)); }
  pdf(pageRef: PageRef | undefined, options: PdfOptions) { return this.via('pdf', pageRef, [pageRef, options], () => this.perception.pdf(pageRef, options)); }
  /** Read page text with a typed outcome and the next read's cadence (#13); with options.url, open that address first. */
  read(pageRef: PageRef | undefined, limit?: number, format: 'text' | 'markdown' | 'html' = 'text', options: TypedReadOptions = {}) { return this.ready(() => this.readNow(pageRef, limit, format, options)); }
  private readNow(pageRef: PageRef | undefined, limit: number | undefined, format: 'text' | 'markdown' | 'html', options: TypedReadOptions) {
    this.monitor.assertEngineReady(options.url ? 'navigate' : 'read');
    const local = () => this.reader.read(pageRef, limit, format, options), opens = Boolean(options.url && (options.newTab || (!options.reuseTab && options.profile !== undefined && pageRef === undefined)));
    if (!this.shard.isEnabled()) return opens ? this.opening(local) : this.synced(options.profile, local, Boolean(options.url));
    const args = [pageRef, limit, format, options], stops = options.extract ?? options, moves = Boolean(stops.whole || stops.scrolls), long = moves ? { forMs: wholeMs(stops) } : {};
    if (opens) return this.opening(() => this.viaProfile('read', options.profile, args, local, { reserve: true, open: true, write: true, ...long }));
    if (options.url && options.reuseTab && options.profile !== undefined && pageRef === undefined) return this.viaProfile('read', options.profile, args, local, { reserve: true, write: true, ...long });
    return this.via('read', pageRef, args, local, options.url ? { write: true, reserve: pageRef === undefined, ...long } : { ...(moves ? { write: true } : {}), ...long });
  }
  /** Values from the items of a list, each with its source (#186). A page that cannot be opened gives the outcome of a read. */
  extract(pageRef: PageRef | undefined, request: ExtractRequest, options: TypedReadOptions = {}) { return this.read(pageRef, undefined, 'text', { ...options, extract: request }) as unknown as Promise<Extracted>; }
  act(given: ActInput) { const input = fixDeadline(given); return this.ready(() => { this.monitor.assertEngineReady('act'); return this.via('act', input.page, [input], () => this.actions.act(input), { write: true }); }); }

  /** After a wake a call waits for the browser instead of failing; what a starved computer broke is said to be its doing (#176). */
  private async ready<T>(work: () => T): Promise<Awaited<T>> { await this.lifecycleState.operational(); return await this.monitor.strain.guard(work); }

  /** Issue #10: a call on a page goes to the shard holding it; with sharding off (the default) it stays here. */
  private async via<T>(method: ShardMethod, ref: PageRef | undefined, args: unknown[], local: () => T, options: ShardCallOptions = {}): Promise<Awaited<T>> {
    return await this.asOneCall(async () => {
      const shard = this.shard.isEnabled() ? await this.shard.routeRef(ref) : undefined;
      return shard === undefined ? await this.monitor.strain.guard(local) : await this.shard.call<Awaited<T>>(shard, method, args, { ref, ...options });
    });
  }

  /** Several calls that were planned together count as one when a person takes control in between (#175). */
  asOneCall<T>(work: () => T): T { return withControl(this.guards.aborts, work); }

  private async viaProfile<T>(method: ShardMethod, profile: string | undefined, args: unknown[], local: () => T, options: ShardCallOptions = {}): Promise<Awaited<T>> {
    assertProfileAccess(profile ?? DEFAULT_PROFILE);
    const shard = this.shard.isEnabled() ? await this.shard.routeProfile(profile) : undefined;
    return shard === undefined ? await local() : await this.shard.call<Awaited<T>>(shard, method, args, options);
  }

  /** A call that names a profile sees the profiles the settings file declares now (#79); one that navigates, the exit's identity (#60). */
  private async synced<T>(profile: string | undefined, local: () => T, navigates: boolean): Promise<Awaited<T>> {
    return await this.asOneCall(async () => {
      if (profile !== undefined) await syncSettings(this.s);
      if (navigates) await realignIdentities(this.s);
      return await local();
    });
  }

  /** Issue #11: opening a tab is refused fast (ENGINE_BUSY) under overload, and its latency feeds openP90Ms. */
  private async opening<T>(work: () => T): Promise<Awaited<T>> {
    this.monitor.assertEngineReady('open');
    const done = this.monitor.beginOpen();
    const started = performance.now();
    try { await syncSettings(this.s); await realignIdentities(this.s); return await work(); }
    finally { done(); this.monitor.recordOpenLatency(this.s.keyOf(currentActor()), performance.now() - started); }
  }

  private async closeEverywhere(local: () => Promise<unknown>, [action, page, url, options]: unknown[]): Promise<ClosedTabs> {
    let all = this.shard.ownsDefault() ? { closed: [], errors: [] } : await local() as ClosedTabs;
    const answers = await this.shard.each<ClosedTabs>('tabs', [action, page, url, { ...options as object, spared: othersTabs(this.s) }]);
    for (const { shardId, value, error } of answers) all = closedTabs(all, value ?? { closed: [], errors: [{ shard: shardId, error: String(error) }] });
    return all;
  }
  isPaused(): boolean { return this.s.paused; }
  setPaused(paused: boolean): void { if (this.s.paused !== paused) { this.s.paused = paused; if (paused) this.guards.interruptAll('Operator paused automation.', 'pause'); this.s.audit.record({ action: 'settings.control', status: 'info', detail: { paused } }); this.s.onStatus?.(); } }
  busyCount(): number { return this.s.busyPages.size; }
  pageCount(): number { return [...this.s.pages.values()].filter(page => !page.isClosed()).length; }
  getAmbientMouseState(): { enabled: boolean; moving: boolean } { return this.s.ambient.state(); }
  getAgentPointerState(pageId?: number): AgentPointerPosition | undefined { return this.s.pointerOverlay.getState(pageId); }
  setAmbientMouseEnabled(enabled: boolean): void { this.s.config.browser.ambientMouse.enabled = enabled; if (enabled) this.s.ambient.start(); else this.s.ambient.stop(); this.shard.syncIdle(); this.s.audit.record({ action: 'settings.ambientMouse', status: 'info', detail: { enabled } }); }

  /** The owner's protected sites and how long idle behaviour outlives an agent (#162); engine shards follow. */
  setIdleGating(next: IdleGating): void {
    const options = this.applyIdleSettings(next);
    this.shard.syncIdle();
    this.s.audit.record({ action: 'settings.idle_gating', status: 'info', detail: { protectedSites: options.ownerProtectedSites?.length ?? 0, agentInactiveMinutes: options.agentInactiveMinutes } });
  }

  /** Take over idle settings without a ledger entry: a shard receives what the control plane already recorded. */
  applyIdleSettings(next: Partial<AppConfig['browser']['ambientMouse']>): AppConfig['browser']['ambientMouse'] {
    const options = Object.assign(this.s.config.browser.ambientMouse, next);
    if (next.enabled === false) this.s.ambient.stop();
    else if (next.enabled && !this.s.ambient.state().enabled) this.s.ambient.start();
    return options;
  }

  slots(): SlotReport { return slotReport(this.s); }
  setSlot(slot: CapabilitySlot, id: string): void { fillSlot(this.s, slot, id); }

  getConfig(): AppConfig { return this.s.config; }
  slotProvider<T>(slot: CapabilitySlot): T { return this.s.capabilities.get(activeSlotId(this.s, slot)) as unknown as T; }

  getPointerProviderId(): string { return this.s.config.capabilities.pointer; }
  getClipboardProviderId(): string { return this.s.config.capabilities.clipboard; }
  setClipboardProvider(id: string): void { this.setSlot('clipboard', id); }
  findPageByUrl(fragment: string, shellId?: number) { return this.lifecycle.findPageByUrl(fragment, shellId); }
  async getPage(pageId: number): Promise<Page> { await this.launch(); await assertPageAccess(this.s, pageId); if (this.s.parked.has(pageId)) await unparkFor(this.s, pageId); await this.lifecycle.materializeLazyTab(pageId, 'read'); return this.s.page(pageId); }
  lastSuccessfulActionId(pageId: number): string | undefined { return this.s.lastSuccessfulActionId(pageId); }
}

import { TabLifecycle } from './session/TabLifecycle.js';
type TabLifecycleRef = TabLifecycle;
