import { CurrentTabs } from './CurrentTabs.js';
import { typeOnPage } from './typeText.js';
import { CRASHED, cutOffStep, degradedError } from './browserGone.js';
import { trackGraphics } from '../engine/graphics.js';
import { activeScroll } from '../input/scroll.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { BrowserContext, CDPSession, Frame, Page } from 'playwright-core';
import { currentActor, LOCAL_UI_ACTOR, openedByCaller, SYSTEM_ACTOR, type Actor } from '../../audit/Actor.js';
import { AuditLog, redactUrl, sessionKey, type AuditEvent } from '../../audit/AuditLog.js';
import { netLogOf } from '../../audit/netlog/netlog.js';
import { CapabilityRegistry } from '../../capabilities/CapabilityRegistry.js';
import { FastKeyboard, HumanKeyboard } from '../../capabilities/providers/HumanKeyboard.js';
import { AdaptivePlanner } from '../../capabilities/providers/IdlePlanners.js';
import { HumanPacing } from '../../capabilities/providers/Pacing.js';
import type { ClipboardCapability, ClipboardPasteInput } from '../../capabilities/ClipboardProvider.js';
import { hygieneSettings, type AppConfig, type ChallengeSummary, type IdlePlanner, type KeyboardActor, type KeyboardContext, type PacingModel, type PageSummary, type PointerActor, type PointerInput, type ReadyWhenSpec, type RefInfo, type TypingCadenceOptions } from '../../core/options.js';
import { abortableSleep } from '../../core/abortRegistry.js';
import { callSignal } from '../../core/callSignal.js';
import { limitMs } from '../../core/deadline.js';
import { fromRoot } from '../../core/paths.js';
import type { DryRunPreview, PrivilegedRequest } from '../../core/safetyTypes.js';
import type { StripTab } from '../../core/state/handoverRecord.js';
import type { UiConfigStore } from '../../core/uiConfig.js';
import { taskColor, type CloseFilter, type HumanHelpPort, type TabOwnership, type TaskStorePort } from '../../core/taskPorts.js';
import { WaymarkError } from '../../errors.js';
import { checkProfile, DEFAULT_PROFILE, profileNames } from '../../profiles.js';
import { AgentPointerOverlay, type AgentPointerPosition } from '../AgentPointer.js';
import { AuthProbe, type CookieJar } from '../AuthProbe.js';
import { DeclarativeScriptStore } from '../DeclarativeScripts.js';
import { DownloadStore } from '../Downloads.js';
import { ExternalEnginePool } from '../engine/ExternalEngines.js';
import { noteUnresponsive } from '../engine/unresponsiveEngine.js';
import { DialogBroker } from '../dialogs/DialogBroker.js';
import type { DialogNotice, DialogSurface } from '../dialogs/dialogTypes.js';
import type { FileSurface } from '../../core/arrivingFile.js';
import { PageDownloads, type DownloadNotice } from './PageDownloads.js';
import { IdleController, type IdleNotice } from '../IdleController.js';
import { idleTarget } from '../idle/agentPresence.js';
import { OpenedLayers } from '../idle/openedLayers.js';
import { InputLanes } from '../InputMutex.js';
import { SavedSignIns } from '../login/SavedSignIns.js';
import { SiteVisits } from './siteVisits.js';
import { TargetCache } from './TargetCache.js';
import { captureAuditBytes } from '../media/screenshots.js';
import { wantsThumbnail } from '../media/thumbnailPolicy.js';
import { Uploads } from '../media/Uploads.js';
import { tellOwner } from '../netlog/tabs.js';
import { ProfileReport } from '../network/ProfileReport.js';
import { EgressNavigation } from '../network/egressNavigation.js';
import type { TypedNavFailure } from '../network/navError.js';
import { proxyReason } from '../network/proxyReason.js';
import { registerRuntimeState, resolveProfileCookieJar } from './profileCookieJar.js';
import { createNetworkPool, type PoolBridge } from '../network/runtime.js';
import { type CloseReason, type Notice, type PageFrom, type PageRef, type Tombstone } from '../PageRef.js';
import { RefNumbers } from '../perception/refRegistry.js';
import { SessionPerceptionCache, type SnapshotLines } from '../perception/snapshotDiff.js';
import { buildOpenFailedError, matchesSite, message, resolveBrowserExecutable } from '../runtimeHelpers.js';
import { WorkspaceStore, type LazyTabState } from '../WorkspaceStore.js';
import type { ActInput, ActOn, ViewportPoint } from './actTypes.js';
export type { ActInput, ActOn, ViewportPoint };
import type { PdfOptions } from '../media/Pdf.js';
import type { UserDataLockHandle } from '../../core/userDataLock.js';
import { ActivityClock } from '../hygiene/ActivityClock.js';
import { BackgroundPainting } from './BackgroundPainting.js';
import { NavigationGate } from '../hygiene/NavigationGate.js';
import { PersonWindow } from '../hygiene/PersonWindow.js';
import type { ProcessMetric, SelfHealthMonitor } from '../hygiene/SelfHealthMonitor.js';
import type { CommitNavOptions, NavOutcome, NavResult } from './ReadinessWaiter.js';
import { forgetCookies } from '../hygiene/parkedCookies.js';
import { meters } from './inputMeter.js';
import { samplePause, type PauseContext } from './pauses.js';
import { glidePointer, pressPointer } from './pressPointer.js';
import { fileWindowNotice, type WindowTabs } from '../input/openedWindows.js';
import { appLinkNotice } from './appLinks.js';
import { touchTask } from './tabDirtyProbe.js';
import { guardWrite, TabTakeovers } from './writeGuard.js';

export interface BrowserWindowLike { shown: boolean; width: number; height: number }
export interface ResolvedPage { id: number; from: PageFrom; note?: string }
export interface WorkEvent { type: 'work:start' | 'work:end'; workId: string; tabId: number; taskId: string; client: string; color: string }
export interface FrameInfo { frame: number; url: string; name: string; refs: number }

export interface RuntimeDriver extends Partial<PoolBridge> {
  /** Electron's safeStorage, which sealed the saved sign-ins of releases up to 0.29. */
  passwordCipher?: import('../../core/login/vaultStorage.js').Cipher;
  dialogs?: DialogSurface;
  files?: FileSurface;
  context: BrowserContext;
  close(): Promise<void>;
  reconnect?(signal: AbortSignal): Promise<BrowserContext>;
  fetch?: typeof fetch;
  windowState?(): Promise<{ shown: boolean; laidOut?: boolean; width: number; height: number }>;
  capture?(targetId: string, params: Record<string, unknown>): Promise<string>;
  printPdf?(targetId: string, options: PdfOptions): Promise<Buffer>;
  profiles?: { profileOf(targetId: string): Promise<string | undefined>; cookies(profile: string, op: 'get' | 'set' | 'clear', arg?: unknown): Promise<unknown>; fetch?(profile: string): typeof fetch };
  /** Electron's app.getAppMetrics() (issue #11): the shell's real process list for /api/health. */
  appMetrics?(): ProcessMetric[];
  /** The persona DPR and screen of a shell tab, and putting them back after a viewport fit cleared them (issue #15). */
  deviceIdentity?(targetId: string): Promise<DeviceIdentityMetrics | undefined>;
  reapplyIdentity?(targetId: string): Promise<void>;
  /** Currently visible native tab webContents.id in the desktop window (#20, #21). */
  /** Applies the route a profile has now. What it says is for whoever asked: a part that waits for the next start. */
  reconfigureProfile?(name: string): Promise<string | undefined | void>;
  isWindowed?(shellId: number): boolean;
  activeShellTab?(): number | undefined;
  /** The tabs of the window from left to right, with the path of those that show a page of Waymark itself. Left out where the window cannot put them back after a restart (#496). */
  strip?(): Array<Omit<StripTab, 'page'> & { shell: number }>;
  /** Flush stale socket pools and re-apply profile proxies after OS resume or network change (#16). */
  resetNetworkSessions?(mode: 'resume' | 'network_change'): Promise<void>;
}

export interface DeviceIdentityMetrics { deviceScaleFactor: number; screenWidth: number; screenHeight: number }

/** A tab whose profile context or WebContentsView hygiene parked (#11, #20): no page until the next call that names it. */
export interface ParkedTab extends LazyTabState { profile: string; opener?: Actor; ownership?: TabOwnership; wholeContext?: boolean; /** The task that had it before a restart, for people to read. */ task?: string; /** It came back with a restart and has not been loaded since. */ restored?: boolean }

/** The engine shards behind this runtime (src/browser/shard/ShardCoordinator.ts), as the session layer sees them. */
export interface ShardPort {
  isEnabled(): boolean;
  /** Headless server mode: every profile, default included, lives on worker shards and this process runs none. */
  ownsDefault(): boolean;
  start(): Promise<void>;
  close(): Promise<void>;
  /** Tabs living on shards, as tabs lists show them (this process's own come from its pages). */
  summaries(profile?: string): PageSummary[];
}


export interface RuntimeOps {
  launch(): Promise<void>;
  contextFor(profile: string): Promise<BrowserContext>;
  connectionLost(context: BrowserContext, budget?: number): void;
  persistWorkspace(): void;
  persistWorkspaceNow(): void;
  restoreWorkspaceOnLaunch(): Promise<void>;
  materializeLazyTab(id: number, intent: 'read' | 'write' | 'navigate'): Promise<void>;
  fitViewport(page: Page): Promise<void>;
  register(page: Page, keep?: number): number;
  unregister(id: number, reason?: CloseReason | null): void;
  forget?(id: number): void;
  pageCrashed(id: number): void;
  listPages(): Promise<PageSummary[]>;
  enter(pageRef: PageRef | undefined, intent: 'read' | 'write' | 'navigate', options?: { url?: string }): Promise<ResolvedPage>;
  resolvePage(pageRef: PageRef | undefined, intent: 'read' | 'write' | 'navigate', options?: { url?: string }): Promise<ResolvedPage>;
  missingPage(id: number): WaymarkError;
  openForCaller(via: string, profile?: string): Promise<ResolvedPage>;
  goto(page: Page, url: string, profile?: string, options?: CommitNavOptions): Promise<NavResult | undefined>;
  newPage(url: string, profile?: string, claim?: (id: number) => Promise<void>, navOptions?: { readyWhen?: ReadyWhenSpec; readinessMs?: number }): Promise<PageSummary & NavOutcome>;
  closeTab(pageId: number, shouldClose?: () => boolean, cause?: CloseReason['cause']): Promise<{ closed: number }>;
  tabs(action: 'list' | 'new' | 'close' | 'active', pageRef?: PageRef, url?: string, options?: { profile?: string; keepOnError?: boolean; filter?: CloseFilter; exceptPage?: number }): Promise<unknown>;
  markNavigated(pageId: number, url: string): void;
  pageState(page: Page): Promise<{ url: string; title: string }>;
  liveLocator(pageId: number, ref: string): Promise<ReturnType<Page['locator']>>;
  locator(pageId: number, ref: string): ReturnType<Page['locator']>;
  capture(pageId: number, page: Page, unchangedFrom?: Map<string, RefInfo>): Promise<{ saved: any; refs: Map<string, RefInfo>; storedText: string; frames: FrameInfo[] }>;
  changes(pageId: number, page: Page, previous: Map<string, RefInfo> | undefined, baseline: SnapshotLines | undefined, beforeUrl: string): Promise<any>;
  basisFor(input: ActOn): { snapshotId: string; hash?: string } | undefined;
  staleRef(pageId: number, ref: string, gone?: boolean): WaymarkError;
  maybeAutoReuse?(profile: string, url: string): Promise<void>;
  unpark?(pageId: number | undefined): Promise<void>;
}

export class RuntimeState {
  readonly uploads = new Uploads();
  readonly lastCapture = new Map<number, SnapshotLines>();
  readonly inputLanes = new InputLanes();
  readonly dialogs = new DialogBroker(this);
  readonly pageDownloads = new PageDownloads(this);
  readonly painting = new BackgroundPainting(this);
  readonly person = new PersonWindow(this);
  readonly signIns: SavedSignIns;
  /** What sites ask of whoever comes to them: one page at a time, for example. */
  readonly visits = new SiteVisits(this);
  readonly autoReusedHosts = new Set<string>();
  tasks?: TaskStorePort;
  humanHelp?: HumanHelpPort;
  readonly tabOwnership = new Map<number, TabOwnership>();
  readonly takeover = new Set<string>();
  readonly tabTakeovers = new TabTakeovers();
  onTaskTabChange?: (pageId: number, action: 'updated' | 'closed', targetId?: string) => void;
  onWork?: (event: WorkEvent, page: Page) => void;
  onStatus?: () => void;
  onTakeover?: () => void;
  readonly work = new Map<string, { page: Page; tabId: number; taskId: string; client: string; color: string }>();

  context?: BrowserContext;
  readonly pages = new Map<number, Page>();
  readonly ids = new WeakMap<Page, number>();
  readonly refs = new Map<number, Map<string, RefInfo>>();
  readonly snapshotHashes = new Map<string, string>();
  private lastActive = 0;
  /** The tab the window shows. The desktop shell knows which; without one it is the tab last opened or activated. */
  get activePage(): number {
    const shown = this.driver?.activeShellTab?.();
    if (shown !== undefined) for (const [id, shellId] of this.shellIds) if (shellId === shown && this.alive(id)) return id;
    return this.lastActive;
  }
  set activePage(id: number) { this.lastActive = id; }
  nextPageId = 1;
  driver?: RuntimeDriver;
  readonly networkPool?: ReturnType<typeof createNetworkPool>;
  readonly externalEngines: ExternalEnginePool;
  readonly profileReport: ProfileReport;
  pageFactory?: (url: string, profile?: string) => Promise<Page>;
  handleNavigation?: (page: Page, url: string) => Promise<boolean>;
  pageActivator?: (page: Page) => Promise<void>;
  pageCloser?: (page: Page) => Promise<void>;
  canClaimPopup?: (page: Page, source: Page) => Promise<boolean>;
  windowTabs?: WindowTabs;
  pageFilter: (page: Page) => boolean = () => true;
  actor: PointerActor;
  clipboard: ClipboardCapability;
  readonly busyPages = new Set<number>();
  private readonly claims = new Map<number, number>();
  readonly ambient: IdleController;
  keyboard: KeyboardActor;
  fastKeyboard?: KeyboardActor;
  downloadStore?: DownloadStore;
  readonly authProbes = new Map<string, AuthProbe>();
  readonly pageProfiles = new Map<number, string>();
  readonly profileContexts = new Map<string, Promise<BrowserContext>>();
  readonly contextProfiles = new WeakMap<BrowserContext, string>();
  readonly fittedPages = new Map<Page, { session: CDPSession; width: number; height: number }>();
  pacing: PacingModel;
  idle: IdlePlanner;
  readonly observedAt = new ActivityClock();
  readonly shown = new Map<number, number>();
  readonly fresh = new Map<number, string[]>();
  readonly pinnedPages = new Map<number, string>();
  readonly waiting = new Set<number>();
  readonly unrestorable = new Map<string, string>();
  agentPage = 0;
  guard: (pageId: number, asking?: boolean) => void = () => undefined;
  paused = false;
  settledHook: (pageId: number) => Promise<unknown> = async () => null;
  recheckHook: (pageId: number) => Promise<ChallengeSummary | undefined> = async () => undefined;
  /** Safety gate for privileged calls with no element target; set by BrowserRuntime. Runs before any tab lock is taken. */
  privilegedHook: (request: PrivilegedRequest) => Promise<{ dryRun?: DryRunPreview } | void> = async () => undefined;
  challengeOpen: (pageId: number) => boolean = () => false;
  cancelChallengeOnClose: (pageId: number) => void = () => undefined;
  readonly refFrames = new Map<number, Map<string, Frame>>();
  readonly refNumbers = new RefNumbers();
  readonly opened = new OpenedLayers();
  readonly acted = new Set<number>(); // tabs whose current document the agent acted on: idle behaviour stays there (#74)
  readonly openers = new Map<number, Actor>();
  readonly reportedTabs = new Set<number>();
  creatingTabs = 0;
  readonly idleNotices = new Map<number, IdleNotice>();
  private readonly targets = new TargetCache(ms => this.health?.recordCdpRtt(ms));
  readonly pageTargets = new Map<number, string>();
  reconnecting?: Promise<void>;
  lostAt?: number;
  connectionFailed?: string;
  healTimer?: ReturnType<typeof setTimeout>;
  /** When the browser is started again after a try that failed. */
  nextRecoveryAt?: number;
  closing = false;
  lastCall = Date.now();
  disconnects = 0;
  /** The current tab of each caller, and of each program where several share one session (#374). */
  readonly focus = new CurrentTabs();
  readonly lastOpened = new Map<string, number>();
  readonly tombstones = new Map<number, Tombstone>();
  readonly pendingClose = new Map<number, CloseReason>();
  readonly crashed = new Set<number>();
  readonly titles = new Map<number, string>();
  readonly shellIds = new Map<number, number>();
  readonly notices = new Map<string, Notice[]>();
  readonly seenRefs = new Map<number, Set<string>>();
  readonly navigations = new Map<number, { at: string; url: string; before: Set<string> }>();
  readonly captureUrls = new Map<number, string>();
  readonly perceptionCache = new SessionPerceptionCache();
  readonly scriptsStore: DeclarativeScriptStore;
  readonly workspace: WorkspaceStore;
  readonly lazyTabs = new Map<number, LazyTabState>();
  readonly pointerOverlay = new AgentPointerOverlay();
  stopShellEvents?: () => void;
  tabOpenedHook?: (pageId: number, actor: Actor | undefined, page: Page) => void | Promise<void>;
  readonly capturing = new Map<Page, Promise<void>>();
  readonly lastShotUrl = new Map<number, string>();
  tabCloseWaitMs = 5000;
  ops!: RuntimeOps;
  /** Per tab: the address last asked for, the status of the document it got, the typed failure (issues #9, #13). */
  readonly lastRequestedUrl = new Map<number, string>();
  readonly lastNavStatus = new Map<number, number>();
  /** When the document of each tab came from the site: what another task changed after that is not in it (#187). */
  readonly loadedAt = new WeakMap<Page, number>();
  readonly lastNavFailure = new Map<number, TypedNavFailure>();
  readonly egress: EgressNavigation;
  get egressHealth() { return this.egress.ledger; }
  /** Issues #10 and #11: the userData locks held, the page id reserved for this RPC's new tab, helper pages, health. */
  userDataLock?: UserDataLockHandle;
  readonly profileLocks = new Map<string, UserDataLockHandle>();
  private readonly reservation = new AsyncLocalStorage<{ id?: number }>();
  /** Run one shard RPC with the page id the control plane reserved for the tab it may open (scoped to that call only). */
  withReservedPageId<T>(id: number | undefined, fn: () => Promise<T>): Promise<T> { return this.reservation.run({ id }, fn); }
  /** The reserved id of the current RPC, consumed: a second tab opened by the same call gets an id of its own. */
  takeReservedPageId(): number | undefined { const store = this.reservation.getStore(), id = store?.id; if (store) store.id = undefined; return id; }
  readonly helperPages = new WeakSet<Page>();
  readonly updatingProfiles = new Set<string>();
  readonly openingProfiles = new Map<string, number>();
  readonly parked = new Map<number, ParkedTab>();
  /** Tabs a navigate {reuseTab} has picked and not finished with: a parallel one picks another. */
  readonly reusing = new Set<number>();
  /** Tabs with an action that waits for a person's yes, and how many. */
  readonly asking = new Map<number, number>();
  readonly navGate: NavigationGate;
  uiConfigStore?: UiConfigStore;
  handedOver?: (taken: import('../engine/handover/adopt.js').TakenOver) => void;
  /** What a profile's external browser is used for (#223). */
  useOf?: (profile: string) => Omit<import('../engine/slotsBusy.js').SlotUse, 'profile' | 'engine'>;
  lifecycleCheck?: () => Promise<void>;
  readonly lastThumbnailAt = new Map<string, number>();
  health?: SelfHealthMonitor;
  shards?: ShardPort;
  get hasDefaultContext(): boolean { return Boolean(this.context || this.driver?.context); }
  get initializedProfileCount(): number { return (this.hasDefaultContext ? 1 : 0) + this.profileContexts.size; }

  constructor(readonly config: AppConfig, readonly audit: AuditLog, readonly capabilities: CapabilityRegistry, driver?: RuntimeDriver) {
    this.driver = driver;
    this.signIns = new SavedSignIns(this, driver?.passwordCipher);
    this.navGate = new NavigationGate(hygieneSettings(config));
    if (!driver) this.networkPool = createNetworkPool(config, event => audit.record({ ...event, actor: SYSTEM_ACTOR }));
    trackGraphics(config, audit);
    this.externalEngines = new ExternalEnginePool(
      config, profile => driver?.poolEndpoint ? driver.poolEndpoint(profile) : this.networkPool!.endpoint(profile),
      detail => audit.record({ action: 'browser.launch', status: 'info', detail }),
      { sessionFetch: profile => this.driver ? this.fetchFor(profile) : undefined, poolRegion: profile => this.poolRegion(profile), poolNode: profile => this.driver?.poolSelection?.(profile) ?? this.networkPool?.selected(profile), newDevice: profile => forgetCookies(this.config, profile), handedOver: taken => this.handedOver?.(taken), useOf: profile => this.useOf?.(profile) ?? {},
        strained: () => this.health?.strain.recent ?? false, unresponsive: engine => noteUnresponsive(this, engine) }
    );
    this.profileReport = new ProfileReport(config, {
      counts: async () => new Map(),
      route: profile => this.driver?.poolSelection?.(profile) ?? this.networkPool?.selected(profile),
      pool: () => this.driver?.poolStatus?.() ?? this.networkPool?.status(),
      sessionFetch: profile => this.fetchFor(profile),
      openContext: () => undefined
    });
    this.actor = capabilities.get<PointerInput, void>(config.capabilities.pointer) as unknown as PointerActor;
    this.clipboard = capabilities.get<ClipboardPasteInput, void>(config.capabilities.clipboard) as ClipboardCapability;
    config.capabilities.keyboard ??= 'action.keyboard.human';
    this.keyboard = (capabilities.list().some(item => item.id === config.capabilities.keyboard)
      ? capabilities.get(config.capabilities.keyboard) : new HumanKeyboard(config.browser.typing)) as unknown as KeyboardActor;
    config.capabilities.pacing ??= 'action.pacing.human';
    config.capabilities.idle ??= 'idle.adaptive';
    this.pacing = (capabilities.list().some(item => item.id === config.capabilities.pacing)
      ? capabilities.get(config.capabilities.pacing) : new HumanPacing(config.browser.pacing)) as unknown as PacingModel;
    this.idle = (capabilities.list().some(item => item.id === config.capabilities.idle)
      ? capabilities.get(config.capabilities.idle) : new AdaptivePlanner()) as unknown as IdlePlanner;
    this.ambient = this.buildIdleController();
    audit.setProfileOf?.(pageId => this.pageProfiles.get(pageId));
    this.scriptsStore = new DeclarativeScriptStore(config.audit.directory);
    this.workspace = new WorkspaceStore(config);
    this.egress = new EgressNavigation({
      config, audit,
      poolNode: profile => this.driver?.poolSelection?.(profile) ?? this.networkPool?.selected(profile),
      healthNode: profile => this.pool?.healthNode?.(profile),
      poolEndpoint: profile => driver?.poolEndpoint ? driver.poolEndpoint(profile) : this.networkPool!.endpoint(profile),
      sessionFetch: profile => driver ? this.fetchFor(profile) : undefined,
      rotate: async profile => await (driver?.poolRotate ? driver.poolRotate(profile) : this.networkPool?.rotate(profile)) ?? false
    }, this);
    registerRuntimeState(this);
  }

  get pool() { return this.driver?.poolControl?.() ?? this.networkPool; }
  /** The region of a profile's managed node, where the exit itself cannot be measured (#60). */
  poolRegion(profile: string): string | undefined { return this.driver?.poolRegion?.(profile) ?? this.networkPool?.region(profile); }

  private buildIdleController(): IdleController {
    return new IdleController(this.config.browser.ambientMouse, {
      target: () => idleTarget(this),
      busy: pageId => this.busyPages.has(pageId),
      // The pointer asks every other second, for days when nobody looks: a no is no act that was refused (#346).
      guard: pageId => { this.assertAllowed(pageId, true); this.writeGuard(pageId); },
      actor: () => this.actor,
      scroll: () => activeScroll(this),
      planner: () => this.idle,
      sinceAgentMs: pageId => Date.now() - (this.observedAt.get(pageId) ?? 0),
      fresh: pageId => this.fresh.get(pageId) ?? [],
      acted: pageId => this.acted.has(pageId),
      open: (pageId, page) => this.opened.onShow(pageId, page, this.refFrames.get(pageId)),
      pinned: pageId => {
        if (this.waiting.has(pageId)) return 'the agent is waiting on this page';
        const page = this.pages.get(pageId);
        let origin = '';
        try { origin = page ? new URL(page.url()).origin : ''; } catch { /* not a URL */ }
        return this.pinnedPages.get(pageId) ?? this.unrestorable.get(origin)
          ?? (origin === `http://${this.config.server.host}:${this.config.server.port}` ? 'Waymark page' : undefined);
      },
      unrestorable: (_pageId, origin, reason) => { this.unrestorable.set(origin, reason); },
      refs: pageId => [...this.refs.get(pageId)?.keys() ?? []].filter(ref => !this.refFrames.get(pageId)?.has(ref))
    }, this.audit);
  }

  get downloads(): DownloadStore {
    this.downloadStore ??= new DownloadStore(this.config.downloads ?? {}, fromRoot(this.config.downloads?.directory ?? './data/downloads'));
    return this.downloadStore;
  }

  keyOf(actor: Actor | undefined): string | undefined {
    if (!actor || (actor.agent === 'unknown' && !actor.session)) return undefined;
    return actor.taskId ? `task:${actor.taskId}` : sessionKey(actor);
  }

  alive(id: number): boolean { const page = this.pages.get(id); return Boolean(page && !page.isClosed()); }

  page(id: number): Page {
    const page = this.pages.get(id);
    if (!page || page.isClosed()) throw this.ops.missingPage(id);
    return page;
  }

  tabsOf(actor: Actor | undefined): number[] {
    if (!actor) return [];
    if (actor.taskId) return [...this.tabOwnership].filter(([id, tab]) => tab.taskId === actor.taskId && this.alive(id)).map(([id]) => id);
    const owned = openedByCaller([...this.openers].map(([id, opener]) => ({ id, openedBy: { agent: opener.agent, session: opener.session } })), actor);
    return owned.map(tab => tab.id).filter(id => this.alive(id)).sort((a, b) => a - b);
  }

  echo(target: ResolvedPage): { page: number; pageFrom?: PageFrom; note?: string } {
    return { page: target.id, ...(target.from !== 'explicit' ? { pageFrom: target.from } : {}), ...(target.note ? { note: target.note } : {}) };
  }

  assertNotPaused(): void {
    if (this.paused) throw new WaymarkError('PAUSED', 'The user has paused automation in Waymark; wait for the user to resume before retrying.');
  }

  /** `asking`: only to know, nothing is about to be done. */
  assertAllowed(pageId: number, asking = false): void {
    this.assertNotPaused();
    try { this.guard(pageId, asking); }
    catch (error) { throw error instanceof WaymarkError ? error : new WaymarkError('HUMAN_TAKEOVER', message(error), { page: pageId }); }
  }

  /** Whether the current caller may still write to this tab; asked again right before each side effect. */
  writeGuard(id: number, closingOwnHelp = false): void { guardWrite(this, id, closingOwnHelp); }

  ownTab(id: number, actor: Actor | undefined): void {
    if (actor) { this.openers.set(id, actor); this.painting.use(id); }
    const task = actor?.taskId ? this.tasks?.get(actor.taskId) : undefined;
    if (!task) return;
    this.tabOwnership.set(id, { taskId: task.id, groupId: task.groupId, lastUsed: Date.now() });
    tellOwner(netLogOf(this.config), this, id);
    this.onTaskTabChange?.(id, 'updated');
  }

  startWork(pageId: number): void {
    // A write drives the tab past the document its last navigation asked for (#13): forget that request.
    this.lastRequestedUrl.delete(pageId); this.lastNavStatus.delete(pageId); this.lastNavFailure.delete(pageId);
    const caller = currentActor();
    const task = caller?.taskId ? this.tasks?.get(caller.taskId) : undefined;
    if (task && caller?.call && this.onWork) {
      const page = this.page(pageId);
      const event = { page, tabId: pageId, taskId: task.id, client: task.client.label, color: taskColor(task.client.kind) };
      this.work.set(caller.call, event);
      this.onWork({ type: 'work:start', workId: caller.call, tabId: pageId, taskId: task.id, client: event.client, color: event.color }, page);
    }
  }

  endWork(key: string): void {
    const event = this.work.get(key);
    if (!event) return;
    this.work.delete(key);
    const { page, ...payload } = event;
    this.onWork?.({ type: 'work:end', workId: key, ...payload }, page);
  }

  /** An agent call is on the page or about to be: it must not be closed. */
  held(pageId: number): boolean { return this.claims.has(pageId); }

  /** Hold a tab at once, before anything is awaited; it stays held until every call that claimed it has let go. */
  async claim(pageId: number, writing = false): Promise<void> {
    if (this.pendingClose?.has(pageId)) throw new WaymarkError('PAGE_CLOSED', this.crashed.has(pageId) ? CRASHED : 'This tab is closing.', { page: pageId });
    this.dialogs?.enter(pageId);
    this.claims.set(pageId, (this.claims.get(pageId) ?? 0) + 1);
    this.painting?.use(pageId);
    try {
      await this.ambient.yield();
      if (writing) this.startWork(pageId);
    } catch (err) {
      this.unclaim(pageId);
      throw err;
    }
    // Not before: idle behaviour gives up bringing a busy page back, and the call would read the page it visited.
    const size = this.busyPages.size;
    this.busyPages.add(pageId);
    if (this.busyPages.size !== size) this.onStatus?.();
    const notice = this.ambient.takeNotice(pageId);
    if (notice) this.idleNotices.set(pageId, notice);
  }

  release(pageId: number, shownLines?: number): void {
    const call = currentActor()?.call;
    if (call) this.endWork(call);
    if (this.unclaim(pageId)) this.onStatus?.();
    // A tab that closed during the call was written about once more since.
    if (this.pages?.has(pageId) === false) { this.ops.forget?.(pageId); return; }
    this.observedAt.set(pageId, Date.now());
    if (shownLines !== undefined) this.shown.set(pageId, shownLines);
  }

  /** One claim fewer; true when that was the last one. */
  private unclaim(pageId: number): boolean {
    const left = (this.claims.get(pageId) ?? 1) - 1;
    if (left > 0) { this.claims.set(pageId, left); return false; }
    this.claims.delete(pageId);
    return this.busyPages.delete(pageId);
  }

  idleNotice(pageId: number): { idle?: IdleNotice; dialogs?: DialogNotice[]; downloads?: DownloadNotice[] } & ReturnType<typeof fileWindowNotice> & ReturnType<typeof appLinkNotice> & ReturnType<Uploads['notice']> {
    const notice = this.idleNotices.get(pageId), page = this.pages.get(pageId);
    this.idleNotices.delete(pageId);
    return { ...(notice ? { idle: notice } : {}), ...this.dialogs.notice(pageId), ...this.pageDownloads.notice(pageId), ...fileWindowNotice(page), ...appLinkNotice(page), ...(page ? this.uploads.notice(page, this.uploadOwner()) : {}) };
  }

  targetIdOf(page: Page) { return this.targets.get(page); }

  async profileOf(pageId: number): Promise<string> {
    const known = this.pageProfiles.get(pageId);
    if (known) return known;
    const page = this.pages.get(pageId);
    if (page && this.driver?.profiles) {
      const target = await this.targetIdOf(page);
      const profile = target ? await this.driver.profiles.profileOf(target).catch(() => undefined) : undefined;
      if (profile && this.pages.get(pageId) === page) { this.pageProfiles.set(pageId, profile); return profile; }
    }
    return DEFAULT_PROFILE;
  }

  jarFor(profile: string): Promise<CookieJar> { return resolveProfileCookieJar(this, profile); }

  /** The desktop app's network stack on a profile's route, where there is one (see ownRequests). */
  fetchFor(profile: string): typeof fetch | undefined { return profile === DEFAULT_PROFILE ? this.driver?.fetch : this.driver?.profiles?.fetch?.(profile); }

  /** Why the proxy may be the reason that an address failed: by an error, or by the status a proxy gives in place of the site. */
  proxyDetails(pageId: number, address: string | undefined, failure: { error?: unknown; status?: number }) {
    return proxyReason(this.config, () => this.profileOf(pageId), address, { ...failure, startedWith: profile => this.directHostsAtStart(profile) });
  }
  /** Hosts around the proxy that the default profile's own browser was started with (server mode). */
  defaultDirectHosts?: string[];
  /** The hosts that go around the proxy in the running browser of a profile. Undefined: none runs, or it takes a changed list at once, as the app's window does. */
  directHostsAtStart(profile: string): string[] | undefined {
    return this.externalEngines?.directHostsAtStart?.(profile) ?? (profile === DEFAULT_PROFILE && !this.driver && this.context ? this.defaultDirectHosts : undefined);
  }

  captureOpts(page: Page) {
    return { isExternal: this.externalEngines.has(page), targetIdOf: (target: Page) => this.targetIdOf(target), driverCapture: this.driver?.capture };
  }

  async captureDone(page: Page): Promise<void> { await this.capturing.get(page); }

  async capturePage(page: Page, event: AuditEvent): Promise<void> {
    const options = this.config.audit;
    if (!options.captureScreenshots || options.mode === 'off' || page.isClosed() || this.capturing.has(page)) return;
    const shown = this.driver?.activeShellTab?.(), taskId = event.actor?.taskId;
    if (!wantsThumbnail(this.uiConfigStore?.get().thumbnailPolicy ?? 'auto', {
      failed: event.status === 'failure', visible: event.pageId !== undefined && shown !== undefined && this.shellIds.get(event.pageId) === shown,
      busyTabs: this.busyPages.size, sinceLastMs: taskId ? Date.now() - (this.lastThumbnailAt.get(taskId) ?? 0) : Infinity
    })) return;
    if (event.actor?.taskId) this.lastThumbnailAt.set(event.actor.taskId, Date.now());
    if (event.pageId !== undefined && page.url() && !page.url().startsWith('about:blank')) this.lastShotUrl.set(event.pageId, page.url());
    const done = captureAuditBytes(page, options.screenshotQuality ?? 60, this.captureOpts(page))
      .then(bytes => {
        if (!bytes) return;
        const name = this.audit.saveScreenshotAsync(event.id, bytes);
        if (name) {
          this.audit.attachScreenshot(event, name);
          if (event.actor?.taskId) this.tasks?.addThumbnail(event.actor.taskId, name);
        }
      })
      .catch(() => undefined)
      .finally(() => this.capturing.delete(page));
    this.capturing.set(page, done);
  }

  async pointerInvoke(input: PointerInput): Promise<void> {
    const meter = meters.getStore();
    if (meter) { meter.pointerPaths++; meter.clicks++; }
    await pressPointer(this.actor, input, this.shellIds.get(this.ids.get(input.page) ?? -1));
    await this.pointerOverlay.update(input.page, this.ids.get(input.page), input.x, input.y, 'click', Boolean(this.config.browser.showAgentPointer));
  }

  async pointerMove(input: PointerInput, purpose?: 'click' | 'hover' | 'ambient'): Promise<void> {
    const meter = meters.getStore();
    if (meter) meter.pointerPaths++;
    await glidePointer(this.actor, { ...input, signal: input.signal ?? callSignal() }, purpose);
    await this.pointerOverlay.update(input.page, this.ids.get(input.page), input.x, input.y, purpose ?? 'hover', Boolean(this.config.browser.showAgentPointer));
  }

  keyboardFor(page: Page, forceFast?: boolean): KeyboardActor {
    const useFast = forceFast ?? matchesSite(page.url(), this.config.browser.fastInputSites);
    if (!useFast || this.keyboard.manifest.id === 'action.keyboard.fast') return this.keyboard;
    this.fastKeyboard ??= (this.capabilities.list().some(item => item.id === 'action.keyboard.fast')
      ? this.capabilities.get('action.keyboard.fast') : new FastKeyboard()) as unknown as KeyboardActor;
    return this.fastKeyboard;
  }

  async typeText(page: Page, text: string, context?: KeyboardContext): Promise<void> {
    return typeOnPage(this, page, text, context);
  }

  async pace(context: PauseContext): Promise<number> {
    const ms = await samplePause(this, context), meter = meters.getStore();
    if (ms > 0) await abortableSleep(ms, callSignal());
    if (meter) meter.pacedMs += ms;
    return ms;
  }

  timeout(): number { return limitMs(this.config.browser.actionTimeoutMs ?? 5000); }
  resolveExecutable(): string | undefined { return resolveBrowserExecutable(this.config.browser.executablePath); }
  uploadOwner(): string { return this.keyOf(currentActor()) ?? 'unidentified'; }
  degradedError(): WaymarkError { return degradedError(this); }
  openFailed(pageId: number, error: unknown): WaymarkError { return buildOpenFailedError(pageId, error); }
  lastSuccessfulActionId(pageId: number): string | undefined { return this.audit.list(1, e => e.status === 'success' && e.pageId === pageId)[0]?.id; }
  unlessDisconnected(error: unknown, epoch: number, pageId: number): unknown { return cutOffStep(this, error, epoch, pageId); }
}
