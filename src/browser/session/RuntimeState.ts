import { AsyncLocalStorage } from 'node:async_hooks';
import type { BrowserContext, CDPSession, Frame, Page } from 'playwright-core';
import { currentActor, LOCAL_UI_ACTOR, openedByCaller, SYSTEM_ACTOR, type Actor } from '../../audit/Actor.js';
import { AuditLog, redactUrl, sessionKey, type AuditEvent } from '../../audit/AuditLog.js';
import { CapabilityRegistry } from '../../capabilities/CapabilityRegistry.js';
import { FastKeyboard, HumanKeyboard } from '../../capabilities/providers/HumanKeyboard.js';
import { AdaptivePlanner } from '../../capabilities/providers/IdlePlanners.js';
import { clampDelay, HumanPacing } from '../../capabilities/providers/Pacing.js';
import { CAPABILITY_SLOTS, fitsSlot, type CapabilitySlot } from '../../capabilities/slots.js';
import type { ClipboardCapability, ClipboardPasteInput } from '../../capabilities/ClipboardProvider.js';
import { hygieneSettings, type AppConfig, type ChallengeSummary, type IdlePlanner, type KeyboardActor, type KeyboardContext, type PacingContext, type PacingModel, type PageSummary, type PointerActor, type PointerInput, type ReadyWhenSpec, type RefInfo, type TypingCadenceOptions, type TypingSpeedTier } from '../../core/options.js';
import { fromRoot } from '../../core/paths.js';
import type { UiConfigStore } from '../../core/uiConfig.js';
import type { CloseFilter, HumanHelpPort, TabOwnership, TaskStorePort } from '../../core/taskPorts.js';
import { WaymarkError } from '../../errors.js';
import { checkProfile, DEFAULT_PROFILE, profileNames } from '../../profiles.js';
import type { AgentPointerPosition } from '../AgentPointer.js';
import { AgentPointerOverlay } from '../AgentPointer.js';
import { AuthProbe, type CookieJar } from '../AuthProbe.js';
import { DeclarativeScriptStore } from '../DeclarativeScripts.js';
import { DownloadStore } from '../Downloads.js';
import { ExternalEnginePool } from '../engine/ExternalEngines.js';
import { IdleController, type IdleNotice } from '../IdleController.js';
import { InputLanes } from '../InputMutex.js';
import { TargetCache } from './TargetCache.js';
import { captureAuditBytes } from '../media/screenshots.js';
import { wantsThumbnail } from '../media/thumbnailPolicy.js';
import { Uploads } from '../media/Uploads.js';
import { ProfileReport } from '../network/ProfileReport.js';
import { NavigationTracker } from '../network/navTracker.js';
import type { TypedNavFailure } from '../network/navError.js';
import { failedProxyRoute, profileCookieJar, requireUnproxied } from '../network/ProfileTransport.js';
import { type CloseReason, type Notice, type PageFrom, type PageRef, type Tombstone } from '../PageRef.js';
import { SessionPerceptionCache, type SnapshotLines } from '../perception/snapshotDiff.js';
import type { TargetQuery } from '../perception/isolatedTarget.js';
import { buildOpenFailedError, matchesSite, message, resolveBrowserExecutable } from '../runtimeHelpers.js';
import { WorkspaceStore, type LazyTabState } from '../WorkspaceStore.js';
import { resolveActionTyping } from '../actions/typingResolver.js';
import type { ExpectSpec } from '../Expect.js';
import type { PdfOptions } from '../media/Pdf.js';
import type { UserDataLockHandle } from '../../core/userDataLock.js';
import { NavigationGate } from '../hygiene/NavigationGate.js';
import type { ProcessMetric, SelfHealthMonitor } from '../hygiene/SelfHealthMonitor.js';
import type { CommitNavOptions, CommitNavResult, NavOutcome } from './ReadinessWaiter.js';

export interface InputMeter { pointerPaths: number; clicks: number; keystrokes: number; pastes: number; pacedMs: number; typingTier?: TypingSpeedTier; repaired?: boolean }
export const meters = new AsyncLocalStorage<InputMeter>();
export const newMeter = (): InputMeter => ({ pointerPaths: 0, clicks: 0, keystrokes: 0, pastes: 0, pacedMs: 0 });

export interface BrowserWindowLike { shown: boolean; width: number; height: number }
export interface ViewportPoint { x: number; y: number }
export interface ResolvedPage { id: number; from: PageFrom; note?: string }
export interface WorkEvent { type: 'work:start' | 'work:end'; workId: string; tabId: number; taskId: string; client: string; color: string }
export interface FrameInfo { frame: number; url: string; name: string; refs: number }
export type ActInput = TargetQuery & {
  page?: PageRef; kind: 'click' | 'fill' | 'press' | 'scroll' | 'hover' | 'paste' | 'copy' | 'select' | 'type' | 'drag';
  ref?: string; find?: TargetQuery; target?: TargetQuery; expect?: ExpectSpec; fields?: Array<{ ref: string; value: string }>;
  value?: string; key?: string; direction?: 'up' | 'down' | 'left' | 'right'; amount?: number;
  to?: string | ViewportPoint; from?: ViewportPoint; dx?: number; dy?: number; speed?: TypingSpeedTier; typing?: Partial<TypingCadenceOptions>; caret?: 'end' | 'start' | 'keep';
};
export type ActOn = ActInput & { page: number };

export interface RuntimeDriver {
  login?: import('../login/ProtectedClick.js').LoginDriver;
  context: BrowserContext;
  close(): Promise<void>;
  reconnect?(signal: AbortSignal): Promise<BrowserContext>;
  fetch?: typeof fetch;
  windowState?(): Promise<{ shown: boolean; width: number; height: number }>;
  capture?(targetId: string, params: Record<string, unknown>): Promise<string>;
  printPdf?(targetId: string, options: PdfOptions): Promise<Buffer>;
  profiles?: { profileOf(targetId: string): Promise<string | undefined>; cookies(profile: string, op: 'get' | 'set' | 'clear', arg?: unknown): Promise<unknown>; fetch?(profile: string): typeof fetch };
  /** Electron's app.getAppMetrics() (issue #11): the shell's real process list for /api/health. */
  appMetrics?(): ProcessMetric[];
  /** Currently visible native tab webContents.id in the desktop window (#20, #21). */
  reconfigureProfile?(name: string): Promise<void>;
  isWindowed?(shellId: number): boolean;
  activeShellTab?(): number | undefined;
  /** Flush stale socket pools and re-apply profile proxies after OS resume or network change (#16). */
  resetNetworkSessions?(mode: 'resume' | 'network_change'): Promise<void>;
}

/** A tab whose profile context or WebContentsView hygiene parked (#11, #20): no page until the next call that names it. */
export interface ParkedTab extends LazyTabState { profile: string; opener?: Actor; ownership?: TabOwnership; wholeContext?: boolean }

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

export const CONNECTION_LOST = 'The browser connection was lost while this step ran (the computer slept, or the browser stopped answering)';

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
  pageCrashed(id: number): void;
  listPages(): Promise<PageSummary[]>;
  enter(pageRef: PageRef | undefined, intent: 'read' | 'write' | 'navigate', options?: { url?: string }): Promise<ResolvedPage>;
  resolvePage(pageRef: PageRef | undefined, intent: 'read' | 'write' | 'navigate', options?: { url?: string }): Promise<ResolvedPage>;
  missingPage(id: number): WaymarkError;
  openForCaller(via: string, profile?: string): Promise<ResolvedPage>;
  goto(page: Page, url: string, profile?: string, options?: CommitNavOptions): Promise<CommitNavResult | undefined>;
  newPage(url: string, profile?: string, claim?: (id: number) => Promise<void>, navOptions?: { readyWhen?: ReadyWhenSpec; readinessMs?: number }): Promise<PageSummary & NavOutcome>;
  closeTab(pageId: number, shouldClose?: () => boolean): Promise<{ closed: number }>;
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
  readonly autoReusedHosts = new Set<string>();
  tasks?: TaskStorePort;
  humanHelp?: HumanHelpPort;
  readonly tabOwnership = new Map<number, TabOwnership>();
  readonly takeover = new Set<string>();
  readonly tabTakeovers = new Set<number>();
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
  readonly externalEngines: ExternalEnginePool;
  readonly profileReport: ProfileReport;
  pageFactory?: (url: string, profile?: string) => Promise<Page>;
  handleNavigation?: (page: Page, url: string) => Promise<boolean>;
  pageActivator?: (page: Page) => Promise<void>;
  pageCloser?: (page: Page) => Promise<void>;
  canClaimPopup?: (page: Page, source: Page) => Promise<boolean>;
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
  readonly observedAt = new Map<number, number>();
  readonly shown = new Map<number, number>();
  readonly fresh = new Map<number, string[]>();
  readonly pinnedPages = new Map<number, string>();
  readonly waiting = new Set<number>();
  readonly unrestorable = new Map<string, string>();
  agentPage = 0;
  guard: (pageId: number) => void = () => undefined;
  paused = false;
  settledHook: (pageId: number) => Promise<unknown> = async () => null;
  recheckHook: (pageId: number) => Promise<ChallengeSummary | undefined> = async () => undefined;
  challengeOpen: (pageId: number) => boolean = () => false;
  cancelChallengeOnClose: (pageId: number) => void = () => undefined;
  readonly refFrames = new Map<number, Map<string, Frame>>();
  readonly frameSeq = new Map<number, number>();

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
  closing = false;
  lastCall = Date.now();
  disconnects = 0;
  readonly focus = new Map<string, number>();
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
  readonly lastNavFailure = new Map<number, TypedNavFailure>();
  readonly navTracker: NavigationTracker;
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
  readonly navGate: NavigationGate;
  uiConfigStore?: UiConfigStore;
  lifecycleCheck?: (intent: 'read' | 'navigate' | 'write') => void;
  readonly lastThumbnailAt = new Map<string, number>();
  health?: SelfHealthMonitor;
  shards?: ShardPort;
  get hasDefaultContext(): boolean { return Boolean(this.context || this.driver?.context); }
  get initializedProfileCount(): number { return (this.hasDefaultContext ? 1 : 0) + this.profileContexts.size; }

  constructor(readonly config: AppConfig, readonly audit: AuditLog, readonly capabilities: CapabilityRegistry, driver?: RuntimeDriver) {
    this.driver = driver;
    this.navGate = new NavigationGate(hygieneSettings(config));
    this.externalEngines = new ExternalEnginePool(
      config,
      detail => audit.record({ action: 'browser.launch', status: 'info', detail })
    );
    this.profileReport = new ProfileReport(config, {
      counts: async () => new Map()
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
    this.navTracker = new NavigationTracker(config, this);
  }

  private buildIdleController(): IdleController {
    return new IdleController(this.config.browser.ambientMouse, {
      target: () => {
        const operated = this.pages.get(this.agentPage);
        const id = operated && !operated.isClosed() ? this.agentPage : this.activePage;
        const page = this.pages.get(id);
        return page ? { id, page } : undefined;
      },
      busy: pageId => this.busyPages.has(pageId),
      guard: pageId => { this.assertAllowed(pageId); this.writeGuard(pageId); },
      actor: () => this.actor,
      planner: () => this.idle,
      sinceAgentMs: pageId => Date.now() - (this.observedAt.get(pageId) ?? 0),
      fresh: pageId => this.fresh.get(pageId) ?? [],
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

  assertAllowed(pageId: number): void {
    this.assertNotPaused();
    try { this.guard(pageId); }
    catch (error) { throw error instanceof WaymarkError ? error : new WaymarkError('HUMAN_TAKEOVER', message(error), { page: pageId }); }
  }

  writeGuard(id: number, closingOwnChallenge = false): void {
    const actor = currentActor();
    if (actor) actor.pageUsed = id;
    if (actor?.source === 'local-ui' || actor?.source === 'system') return;
    const awaiting = this.humanHelp?.awaitingAccount?.(id);
    if (awaiting) throw new WaymarkError('HUMAN_TAKEOVER', 'The host must re-check the signed-in account before continuing.', { page: id, helpId: awaiting.id });
    const help = this.humanHelp?.pending(id);
    if (help && !(closingOwnChallenge && help.challengeId)) throw new WaymarkError('HUMAN_TAKEOVER', help.reason, { page: id, helpId: help.id });
    if (this.tabTakeovers.has(id)) throw new WaymarkError('HUMAN_TAKEOVER', 'The operator is holding this tab.', { page: id });
    if (!actor?.taskId) return;
    const task = this.tasks?.get(actor.taskId);
    if (task && (! (task.status === 'working' || task.status === 'waiting_human') || this.takeover.has(task.id))) {
      throw new WaymarkError(task.status === 'stopped' ? 'TASK_STOPPED' : 'HUMAN_TAKEOVER', 'Task writes are paused.', { page: id });
    }
    const ownerId = this.tabOwnership.get(id)?.taskId;
    if (ownerId === actor.taskId) return;
    const owner = ownerId ? this.tasks?.get(ownerId) : undefined;
    const warning = owner ? `This is a tab belonging to ${owner.name}.` : 'This is a user tab.';
    if (!actor.warnings?.includes(warning)) {
      actor.warnings?.push(warning);
      this.audit.record({ pageId: id, action: 'tabs.cross_task', status: 'warning', detail: { ownerTaskId: ownerId, refused: this.config.taskSettings?.forbidCrossTask ?? false } });
    }
    if (this.config.taskSettings?.forbidCrossTask) throw new WaymarkError('TAB_OWNED_BY_OTHER_TASK', warning, { page: id, taskId: ownerId });
  }

  ownTab(id: number, actor: Actor | undefined): void {
    if (actor) this.openers.set(id, actor);
    const task = actor?.taskId ? this.tasks?.get(actor.taskId) : undefined;
    if (!task) return;
    this.tabOwnership.set(id, { taskId: task.id, groupId: task.groupId, lastUsed: Date.now() });
    this.onTaskTabChange?.(id, 'updated');
  }

  startWork(pageId: number): void {
    // A write drives the tab past the document its last navigation asked for (#13): forget that request.
    this.lastRequestedUrl.delete(pageId); this.lastNavStatus.delete(pageId); this.lastNavFailure.delete(pageId);
    const caller = currentActor();
    const task = caller?.taskId ? this.tasks?.get(caller.taskId) : undefined;
    if (task && caller?.call && this.onWork) {
      const page = this.page(pageId);
      const colors: Record<string, string> = { 'claude-code': '#C36346', codex: '#267963', cursor: '#6454A7', vscode: '#2176BA', workbuddy: '#9C3C86', cli: '#6C6D30', unknown: '#626F7D' };
      const event = { page, tabId: pageId, taskId: task.id, client: task.client.label, color: colors[task.client.kind] ?? '#626F7D' };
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
    if (this.pendingClose?.has(pageId)) throw new WaymarkError('PAGE_CLOSED', 'This tab is closing.', { page: pageId });
    this.claims.set(pageId, (this.claims.get(pageId) ?? 0) + 1);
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

  idleNotice(pageId: number): { idle?: IdleNotice } {
    const notice = this.idleNotices.get(pageId);
    if (!notice) return {};
    this.idleNotices.delete(pageId);
    return { idle: notice };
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

  async jarFor(profile: string): Promise<CookieJar> {
    const ext = this.externalEngines.contextIfOpen(profile);
    if (ext) return ext;
    if (profile === DEFAULT_PROFILE || !this.driver) return await this.ops.contextFor(profile);
    return profileCookieJar(profile, this.driver.profiles?.cookies);
  }

  fetchFor(profile: string, address?: string): typeof fetch | undefined {
    if (this.driver) return profile === DEFAULT_PROFILE ? this.driver.fetch : this.driver.profiles?.fetch?.(profile);
    if (address) requireUnproxied(this.config, profile, address);
    return undefined;
  }

  proxyDetails(pageId: number, address: string | undefined, error: unknown) {
    return failedProxyRoute(this.config, () => this.profileOf(pageId), address, message(error));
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
    await this.actor.invoke(input);
    await this.pointerOverlay.update(input.page, this.ids.get(input.page), input.x, input.y, 'click', Boolean(this.config.browser.showAgentPointer));
  }

  async pointerMove(input: PointerInput, purpose?: 'click' | 'hover' | 'ambient'): Promise<void> {
    const meter = meters.getStore();
    if (meter) meter.pointerPaths++;
    await this.actor.move(input, purpose);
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
    const pageId = this.ids.get(page);
    const profile = context?.profile ?? (pageId !== undefined ? await this.profileOf(pageId) : DEFAULT_PROFILE);
    const url = context?.url ?? page.url();
    const resolved = resolveActionTyping(this.config, profile, url, context?.speed, context?.typing);
    const meter = meters.getStore();
    if (meter) { meter.keystrokes += [...text].length; meter.typingTier = resolved.effectiveTier; }
    const actor = this.keyboardFor(page, resolved.preferFastProvider);
    await actor.type(page, text, { ...context, speed: resolved.speed, typing: resolved.typing, profile, url });
  }

  async pace(context: Omit<PacingContext, 'sinceObservedMs' | 'shownLines'> & { pageId: number }): Promise<number> {
    const { pageId, ...rest } = context;
    const observed = this.observedAt.get(pageId);
    const full: PacingContext = { ...rest, sinceObservedMs: observed === undefined ? 60000 : Date.now() - observed, shownLines: this.shown.get(pageId) ?? 0 };
    let ms = 0;
    try { ms = clampDelay(await this.pacing.delay(full)); } catch { ms = 0; }
    if (ms > 0) await new Promise(resolve => setTimeout(resolve, Math.round(ms)));
    const meter = meters.getStore();
    if (meter) meter.pacedMs += Math.round(ms);
    return Math.round(ms);
  }

  timeout(): number { return this.config.browser.actionTimeoutMs ?? 5000; }
  resolveExecutable(): string | undefined { return resolveBrowserExecutable(this.config.browser.executablePath); }
  uploadOwner(): string { return this.keyOf(currentActor()) ?? 'unidentified'; }
  degradedError(): WaymarkError { return new WaymarkError('BROWSER_DEGRADED', `${this.connectionFailed}. Waymark retries recovery in the background.`, { degraded: true }); }
  openFailed(pageId: number, error: unknown): WaymarkError { return buildOpenFailedError(pageId, error); }
  lastSuccessfulActionId(): string | undefined { return this.audit.list(20).find(e => e.status === 'success' && e.pageId)?.id; }
  unlessDisconnected(error: unknown, epoch: number, pageId: number): unknown {
    if (this.disconnects === epoch) return error;
    return new WaymarkError('CONNECTION_LOST', `${CONNECTION_LOST}. Waymark reconnected but did not repeat the step, which may or may not have taken effect: take a snapshot of page ${pageId} before doing it again.`, { page: pageId, mayHaveTakenEffect: true });
  }
}
