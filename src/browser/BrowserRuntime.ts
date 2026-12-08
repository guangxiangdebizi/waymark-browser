import { chromium, type BrowserContext, type CDPSession, type Frame, type Page } from 'playwright-core';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import type { AppConfig, ChallengeSummary, PageSummary, RefInfo, SnapshotResult } from '../types.js';
import { fromRoot } from '../config.js';
import { primaryModifier } from '../platform.js';
import { AuditLog, redactUrl, sessionKey } from '../audit/AuditLog.js';
import type { PointerActor, PointerInput } from './InputActor.js';
import type { CapabilityRegistry } from '../capabilities/CapabilityRegistry.js';
import type { ClipboardCapability, ClipboardPasteInput } from '../capabilities/ClipboardProvider.js';
import { IdleController, type IdleNotice, type IdlePlanner } from './IdleController.js';
import { DownloadStore, type DownloadRecord } from './Downloads.js';
import { AdaptivePlanner } from './IdlePlanners.js';
import { HumanPacing, clampDelay, looksLikeCommit, type PacingContext, type PacingModel } from './Pacing.js';
import { CAPABILITY_SLOTS, fitsSlot, type CapabilitySlot } from '../capabilities/slots.js';
import { FastKeyboard, HumanKeyboard, type KeyboardActor } from './HumanKeyboard.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { currentActor, LOCAL_UI_ACTOR, openedByCaller, runAs, SYSTEM_ACTOR, type Actor } from '../audit/Actor.js';
import { errorPayload, WaymarkError, usage } from '../errors.js';
import { activeTask, taskColor, type TaskStore } from '../tasks/TaskStore.js';
import { describeTab, matchesCloseFilter, partitionTabs, type CloseFilter, type TabOwnership } from '../tasks/tabs.js';
import type { HumanHelp } from '../tasks/HumanHelp.js';
import { taskDefaults } from '../tasks/settings.js';
import { recover, RECOVERY_BUDGET_MS, SELF_HEAL_MS } from './Recovery.js';
import { closedMessage, parsePageRef, publicReason, type CloseReason, type Notice, type PageFrom, type PageRef, type Tombstone } from './PageRef.js';
import { hasShellTargets, onShellTabEnd, shellIdForTarget, type ShellTabEvent } from './TabEvents.js';
import type { WaitSpec } from '../mcp/normalize.js';
import { DEFAULT_UPLOAD_BYTES, Uploads, validateFiles } from './media/Uploads.js';
import { compareSnapshotLines, type SnapshotLines } from './perception/snapshotDiff.js';
import { savePagePdf, type PdfOptions } from './media/Pdf.js';
import { recordVisit } from './history.js';

/** What the local automation layer did for one agent step, so the dashboard can count it. */
export interface InputMeter { pointerPaths: number; clicks: number; keystrokes: number; pastes: number; pacedMs: number }
const meters = new AsyncLocalStorage<InputMeter>();
const newMeter = (): InputMeter => ({ pointerPaths: 0, clicks: 0, keystrokes: 0, pastes: 0, pacedMs: 0 });
import { domainMatches, readCdpCookies, toPlaywright, type CookieRecord } from './Cookies.js';
import { dragTo, release } from './HumanDrag.js';
import { AuthProbe, type AuthCheckInput, type AuthStatusResult, type CookieJar } from './AuthProbe.js';
import { cookieRestoreInfo } from './Cookies.js';
import { DEFAULT_PROFILE, PROXY_ERRORS, ProfileConfigError, checkProfile, describeProfiles, describeRoute, pacUrl, profileDir, profileNames, profileSettings, proxyPlan, routeFor, usesProxy } from '../profiles.js';

export interface ActInput {
  /** A tab id or a PageRef word; left out, the caller's current tab (see resolvePage). */
  page?: PageRef;
  kind: 'click' | 'fill' | 'press' | 'scroll' | 'hover' | 'paste' | 'copy' | 'select' | 'type' | 'drag';
  ref?: string;
  fields?: Array<{ ref: string; value: string }>;
  value?: string;
  key?: string;
  direction?: 'up' | 'down' | 'left' | 'right';
  amount?: number;
  /** drag: where to let go, a ref or a point in the viewport (CSS pixels from its top left corner). */
  to?: string | ViewportPoint;
  /** drag: where to press when no ref is given (viewport CSS pixels). */
  from?: ViewportPoint;
  /** drag: let go this many CSS pixels from where it pressed, instead of at `to`. */
  dx?: number;
  dy?: number;
}

/** A point in the page's viewport, in CSS pixels from its top left corner (frames included: one coordinate space). */
export interface ViewportPoint { x: number; y: number }

/**
 * A browser the runtime attaches to instead of launching (the Electron app). `reconnect` connects again to the same
 * browser after its DevTools connection dropped (sleep/wake): tabs keep their ids and refs, matched by target id.
 */
export interface RuntimeDriver {
  context: BrowserContext; close(): Promise<void>; reconnect?(): Promise<BrowserContext>;
  /** fetch() over the browser's network stack (proxy, cookies and TLS of the tabs), for auth_status and downloads. */
  fetch?: typeof fetch;
  /** Whether the desktop window shows its pages, and their size; pages that load while it does not are sized here. */
  windowState?(): Promise<{ shown: boolean; width: number; height: number }>;
  /** Page.captureScreenshot through the tab's own DevTools client (base64), for tabs captured while the window is out of sight. */
  capture?(targetId: string, params: Record<string, unknown>): Promise<string>;
  printPdf?(targetId: string, options: PdfOptions): Promise<Buffer>;
  /**
   * Named profiles in the desktop app (docs/profiles.md): the profile of a tab, a profile's cookies, and fetch() over
   * its session. Pages of every profile reach the runtime through the one DevTools context; storage does not, so
   * cookies of a named profile go through the shell.
   */
  profiles?: { profileOf(targetId: string): Promise<string | undefined>; cookies(profile: string, op: 'get' | 'set' | 'clear', arg?: unknown): Promise<unknown>; fetch?(profile: string): typeof fetch };
}

/** An act input whose tab has been resolved to an id. */
type ActOn = ActInput & { page: number };

/** The tab a call resolved to, and how (results echo both as page and pageFrom). */
export interface ResolvedPage { id: number; from: PageFrom; note?: string }
export interface WorkEvent { type: 'work:start' | 'work:end'; workId: string; tabId: number; taskId: string; client: string; color: string }

/** Kept for this long, at most this many: enough to explain a closed tab to the agents that used it. */
const TOMBSTONE_MS = 24 * 3600 * 1000;
const TOMBSTONE_LIMIT = 200;
const NOTICE_LIMIT = 10;

/** Error for a step that was running when the DevTools connection dropped; it is never repeated automatically. */
export const CONNECTION_LOST = 'The browser connection was lost while this step ran (the computer slept, or the browser stopped answering)';

export class BrowserRuntime {
  private readonly uploads = new Uploads();
  private readonly lastCapture = new Map<number, SnapshotLines>();
  tasks?: TaskStore;
  humanHelp?: HumanHelp;
  readonly tabOwnership = new Map<number, TabOwnership>();
  private readonly takeover = new Set<string>();
  private readonly tabTakeovers = new Set<number>();
  onTaskTabChange?: (pageId: number, action: 'updated' | 'closed') => void;
  onWork?: (event: WorkEvent, page: Page) => void;
  onStatus?: () => void;
  onTakeover?: () => void;
  private readonly work = new Map<string, { page: Page; tabId: number; taskId: string; client: string; color: string }>();

  get taskSettings() { return this.config.taskSettings ?? taskDefaults; }
  isDegraded(): boolean { return Boolean(this.connectionFailed); }
  shellTabOf(pageId: number): number | undefined { return this.shellIds.get(pageId); }
  pageLocation(pageId: number): { origin?: string; title?: string } {
    let origin: string | undefined;
    try {
      const url = new URL(this.pages.get(pageId)?.url() ?? '');
      if (url.protocol === 'http:' || url.protocol === 'https:') origin = url.origin;
    } catch { /* no committed URL */ }
    return { origin, title: this.titles.get(pageId) };
  }

  markUserTab(shellId: number, detach = false): void {
    for (const [id, native] of this.shellIds) {
      if (shellId !== native) continue;
      const entry = this.tabOwnership.get(id);
      if (entry) {
        entry.touched = true;
        if (detach) delete entry.groupId;
        this.onTaskTabChange?.(id, 'updated');
      }
      break;
    }
  }

  setTaskTakeover(taskId: string, held: boolean): boolean {
    if (!this.tasks?.get(taskId)) return false;
    if (held) {
      this.takeover.add(taskId);
      for (const [key, event] of this.work) if (event.taskId === taskId) this.endWork(key);
    } else this.takeover.delete(taskId);
    this.onTakeover?.();
    return true;
  }

  isTaskTakenOver(taskId: string): boolean { return this.takeover.has(taskId); }
  setTabTakeover(pageId: number, held: boolean): boolean {
    const taskId = this.tabOwnership.get(pageId)?.taskId;
    const task = taskId ? this.tasks?.get(taskId) : undefined;
    if (!this.alive(pageId) || !task || !activeTask(task)) return false;
    if (held) {
      this.tabTakeovers.add(pageId);
      for (const [key, event] of this.work) if (event.tabId === pageId) this.endWork(key);
    } else this.tabTakeovers.delete(pageId);
    this.onTakeover?.();
    return true;
  }

  isTabTakenOver(pageId: number): boolean { return this.tabTakeovers.has(pageId); }

  clearTaskTakeovers(taskId: string): void {
    let changed = this.takeover.delete(taskId);
    for (const [id, tab] of this.tabOwnership) if (tab.taskId === taskId) changed = this.tabTakeovers.delete(id) || changed;
    if (changed) this.onTakeover?.();
  }
  assertTaskTabWrite(id: number): void { this.writeGuard(id); this.assertNotPaused(); }

  async setGroupMembership(page: PageRef | undefined, taskId: string, groupId?: string) {
    if (page === undefined) throw usage('A tab id is required to change its group.');
    await this.launch();
    this.assertNotPaused();
    const { id } = await this.resolvePage(page, 'write');
    const tab = this.tabOwnership.get(id);
    if (tab?.taskId !== taskId || tab.groupId && tab.groupId !== this.tasks?.get(taskId)?.groupId) {
      throw new WaymarkError('TAB_OWNED_BY_OTHER_TASK', 'Only tabs belonging to your task can be moved.');
    }
    this.assertTaskTabWrite(id);
    this.assertAllowed(id);
    if (groupId === undefined) delete tab.groupId;
    else tab.groupId = groupId;
    this.onTaskTabChange?.(id, 'updated');
    return id;
  }

  async watchTask(taskId: string, page?: number): Promise<number | undefined> {
    const latest = page ?? this.tasks?.page(taskId);
    const id = latest !== undefined && this.alive(latest) ? latest :
      [...this.tabOwnership].filter(([id, entry]) => entry.taskId === taskId && this.alive(id)).sort((a, b) => b[1].lastUsed - a[1].lastUsed)[0]?.[0];
    if (id !== undefined) await runAs(LOCAL_UI_ACTOR, () => this.tabs('active', id));
    return id;
  }

  async tidyTask(taskId: string): Promise<number[]> {
    const closed: number[] = [];
    for (const [id, entry] of this.tabOwnership) {
      if (entry.taskId !== taskId || !entry.groupId || entry.touched || !this.alive(id)) continue;
      try { await runAs(SYSTEM_ACTOR, () => this.closeTab(id)); closed.push(id); }
      catch (error) { this.audit.record({ pageId: id, action: 'task.tidy', status: 'warning', error: message(error), detail: { taskId } }); }
    }
    return closed;
  }

  async taskTabs(taskId?: string, profile?: string, mine?: boolean) {
    await this.launch().catch(error => { if (!this.isDegraded()) throw error; });
    const pages = this.isDegraded()
      ? [...this.pages].map(([id, page]) => ({ id, url: page.url(), title: this.titles.get(id) ?? '', active: id === this.activePage, profile: this.pageProfiles.get(id) }))
      : await this.listPages();
    const sections = partitionTabs(pages.filter(page => profile === undefined || (page.profile ?? DEFAULT_PROFILE) === profile)
      .map(page => describeTab(page, this.tabOwnership.get(page.id), this.tasks)), taskId, this.isDegraded());
    return mine ? { ...sections, otherAgents: [], user: [] } : sections;
  }

  private ownTab(id: number, actor: Actor | undefined): void {
    if (actor) this.openers.set(id, actor);
    const task = actor?.taskId ? this.tasks?.get(actor.taskId) : undefined;
    if (!task) return;
    this.tabOwnership.set(id, { taskId: task.id, groupId: task.groupId, lastUsed: Date.now() });
    this.onTaskTabChange?.(id, 'updated');
  }

  private writeGuard(id: number): void {
    const actor = currentActor();
    if (actor) actor.pageUsed = id;
    if (actor?.source === 'local-ui' || actor?.source === 'system') return;
    const help = this.humanHelp?.pending(id);
    if (help) throw new WaymarkError('HUMAN_TAKEOVER', help.reason, { page: id, helpId: help.id });
    if (this.tabTakeovers.has(id)) throw new WaymarkError('HUMAN_TAKEOVER', 'The operator is holding this tab.', { page: id });
    if (!actor?.taskId) return;
    const task = this.tasks?.get(actor.taskId);
    if (task && (!activeTask(task) || this.takeover.has(task.id))) throw new WaymarkError(task.status === 'stopped' ? 'TASK_STOPPED' : 'HUMAN_TAKEOVER', 'Task writes are paused.', { page: id });
    const ownerId = this.tabOwnership.get(id)?.taskId;
    if (ownerId === actor.taskId) return;
    const owner = ownerId ? this.tasks?.get(ownerId) : undefined;
    const warning = owner ? `This is a tab belonging to ${owner.name}.` : 'This is a user tab.';
    if (!actor.warnings?.includes(warning)) {
      actor.warnings?.push(warning);
      this.audit.record({ pageId: id, action: 'tabs.cross_task', status: 'warning', detail: { ownerTaskId: ownerId, refused: this.taskSettings.forbidCrossTask } });
    }
    if (this.taskSettings.forbidCrossTask) throw new WaymarkError('TAB_OWNED_BY_OTHER_TASK', warning, { page: id, taskId: ownerId });
  }

  private endWork(key: string): void {
    const event = this.work.get(key);
    if (!event) return;
    this.work.delete(key);
    const { page, ...payload } = event;
    this.onWork?.({ type: 'work:end', workId: key, ...payload }, page);
  }
  private context?: BrowserContext;
  private pages = new Map<number, Page>();
  private ids = new WeakMap<Page, number>();
  private refs = new Map<number, Map<string, RefInfo>>();
  private snapshotHashes = new Map<string, string>();
  private activePage = 0;
  private nextPageId = 1;
  private driver?: RuntimeDriver;
  private pageFactory?: (url: string, profile?: string) => Promise<Page>;
  private handleNavigation?: (page: Page, url: string) => Promise<boolean>;
  private pageActivator?: (page: Page) => Promise<void>;
  private pageCloser?: (page: Page) => Promise<void>;
  private canClaimPopup?: (page: Page) => Promise<boolean>;
  private pageFilter: (page: Page) => boolean = () => true;
  private actor: PointerActor;
  private clipboard: ClipboardCapability;
  private busyPages = new Set<number>();
  private ambient: IdleController;
  private keyboard: KeyboardActor;
  private fastKeyboard?: KeyboardActor;
  private downloadStore?: DownloadStore;
  /** One sign-in checker per profile: each has its own cookies and cache. */
  private authProbes = new Map<string, AuthProbe>();
  /** The profile of each tab (absent: default), and with the Chrome driver one persistent context per named profile. */
  private pageProfiles = new Map<number, string>();
  private profileContexts = new Map<string, Promise<BrowserContext>>();
  private contextProfiles = new WeakMap<BrowserContext, string>();
  /** Pages sized by emulation while the window was out of sight (fitViewport), with the session that holds it. */
  private fittedPages = new Map<Page, { session: CDPSession; width: number; height: number }>();
  private pacing: PacingModel;
  private idle: IdlePlanner;
  /** When the agent last received each page's state, how many lines it was shown, and which refs were new. */
  private observedAt = new Map<number, number>();
  private shown = new Map<number, number>();
  private fresh = new Map<number, string[]>();
  /** Pages idle behaviour must not leave, and origins where an idle visit could not come back intact. */
  private pinnedPages = new Map<number, string>();
  private waiting = new Set<number>();
  private unrestorable = new Map<string, string>();
  /** The tab the agent last operated; ambient movement follows it rather than the most recently opened tab. */
  private agentPage = 0;
  private guard: (pageId: number) => void = () => undefined;
  private paused = false;
  private settledHook: (pageId: number) => Promise<unknown> = async () => null;
  /** Light challenge check before reads, snapshots and actions, and whether a challenge job is open on a page. */
  private recheckHook: (pageId: number) => Promise<ChallengeSummary | undefined> = async () => undefined;
  private challengeOpen: (pageId: number) => boolean = () => false;
  /** Refs handed out inside frames (the frame they live in), and the highest such ref number since the page loaded. */
  private refFrames = new Map<number, Map<string, Frame>>();
  private frameSeq = new Map<number, number>();

  constructor(private config: AppConfig, public audit: AuditLog, public capabilities: CapabilityRegistry, driver?: RuntimeDriver) {
    this.driver = driver;
    this.actor = capabilities.get<PointerInput, void>(config.capabilities.pointer) as unknown as PointerActor;
    this.clipboard = capabilities.get<ClipboardPasteInput, void>(config.capabilities.clipboard) as ClipboardCapability;
    // Configs written before the keyboard slot existed (or built by embedders) get the human keyboard.
    config.capabilities.keyboard ??= 'action.keyboard.human';
    this.keyboard = (capabilities.list().some(item => item.id === config.capabilities.keyboard)
      ? capabilities.get(config.capabilities.keyboard)
      : new HumanKeyboard(config.browser.typing)) as unknown as KeyboardActor;
    config.capabilities.pacing ??= 'action.pacing.human';
    config.capabilities.idle ??= 'idle.adaptive';
    this.pacing = (capabilities.list().some(item => item.id === config.capabilities.pacing)
      ? capabilities.get(config.capabilities.pacing) : new HumanPacing(config.browser.pacing)) as unknown as PacingModel;
    this.idle = (capabilities.list().some(item => item.id === config.capabilities.idle)
      ? capabilities.get(config.capabilities.idle) : new AdaptivePlanner()) as unknown as IdlePlanner;
    this.ambient = new IdleController(config.browser.ambientMouse, {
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
        return this.pinnedPages.get(pageId) ?? this.unrestorable.get(origin) ?? (origin === `http://${config.server.host}:${config.server.port}` ? 'Waymark page' : undefined);
      },
      unrestorable: (_pageId, origin, reason) => { this.unrestorable.set(origin, reason); },
      refs: pageId => [...this.refs.get(pageId)?.keys() ?? []].filter(ref => !this.refFrames.get(pageId)?.has(ref))
    }, audit);
    this.stopShellEvents = onShellTabEnd(event => this.shellTabEnded(event));
    // Ledger entries of a named profile's tab say which profile the step ran in.
    audit.setProfileOf?.(pageId => this.pageProfiles.get(pageId));
  }

  /** Pages opened by an agent call, and the hook the desktop shell uses to badge the tab with that agent. */
  private openers = new Map<number, Actor>();
  /** Tabs already reported as opened by a step, so two overlapping steps do not both claim one. */
  private reportedTabs = new Set<number>();
  private creatingTabs = 0;
  private idleNotices = new Map<number, IdleNotice>();
  private targetIds = new WeakMap<Page, Promise<string | undefined>>();
  private pageTargets = new Map<number, string>();
  private reconnecting?: Promise<void>;
  private lostAt?: number;
  private connectionFailed?: string;
  private healTimer?: ReturnType<typeof setTimeout>;
  private closing = false;
  private lastCall = Date.now();
  private disconnects = 0;
  /** Per caller (session key): the tab it works in, and the tab its last step opened. */
  private focus = new Map<string, number>();
  private lastOpened = new Map<string, number>();
  /** Closed tabs, so a later call on one says who closed it, when, and what to use instead. */
  private tombstones = new Map<number, Tombstone>();
  private pendingClose = new Map<number, CloseReason>();
  private crashed = new Set<number>();
  private titles = new Map<number, string>();
  private shellIds = new Map<number, number>();
  private notices = new Map<string, Notice[]>();
  /** Refs handed out since each page's last navigation, and the navigation that retired the ones before. */
  private seenRefs = new Map<number, Set<string>>();
  private navigations = new Map<number, { at: string; url: string; before: Set<string> }>();
  private captureUrls = new Map<number, string>();
  private stopShellEvents?: () => void;
  private tabOpenedHook?: (pageId: number, actor: Actor | undefined, page: Page) => void | Promise<void>;
  setTabOpenedHook(hook: (pageId: number, actor: Actor | undefined, page: Page) => void | Promise<void>): void { this.tabOpenedHook = hook; }
  openerOf(pageId: number): Actor | undefined { return this.openers.get(pageId); }

  private async pointerInvoke(input: PointerInput): Promise<void> {
    const meter = meters.getStore();
    if (meter) { meter.pointerPaths++; meter.clicks++; }
    await this.actor.invoke(input);
  }
  private async pointerMove(input: PointerInput, purpose?: 'click' | 'hover' | 'ambient'): Promise<void> {
    const meter = meters.getStore();
    if (meter) meter.pointerPaths++;
    await this.actor.move(input, purpose);
  }
  private async typeText(page: Page, text: string): Promise<void> {
    const meter = meters.getStore();
    if (meter) meter.keystrokes += [...text].length;
    await this.keyboardFor(page).type(page, text);
  }

  /**
   * The keyboard for this page: the selected one (human by default), or the fast keyboard on sites listed in
   * browser.fastInputSites. Text is still typed key by key; only the human timing is skipped there.
   */
  private keyboardFor(page: Page): KeyboardActor {
    if (!matchesSite(page.url(), this.config.browser.fastInputSites) || this.keyboard.manifest.id === 'action.keyboard.fast') return this.keyboard;
    this.fastKeyboard ??= (this.capabilities.list().some(item => item.id === 'action.keyboard.fast') ? this.capabilities.get('action.keyboard.fast') : new FastKeyboard()) as unknown as KeyboardActor;
    return this.fastKeyboard;
  }

  /**
   * A small JPEG of the page right after a step, linked to the ledger entry. It runs beside the agent's next step
   * instead of in front of it (the step's result is not held back), at most one capture per tab at a time, and the
   * bytes go straight to disk.
   */
  private capturing = new Map<Page, Promise<void>>();
  /** Input never overlaps a capture: an action waits for one still running on its tab (normally done during pacing). */
  private async captureDone(page: Page): Promise<void> { await this.capturing.get(page); }
  private async capturePage(page: Page, event: { id: string }): Promise<void> {
    const options = this.config.audit;
    if (!options.captureScreenshots || page.isClosed() || this.capturing.has(page)) return;
    const done = page.screenshot({ type: 'jpeg', quality: options.screenshotQuality ?? 50, scale: 'css', timeout: 4000, caret: 'initial' })
      .then(bytes => { const name = this.audit.saveScreenshot(event.id, bytes); if (name) this.audit.attachScreenshot(event as Parameters<AuditLog['attachScreenshot']>[0], name); })
      .catch(() => undefined /* a page that cannot be captured right now just has no picture */)
      .finally(() => this.capturing.delete(page));
    this.capturing.set(page, done);
  }

  /**
   * Save a PNG (or JPEG) of a tab on request; inline returns the bytes as base64 for callers on other machines.
   * maxWidth captures at a smaller scale (no image library: the browser renders it smaller), so a 2560 px HiDPI view
   * comes back at most maxWidth pixels wide; width and height are always reported.
   */
  async screenshot(pageRef: PageRef | undefined, options: { fullPage?: boolean; format?: 'png' | 'jpeg'; inline?: boolean; maxWidth?: number } = {}): Promise<unknown> {
    if (options.maxWidth !== undefined && !(Number.isInteger(options.maxWidth) && options.maxWidth >= 100 && options.maxWidth <= 10000)) throw usage('maxWidth must be a whole number of pixels between 100 and 10000', { maxWidth: 1200 });
    const target = await this.enter(pageRef, 'read');
    const pageId = target.id;
    const page = this.page(pageId);
    await this.claim(pageId);
    try {
      const type = options.format === 'jpeg' ? 'jpeg' : 'png';
      // A page sized while the window is out of sight (fitViewport) gets no frames to capture; rendering it beyond the
      // viewport works without them. That path also scales to maxWidth.
      const offscreen = this.fittedPages.has(page);
      let bytes = offscreen
        ? await this.scaledScreenshot(page, type, Boolean(options.fullPage), options.maxWidth)
        : await page.screenshot({ type, fullPage: Boolean(options.fullPage), timeout: 15000, ...(type === 'jpeg' ? { quality: 80 } : {}) });
      if (!bytes) throw new Error('Screenshots need the Waymark window on screen; it is minimized or the screen is locked. snapshot and read work without it.');
      let size = imageSize(bytes);
      let scaled: boolean | undefined = offscreen && options.maxWidth ? true : undefined;
      if (!offscreen && options.maxWidth && size && size.width > options.maxWidth) {
        const smaller = await this.scaledScreenshot(page, type, Boolean(options.fullPage), options.maxWidth).catch(() => undefined);
        scaled = Boolean(smaller);
        if (smaller) { bytes = smaller; size = imageSize(bytes); }
      }
      const state = await this.pageState(page);
      const event = this.audit.record({ pageId, action: 'screenshot', before: state, after: state, status: 'success', detail: { bytes: bytes.length, fullPage: Boolean(options.fullPage), format: type, ...(size ? { width: size.width, height: size.height } : {}), ...(options.maxWidth ? { maxWidth: options.maxWidth, scaled } : {}) } });
      const file = this.audit.saveScreenshot(event.id, bytes, type === 'jpeg' ? 'jpg' : 'png');
      if (file) this.audit.attachScreenshot(event, file);
      return { pageId, ...this.echo(target), ...state, traceId: event.id, file, path: file ? this.audit.screenshotPath(file) : undefined, bytes: bytes.length, format: type, ...(size ?? {}), ...(scaled === false ? { note: 'This browser could not capture at a smaller scale; the image is full size.' } : {}), ...(options.inline ? { base64: bytes.toString('base64') } : {}) };
    } finally { this.release(pageId); }
  }

  /**
   * Capture through DevTools with a clip scale, adjusted once so the result is at most maxWidth wide (without maxWidth,
   * at scale 1). Pages sized while the window is out of sight are rendered beyond the viewport, which needs no frames.
   */
  private async scaledScreenshot(page: Page, type: 'png' | 'jpeg', fullPage: boolean, maxWidth?: number): Promise<Buffer | undefined> {
    const view = await page.evaluate(`({ x: window.scrollX, y: window.scrollY, width: window.innerWidth, height: window.innerHeight,
      fullWidth: Math.max(document.documentElement.scrollWidth, window.innerWidth), fullHeight: Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0, window.innerHeight) })`) as { x: number; y: number; width: number; height: number; fullWidth: number; fullHeight: number };
    const clip = fullPage ? { x: 0, y: 0, width: view.fullWidth, height: view.fullHeight } : { x: view.x, y: view.y, width: view.width, height: view.height };
    // A page sized while the window is out of sight is captured beyond its viewport (no frame of the window needed) through
    // driver.capture, which gives up with an explanation when the capture still waits for a frame.
    const offscreen = this.fittedPages.has(page) && this.driver?.capture ? await this.targetIdOf(page) : undefined;
    const cdp = await page.context().newCDPSession(page);
    try {
      const shoot = async (scale: number) => {
        const params = { format: type, ...(type === 'jpeg' ? { quality: 80 } : {}), clip: { ...clip, scale }, captureBeyondViewport: fullPage || Boolean(offscreen) };
        return Buffer.from(offscreen ? await this.driver!.capture!(offscreen, params) : (await cdp.send('Page.captureScreenshot', params)).data, 'base64');
      };
      // First guess: one image pixel per CSS pixel at scale 1. HiDPI screens give more, so measure and correct once.
      if (!maxWidth) return await shoot(1);
      let scale = Math.min(1, maxWidth / Math.max(1, clip.width));
      let bytes = await shoot(scale);
      const first = imageSize(bytes);
      if (first && first.width > maxWidth) { scale *= maxWidth / first.width; bytes = await shoot(scale); }
      const final = imageSize(bytes);
      return final && final.width <= maxWidth ? bytes : undefined;
    } finally { await cdp.detach().catch(() => undefined); }
  }

  /** Downloads are kept in their own folder (downloads.directory), apart from the profile and the ledger. */
  get downloads(): DownloadStore {
    this.downloadStore ??= new DownloadStore(this.config.downloads ?? {}, fromRoot(this.config.downloads?.directory ?? './data/downloads'));
    return this.downloadStore;
  }

  /**
   * Download one file: an explicit http(s) address, or the address of a link the agent has a ref for. Waymark fetches
   * it itself with the tab's cookies and user agent (the page does not run anything), within the size and time limits,
   * into the downloads folder; it never opens the file. The ledger records the address (masked), name, size, hash and
   * scan result, never the content. `inline` also returns files up to 4 MB as base64; larger ones are read in parts.
   */
  async download(pageRef: PageRef | undefined, input: { url?: string; ref?: string; maxBytes?: number; timeoutMs?: number; inline?: boolean }): Promise<DownloadRecord & { base64?: string; pageUrl: string; page: number; pageFrom?: PageFrom }> {
    if (Boolean(input.url) === Boolean(input.ref)) throw usage('download needs either url (an http or https address) or ref (a link from the snapshot), not both', { url: 'https://example.com/report.pdf' });
    if (input.ref) checkRefs({ kind: 'click', ref: input.ref });
    if (input.maxBytes !== undefined && !(Number.isInteger(input.maxBytes) && input.maxBytes > 0)) throw usage('maxBytes must be a positive whole number');
    const target = await this.enter(pageRef, 'write');
    const pageId = target.id;
    const page = this.page(pageId);
    await this.claim(pageId);
    const start = Date.now();
    let address = input.url;
    try {
      if (input.ref) {
        address = await (await this.liveLocator(pageId, input.ref)).evaluate(el => {
          const link = el.closest('a[href],area[href]') as HTMLAnchorElement | HTMLAreaElement | null;
          return link ? link.href : '';
        }, undefined, { timeout: this.timeout() });
        if (!address) throw new Error(`Ref ${input.ref} is not a link with an address. Download by ref works for links (a[href]); for a button that makes the file in the page, find the file's address (read --html) and download that url.`);
      }
      const resolved = new URL(address!, page.url()).href;
      // The file is fetched as the tab's profile: its cookies, and its session's proxy.
      const profile = await this.profileOf(pageId);
      const jar = await this.jarFor(profile);
      const userAgent = await page.evaluate('navigator.userAgent').catch(() => undefined) as string | undefined;
      const record = await this.downloads.fetch({
        url: resolved, pageId, maxBytes: input.maxBytes, timeoutMs: input.timeoutMs, userAgent, referer: page.url(), fetch: this.fetchFor(profile, resolved),
        refuseOrigins: [`http://${this.config.server.host}:${this.config.server.port}`],
        cookies: async url => (await jar.cookies([url])).map(cookie => `${cookie.name}=${cookie.value}`).join('; ')
      });
      const state = await this.pageState(page);
      this.audit.record({ pageId, action: 'download', target: { url: resolved, ...(input.ref ? { ref: input.ref } : {}) }, before: state, after: state, durationMs: Date.now() - start, status: record.status === 'saved' ? 'success' : 'warning',
        detail: { id: record.id, name: record.name, bytes: record.bytes, sha256: record.sha256, contentType: record.contentType, scan: record.scan, executable: record.executable, status: record.status } });
      const inline = input.inline && record.status === 'saved' && record.bytes <= 4 * 1024 * 1024 ? { base64: (await this.downloads.read(record.id, 0, record.bytes || 1)).base64 } : {};
      return { ...record, ...this.echo(target), pageUrl: state.url, ...inline };
    } catch (error) {
      this.audit.record({ pageId, action: 'download', target: { url: address ? safeAddress(address, page.url()) : undefined, ...(input.ref ? { ref: input.ref } : {}) }, durationMs: Date.now() - start, status: 'failure', error: message(error) });
      throw error;
    } finally { this.release(pageId); }
  }

  /** Saved downloads: list, read in parts, delete. Refused while the user has paused automation, like page reads. */
  listDownloads(): DownloadRecord[] { this.assertNotPaused(); return this.downloads.list(); }
  async readDownload(id: string, offset?: number, length?: number) { this.assertNotPaused(); return await this.downloads.read(id, offset, length); }
  deleteDownload(id: string): { deleted: string } {
    this.assertNotPaused();
    const result = this.downloads.remove(id);
    this.audit.record({ action: 'download.delete', status: 'success', detail: { id } });
    return result;
  }
  private assertNotPaused(): void { if (this.paused) throw new WaymarkError('PAUSED', 'The user has paused automation in Waymark; wait for the user to resume before retrying.'); }

  /**
   * Run JavaScript in a page and return its JSON-serializable result. Off unless the owner sets
   * browser.allowPageScripts: a page script can read and change anything the page can, so it is the owner's choice.
   * The script is not stored in the ledger (only its length and hash), nor is the result.
   */
  async evaluate(pageRef: PageRef | undefined, expression: string, options: { timeoutMs?: number } = {}): Promise<unknown> {
    if (!this.config.browser.allowPageScripts) {
      // Name the files this instance really reads: a loadConfig override or a fixture may have moved both.
      const localFile = this.config.configProvenance?.local ?? fromRoot('config/local.json');
      const settingsFile = fromRoot(this.config.settingsFile);
      throw new WaymarkError('PAGE_SCRIPTS_OFF', `Page scripts are off. Set browser.allowPageScripts to true in ${localFile} (shared overrides) and check that ${settingsFile} (runtime settings, read last) does not override it; then restart Waymark. Without scripts, use read and snapshot.`, { howToEnable: { browser: { allowPageScripts: true } }, localFile, settingsFile });
    }
    if (!expression.trim()) throw usage('evaluate needs an expression, e.g. document.title or (() => [...document.links].length)()', { expression: 'document.title' });
    const timeout = Math.max(100, Math.min(30000, Math.floor(options.timeoutMs ?? 10000)));
    const target = await this.enter(pageRef, 'write');
    const pageId = target.id;
    const page = this.page(pageId);
    await this.claim(pageId);
    const start = Date.now();
    const script = { scriptLength: expression.length, scriptHash: contentHash(expression) };
    let shownLines: number | undefined;
    try {
      let timer: NodeJS.Timeout | undefined;
      const value = await Promise.race([
        page.evaluate(expression),
        new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`The page script did not finish within ${timeout} ms; it may still be running in the page.`)), timeout); })
      ]).finally(() => clearTimeout(timer));
      const json = JSON.stringify(value === undefined ? null : value) ?? 'null';
      const limit = this.config.browser.readLimit;
      const truncated = json.length > limit;
      const state = await this.pageState(page);
      this.audit.record({ pageId, action: 'evaluate', before: state, after: state, durationMs: Date.now() - start, status: 'success', detail: { ...script, resultLength: json.length, truncated } });
      shownLines = Math.ceil(Math.min(json.length, limit) / 120);
      return { pageId, ...this.echo(target), ...state, ...(truncated ? { resultJson: json.slice(0, limit), truncated: true, resultLength: json.length } : { result: value === undefined ? null : value }), ...this.idleNotice(pageId) };
    } catch (error) {
      this.audit.record({ pageId, action: 'evaluate', durationMs: Date.now() - start, status: 'failure', error: message(error), detail: script });
      throw error;
    } finally { this.release(pageId, shownLines); }
  }

  /** Start of every agent call on a page: idle behaviour stops and undoes itself before the agent touches anything. */
  private startWork(pageId: number): void {
    const caller = currentActor();
    const task = caller?.taskId ? this.tasks?.get(caller.taskId) : undefined;
    if (task && caller?.call && this.onWork) {
      const page = this.page(pageId);
      const event = { page, tabId: pageId, taskId: task.id, client: task.client.label, color: taskColor(task.client.kind) };
      this.work.set(caller.call, event);
      this.onWork({ type: 'work:start', workId: caller.call, tabId: pageId, taskId: task.id, client: event.client, color: event.color }, page);
    }
  }

  private async claim(pageId: number, writing = false): Promise<void> {
    await this.ambient.yield();
    if (writing) this.startWork(pageId);
    const size = this.busyPages.size;
    this.busyPages.add(pageId);
    if (this.busyPages.size !== size) this.onStatus?.();
    const notice = this.ambient.takeNotice(pageId);
    if (notice) this.idleNotices.set(pageId, notice);
  }

  /** Told once, with the agent's next snapshot, read or act: idle behaviour could not leave the page as the agent saw it. */
  private idleNotice(pageId: number): { idle?: IdleNotice } {
    const notice = this.idleNotices.get(pageId);
    if (!notice) return {};
    this.idleNotices.delete(pageId);
    return { idle: notice };
  }

  /** End of an agent call: the agent now holds this page's state, and thinks from here. */
  private release(pageId: number, shownLines?: number): void {
    const call = currentActor()?.call;
    if (call) this.endWork(call);
    if (this.busyPages.delete(pageId)) this.onStatus?.();
    this.observedAt.set(pageId, Date.now());
    if (shownLines !== undefined) this.shown.set(pageId, shownLines);
  }

  /** The agent waits on a page (for text, a selector or time): idle behaviour may move the pointer but not leave or click. */
  async waitOn<T>(pageId: number, work: (page: Page) => Promise<T>): Promise<T> {
    await this.launch();
    await this.ambient.yield();
    this.waiting.add(pageId);
    try { return await work(this.page(pageId)); }
    finally { this.waiting.delete(pageId); this.observedAt.set(pageId, Date.now()); }
  }

  /**
   * wait for a duration, visible text, text to go away, a CSS selector or an address (see normalizeWait). The result
   * says which tab, whether it matched, how long it took and where the page is now, so a read is often not needed.
   */
  async wait(pageRef: PageRef | undefined, spec: WaitSpec): Promise<{ matched: boolean; page: number; pageFrom?: PageFrom; waitedMs: number; url: string; title: string }> {
    const target = await this.enter(pageRef, 'read');
    const started = Date.now();
    const timeout = spec.timeout ?? 10000;
    const matched = await this.waitOn(target.id, async page => {
      if (spec.kind === 'time') { await page.waitForTimeout(Math.min(Number(spec.value), spec.timeout ?? 30000)); return true; }
      if (spec.kind === 'selector') return await page.waitForSelector(String(spec.value), { timeout }).then(() => true, () => false);
      if (spec.kind === 'url') {
        const match = grepMatcher(String(spec.value));
        return match(page.url()) || await page.waitForURL(url => match(url.href), { timeout, waitUntil: 'commit' }).then(() => true, () => false);
      }
      return await page.getByText(String(spec.value)).first().waitFor({ timeout, state: spec.kind === 'noText' ? 'hidden' : 'visible' }).then(() => true, () => false);
    });
    const page = this.page(target.id);
    const state = await this.pageState(page).catch(() => ({ url: page.url(), title: '' }));
    // As before, waiting out a duration is not a ledger step; waiting for something is.
    if (spec.kind !== 'time') this.audit.record({ pageId: target.id, action: 'wait', target: { for: spec.kind, value: spec.kind === 'url' ? redactUrl(String(spec.value)) : String(spec.value).slice(0, 200) }, status: matched ? 'success' : 'failure', detail: { matched } });
    return { matched, ...this.echo(target), waitedMs: Date.now() - started, ...state };
  }

  // ---------------------------------------------------------------- which tab a call is about

  /** Session key of the caller, when it can be told apart from others (an unidentified caller has no current tab). */
  private keyOf(actor: Actor | undefined): string | undefined {
    if (!actor || (actor.agent === 'unknown' && !actor.session)) return undefined;
    if (actor.taskId) return `task:${actor.taskId}`;
    return sessionKey(actor);
  }

  private alive(id: number): boolean { const page = this.pages.get(id); return Boolean(page && !page.isClosed()); }

  /** Live tabs this caller opened (same agent, same session), oldest first. */
  private tabsOf(actor: Actor | undefined): number[] {
    if (!actor) return [];
    if (actor.taskId) return [...this.tabOwnership].filter(([id, tab]) => tab.taskId === actor.taskId && this.alive(id)).map(([id]) => id);
    const owned = openedByCaller([...this.openers].map(([id, opener]) => ({ id, openedBy: { agent: opener.agent, session: opener.session } })), actor);
    return owned.map(tab => tab.id).filter(id => this.alive(id)).sort((a, b) => a - b);
  }

  /** Common start of every call on one tab: launched, not paused, tab resolved, not held by a person. */
  private async enter(pageRef: PageRef | undefined, intent: 'read' | 'write' | 'navigate', options: { url?: string } = {}): Promise<ResolvedPage> {
    await this.launch();
    this.assertNotPaused();
    const target = await this.resolvePage(pageRef, intent, options);
    if (intent !== 'read') {
      this.writeGuard(target.id);
      this.assertAllowed(target.id);
    }
    const actor = currentActor();
    if (actor) actor.pageUsed = target.id;
    const entry = this.tabOwnership.get(target.id);
    if (entry) entry.lastUsed = Date.now();
    await this.fitViewport(this.page(target.id));
    return target;
  }

  /**
   * A page that gets its renderer while the desktop window is minimized or hidden (a locked machine, an app left
   * minimized) has a 0x0 viewport: screenshots fail ("Cannot take screenshot with 0 width"), and the page lays out with no
   * room, so there is nothing to act on. Such a page is given the window's page size by DevTools emulation, which holds
   * across its navigations, for as long as the window stays out of sight; once it is shown again the emulation is
   * dropped (detaching the session clears it) and pages take their real size.
   */
  private async fitViewport(page: Page): Promise<void> {
    const state = await this.driver?.windowState?.().catch(() => undefined);
    if (!state) return;
    if (state.shown) {
      if (!this.fittedPages.size) return;
      const sessions = [...this.fittedPages.values()].map(fit => fit.session);
      this.fittedPages.clear();
      await Promise.all(sessions.map(session => session.detach().catch(() => undefined)));
      return;
    }
    if (this.fittedPages.has(page) || page.isClosed()) return;
    const session = await this.context!.newCDPSession(page).catch(() => undefined);
    if (!session) return;
    const metrics = await session.send('Page.getLayoutMetrics').catch(() => undefined);
    if (!metrics || metrics.cssLayoutViewport.clientWidth > 0) { await session.detach().catch(() => undefined); return; }
    await session.send('Emulation.setDeviceMetricsOverride', { width: state.width, height: state.height, deviceScaleFactor: 0, mobile: false });
    this.fittedPages.set(page, { session, width: state.width, height: state.height });
    page.once('close', () => this.fittedPages.delete(page));
  }

  /**
   * Find the tab a call is about. A number is used as given. Without one (or with "current"): the tab this session
   * worked in last; else the only tab it opened; else, for reads only, the tab shown in the window; else navigate with
   * a url opens a new tab, and anything else is refused with the list of tabs (PAGE_REQUIRED). A current tab that was
   * closed is reported (PAGE_CLOSED), never silently swapped for another, unless this session closed it itself.
   */
  async resolvePage(pageRef: PageRef | undefined, intent: 'read' | 'write' | 'navigate', options: { url?: string } = {}): Promise<ResolvedPage> {
    const parsed = parsePageRef(pageRef);
    const actor = currentActor();
    const key = this.keyOf(actor);
    let resolved: ResolvedPage | undefined;
    if (parsed.kind === 'id') {
      if (!this.alive(parsed.id)) throw this.tombstones.has(parsed.id) ? await this.closedError(parsed.id) : this.missingPage(parsed.id);
      resolved = { id: parsed.id, from: 'explicit' };
    } else if (parsed.kind === 'active') {
      if (!this.alive(this.activePage)) throw await this.pageRequired(intent, 'No tab is shown in the window right now.');
      resolved = { id: this.activePage, from: 'active' };
    } else if (parsed.kind === 'opened') {
      const id = key ? this.lastOpened.get(key) : undefined;
      if (id === undefined) throw await this.pageRequired(intent, 'No step of this session has opened a tab yet, so page "opened" names nothing.');
      if (!this.alive(id)) throw await this.closedError(id);
      resolved = { id, from: 'opened' };
    } else if (parsed.kind === 'url') {
      const fragment = parsed.fragment.toLowerCase();
      const matches = this.tabsOf(actor).filter(id => this.pages.get(id)!.url().toLowerCase().includes(fragment));
      if (matches.length === 1) resolved = { id: matches[0], from: 'url' };
      else if (!matches.length) throw await this.pageRequired(intent, `No tab this session opened has an address containing ${JSON.stringify(parsed.fragment)}.`);
      else throw new WaymarkError('AMBIGUOUS_PAGE', `${matches.length} tabs this session opened have an address containing ${JSON.stringify(parsed.fragment)}; pass the tab id.`, { candidates: await this.brief(matches, actor) });
    } else {
      const focus = key ? this.focus.get(key) : undefined;
      if (focus !== undefined) {
        if (this.alive(focus)) resolved = { id: focus, from: 'session' };
        else {
          this.focus.delete(key!);
          const tomb = this.tombstones.get(focus);
          const closedHere = tomb?.closedBy.key !== undefined && tomb.closedBy.key === key;
          if (!closedHere) {
            if (intent === 'navigate' && options.url) {
              resolved = await this.openForCaller('navigate');
              resolved.note = `${tomb ? closedMessage(tomb).replace(/^Unknown or closed page: \d+\. /, '') : `Tab ${focus} is gone.`} Opened tab ${resolved.id} for this address instead.`;
            } else throw await this.closedError(focus);
          }
        }
      }
      if (!resolved) {
        const mine = this.tabsOf(actor);
        if (mine.length === 1) resolved = { id: mine[0], from: 'only-tab' };
        else if (intent === 'read' && this.alive(this.activePage)) resolved = { id: this.activePage, from: 'active' };
        else if (intent === 'navigate' && options.url) resolved = await this.openForCaller('navigate');
        else throw await this.pageRequired(intent);
      }
    }
    // Looking at another task's or a user's tab never changes the caller's implicit target.
    if (key && resolved.from !== 'active' && (!actor?.taskId || this.tabOwnership.get(resolved.id)?.taskId === actor.taskId)) this.focus.set(key, resolved.id);
    return resolved;
  }

  /** page always; pageFrom (and a note) only when the tab was not given as a number. */
  private echo(target: ResolvedPage): { page: number; pageFrom?: PageFrom; note?: string } {
    return { page: target.id, ...(target.from !== 'explicit' ? { pageFrom: target.from } : {}), ...(target.note ? { note: target.note } : {}) };
  }

  /** A new tab for the caller (navigate with a url and no tab to use): theirs, like tabs new. */
  private async openForCaller(via: string, profile?: string): Promise<ResolvedPage> {
    const created = await this.newPage('about:blank', profile);
    const actor = currentActor();
    this.ownTab(created.id, actor);
    this.rememberOpened(created.id, actor);
    this.audit.record({ pageId: created.id, action: 'tabs.new', target: { via }, after: { url: created.url, title: created.title }, status: 'success' });
    try { await this.tabOpenedHook?.(created.id, actor, this.page(created.id)); } catch { /* badge only */ }
    return { id: created.id, from: 'new-tab' };
  }

  private rememberOpened(id: number, actor: Actor | undefined): void {
    const key = this.keyOf(actor);
    if (key) this.lastOpened.set(key, id);
  }

  /** Tabs as an agent needs them to choose: id, title, address, and which are shown or its own. */
  private async brief(ids: number[], actor: Actor | undefined): Promise<Array<{ id: number; title: string; url: string; active?: true; yours?: true }>> {
    const mine = new Set(this.tabsOf(actor));
    const result = [];
    for (const id of ids) {
      const page = this.pages.get(id);
      if (!page || page.isClosed()) continue;
      const title = await page.title().catch(() => this.titles.get(id) ?? '');
      this.titles.set(id, title);
      result.push({ id, title, url: redactUrl(page.url()), ...(id === this.activePage ? { active: true as const } : {}), ...(mine.has(id) ? { yours: true as const } : {}) });
    }
    return result;
  }

  private async pageRequired(intent: 'read' | 'write' | 'navigate', why?: string): Promise<WaymarkError> {
    const actor = currentActor();
    const tabs = await this.brief([...this.pages.keys()], actor);
    const reason = why ?? (intent === 'read'
      ? 'No page given and no tab to read: this session has no current tab and no tab is shown in the window.'
      : 'No page given, and this session has no tab of its own to act in. Waymark acts without an explicit page only in a tab this session opened or used, never in a tab a person may be using.');
    return new WaymarkError('PAGE_REQUIRED', `${reason} Pass page with one of the tab ids listed in tabs, or open one: navigate {"url": "https://..."}.`, { tabs, example: { page: tabs[0]?.id ?? 1 } });
  }

  /** A tab that was closed: who closed it, when, what it showed, and the tabs to use instead. */
  private async closedError(id: number): Promise<WaymarkError> {
    const tomb = this.tombstones.get(id);
    if (!tomb) return this.missingPage(id);
    const actor = currentActor();
    const key = this.keyOf(actor);
    // The error itself tells this caller; a queued notice about the same tab would only repeat it.
    if (key) {
      const queue = this.notices.get(key)?.filter(notice => notice.page !== id);
      if (queue?.length) this.notices.set(key, queue); else this.notices.delete(key);
    }
    const yourTabs = await this.brief(this.tabsOf(actor), actor);
    const activeTab = this.alive(this.activePage) ? (await this.brief([this.activePage], actor))[0] : undefined;
    const hints = [tomb.lastUrl ? `Reopen it with navigate {"url": ${JSON.stringify(tomb.lastUrl)}} (opens a new tab)` : 'Open a tab with navigate {"url": "..."}'];
    if (yourTabs.length) hints.push(`or pass page ${yourTabs[0].id} (${yourTabs.length === 1 ? 'your other tab' : 'one of your tabs'})`);
    return new WaymarkError('PAGE_CLOSED', closedMessage(tomb), {
      page: id, closedBy: publicReason(tomb.closedBy), closedAt: tomb.closedAt, lastUrl: tomb.lastUrl, lastTitle: tomb.lastTitle,
      yourTabs, activeTab, hint: hints.join(', ') + '.'
    });
  }

  /** Synchronous form used where a tab is looked up directly (page()). */
  private missingPage(id: number): WaymarkError {
    const tomb = this.tombstones.get(id);
    if (tomb) return new WaymarkError('PAGE_CLOSED', closedMessage(tomb), { page: id, closedBy: publicReason(tomb.closedBy), closedAt: tomb.closedAt, lastUrl: tomb.lastUrl, lastTitle: tomb.lastTitle });
    const page = this.pages.get(id);
    if (page && page.isClosed()) {
      const reason = this.pendingClose.get(id) ?? { kind: 'unknown' as const };
      return new WaymarkError('PAGE_CLOSED', `Unknown or closed page: ${id}. Tab ${id} has just been closed.`, { page: id, closedBy: publicReason(reason), lastUrl: redactUrl(page.url()) });
    }
    const knownIds = [...this.pages.keys()].filter(other => this.alive(other));
    return new WaymarkError('PAGE_UNKNOWN', `Unknown or closed page: ${id}. No tab has had this id since Waymark started; open tabs: ${knownIds.join(', ') || 'none'}.`, { page: id, knownIds });
  }

  /** Why the next close of this tab happens; an API close (tabs close) always wins over what the shell reports. */
  noteClosing(pageId: number, reason: CloseReason, options: { override?: boolean } = {}): void {
    if (options.override === false && this.pendingClose.has(pageId)) return;
    this.pendingClose.set(pageId, reason);
  }

  /** How a caller closing a tab through Waymark is recorded: a person at the CLI is the user, anyone else an agent. */
  private closeReasonOf(actor: Actor | undefined): CloseReason {
    const key = this.keyOf(actor) ?? 'internal';
    if (actor?.agent === 'human') return { kind: 'user', key };
    return { kind: 'agent', agent: actor?.agent ?? 'waymark', session: actor?.session, window: actor?.window, key };
  }

  /** The desktop shell said how one of its tabs ended (TabEvents). */
  private shellTabEnded(event: ShellTabEvent): void {
    const live = [...this.shellIds].find(([, shellId]) => shellId === event.shellId)?.[0];
    if (live !== undefined && this.pages.has(live)) {
      if (event.kind === 'crash') { this.pageCrashed(live); return; }
      this.noteClosing(live, { kind: event.kind }, { override: false });
      return;
    }
    // The runtime saw the target go first: correct the record it made without a reason.
    const tomb = [...this.tombstones.values()].find(item => item.shellId === event.shellId);
    if (!tomb || tomb.closedBy.kind !== 'unknown' || event.kind === 'crash') return;
    tomb.closedBy = { kind: event.kind };
    for (const queue of this.notices.values()) for (const notice of queue) if (notice.page === tomb.page && notice.type === 'tab_closed') notice.by = event.kind;
  }

  private pageCrashed(id: number): void {
    if (this.crashed.has(id)) return;
    this.crashed.add(id);
    this.noteClosing(id, { kind: 'crash' }, { override: false });
    this.notify(id, { type: 'tab_crashed', page: id, at: new Date().toISOString(), lastUrl: this.lastUrlOf(id), title: this.titles.get(id) });
  }

  private lastUrlOf(id: number): string | undefined {
    try { return redactUrl(this.pages.get(id)?.url() ?? '') || undefined; } catch { return undefined; }
  }

  /** Queue a notice for the sessions that care about a tab: the one that opened it and any working in it. */
  private notify(id: number, notice: Notice, except?: string): void {
    const keys = new Set<string>();
    const opener = this.openers.get(id);
    const openerKey = this.keyOf(opener);
    if (openerKey) keys.add(openerKey);
    for (const [key, focused] of this.focus) if (focused === id) keys.add(key);
    if (except) keys.delete(except);
    for (const key of keys) {
      const queue = this.notices.get(key) ?? [];
      queue.push({ ...notice });
      this.notices.set(key, queue.slice(-NOTICE_LIMIT));
    }
    if (this.notices.size > 500) for (const key of [...this.notices.keys()].slice(0, this.notices.size - 500)) this.notices.delete(key);
  }

  /** Notices for this caller since its last call, once. */
  takeNotices(actor: Actor | undefined): Notice[] {
    const key = this.keyOf(actor);
    const queue = key ? this.notices.get(key) : undefined;
    if (!key || !queue?.length) return [];
    this.notices.delete(key);
    return queue;
  }

  /** Remember a tab that went away, tell the sessions that used it, and record closes Waymark did not make itself. */
  private bury(id: number, page: Page, reason: CloseReason): void {
    const now = Date.now();
    let url = '';
    try { url = redactUrl(page.url()); } catch { /* no address */ }
    const opener = this.openers.get(id);
    const tomb: Tombstone = {
      page: id, closedAt: new Date(now).toISOString(), closedBy: reason, lastUrl: url || undefined, lastTitle: this.titles.get(id),
      openedBy: opener ? { agent: opener.agent, session: opener.session, window: opener.window } : undefined, shellId: this.shellIds.get(id)
    };
    this.tombstones.set(id, tomb);
    for (const [other, old] of this.tombstones) if (now - Date.parse(old.closedAt) > TOMBSTONE_MS) this.tombstones.delete(other);
    while (this.tombstones.size > TOMBSTONE_LIMIT) this.tombstones.delete(this.tombstones.keys().next().value!);
    // A close through Waymark (tabs close) is already in the ledger as tabs.close with its caller.
    if (reason.key === undefined) {
      try { this.audit.record({ actor: reason.kind === 'user' ? LOCAL_UI_ACTOR : SYSTEM_ACTOR, pageId: id, action: 'tabs.closed', status: 'info', before: { url, title: tomb.lastTitle ?? '' }, detail: { by: reason.kind } }); } catch { /* bookkeeping only */ }
    }
    this.notify(id, { type: 'tab_closed', page: id, at: tomb.closedAt, by: reason.kind, ...(reason.agent ? { agent: reason.agent } : {}), lastUrl: tomb.lastUrl, title: tomb.lastTitle }, reason.key);
  }

  // ---------------------------------------------------------------- refs that no longer work

  /** A page moved to another document: its refs are retired (and remembered, to say so if one is used again). */
  private markNavigated(pageId: number, url: string): void {
    const tab = this.tabOwnership.get(pageId);
    if (tab?.error && !url.startsWith('chrome-error:')) { delete tab.error; this.onTaskTabChange?.(pageId, 'updated'); }
    const before = new Set([...this.seenRefs.get(pageId) ?? [], ...this.refs.get(pageId)?.keys() ?? []]);
    this.navigations.set(pageId, { at: new Date().toISOString(), url: redactUrl(url), before });
    this.seenRefs.set(pageId, new Set());
    this.captureUrls.set(pageId, url);
  }

  private noteRefs(pageId: number, url: string, refs: Iterable<string>): void {
    const previous = this.captureUrls.get(pageId);
    if (previous !== undefined && withoutHash(previous) !== withoutHash(url)) this.markNavigated(pageId, url);
    this.captureUrls.set(pageId, url);
    const seen = this.seenRefs.get(pageId) ?? new Set<string>();
    for (const ref of refs) seen.add(ref);
    this.seenRefs.set(pageId, seen);
  }

  /** Why a ref does not work: the page navigated, the element went away, it belongs to another tab, or it never existed. */
  private staleRef(pageId: number, ref: string, gone = false): WaymarkError {
    const known = this.refs.get(pageId);
    const navigation = this.navigations.get(pageId);
    const elsewhere = [...this.refs].find(([id, map]) => id !== pageId && map.has(ref) && this.alive(id))?.[0];
    let reason: 'navigated' | 'removed' | 'other-page' | 'no-snapshot' | 'unknown';
    let why: string;
    const extra: Record<string, unknown> = {};
    if (gone) {
      const now = this.pages.get(pageId)?.url() ?? '';
      const then = this.captureUrls.get(pageId);
      reason = then && now && withoutHash(then) !== withoutHash(now) ? 'navigated' : 'removed';
      if (reason === 'navigated') extra.navigatedTo = redactUrl(now);
      why = reason === 'navigated' ? `page ${pageId} has moved on to ${redactUrl(now)}, so the element is gone` : `that element is no longer on page ${pageId} (the page removed or re-rendered it)`;
    } else if (navigation?.before.has(ref) && !known?.has(ref)) {
      reason = 'navigated';
      Object.assign(extra, { navigatedTo: navigation.url, at: navigation.at });
      why = `page ${pageId} navigated to ${navigation.url} after that ref was handed out, and navigation retires refs`;
    } else if (this.seenRefs.get(pageId)?.has(ref)) {
      reason = 'removed';
      why = `that element is no longer on page ${pageId}`;
    } else if (elsewhere !== undefined) {
      reason = 'other-page';
      extra.otherPage = elsewhere;
      why = `${ref} is a ref of page ${elsewhere}, not page ${pageId}; pass page ${elsewhere}`;
    } else if (!known) {
      reason = 'no-snapshot';
      why = `page ${pageId} has not been snapshotted since it last loaded`;
    } else {
      reason = 'unknown';
      why = `page ${pageId} has no element with that ref`;
    }
    return new WaymarkError('STALE_REF', `Stale or unknown ref ${ref}: ${why}; take a fresh snapshot`, { ref, page: pageId, reason, ...extra });
  }

  /** The element behind a ref, checked to still be there: a removed element fails at once instead of after the timeout. */
  private async liveLocator(pageId: number, ref: string) {
    const locator = this.locator(pageId, ref);
    if (await locator.count() === 0) {
      // A node moved in the page (detached and inserted again) keeps its ref; give it a moment.
      const back = await locator.waitFor({ state: 'attached', timeout: 400 }).then(() => true, () => false);
      if (!back) throw this.staleRef(pageId, ref, true);
    }
    return locator;
  }

  /** Wait out the pacing model's reaction time; returns the ms waited. */
  private async pace(context: Omit<PacingContext, 'sinceObservedMs' | 'shownLines'> & { pageId: number }): Promise<number> {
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

  setPageHooks(hooks: { factory?: (url: string, profile?: string) => Promise<Page>; navigate?: (page: Page, url: string) => Promise<boolean>; activate?: (page: Page) => Promise<void>; close?: (page: Page) => Promise<void>; filter?: (page: Page) => boolean; canClaimPopup?: (page: Page) => Promise<boolean> }): void {
    this.pageFactory = hooks.factory;
    this.handleNavigation = hooks.navigate;
    this.pageActivator = hooks.activate;
    this.pageCloser = hooks.close;
    this.canClaimPopup = hooks.canClaimPopup;
    if (hooks.filter) this.pageFilter = hooks.filter;
  }

  setAutomationGuard(guard: (pageId: number) => void): void { this.guard = guard; }
  setSettledHook(hook: (pageId: number) => Promise<unknown>): void { this.settledHook = hook; }
  setRecheckHook(recheck: (pageId: number) => Promise<ChallengeSummary | undefined>, open: (pageId: number) => boolean): void { this.recheckHook = recheck; this.challengeOpen = open; }

  async launch(): Promise<void> {
    if (this.connectionFailed) throw this.degradedError();
    if (this.reconnecting) await this.reconnecting;
    if (this.connectionFailed) throw this.degradedError();
    if (this.context && this.driver?.reconnect && Date.now() - this.lastCall > (this.config.browser.connectionProbeAfterMs ?? 60000)) await this.probeConnection();
    this.lastCall = Date.now();
    if (this.context) return;
    const executablePath = this.driver ? undefined : this.resolveExecutable();
    this.context = this.driver ? this.driver.context : await chromium.launchPersistentContext(fromRoot(this.config.browser.userDataDir), this.launchOptions(DEFAULT_PROFILE, executablePath));
    for (const page of this.context.pages()) {
      if (this.config.browser.automationViewport) await page.setViewportSize(this.config.browser.automationViewport);
      this.register(page);
    }
    this.watch(this.context);
    if (!this.pages.size) await this.newPage('about:blank');
    if (this.config.browser.ambientMouse.enabled) this.ambient.start();
    this.audit.record({ action: 'browser.launch', status: 'info', detail: { executablePath, driver: this.driver ? 'electron' : 'chromium', headless: this.config.browser.headless } });
  }

  /**
   * Chrome's launch options for a profile, with its proxy (docs/proxy.md). Proxies go in as Chrome switches, which
   * leave loopback (Waymark's own pages) direct. A proxy that needs a user name is answered only by the desktop app:
   * Chrome would need Playwright's httpCredentials, which also answer every site that asks.
   */
  private launchOptions(profile: string, executablePath: string | undefined) {
    const args = ['--no-first-run', '--no-default-browser-check'];
    let plan;
    try { plan = proxyPlan(this.config, profile); }
    catch (error) { throw new WaymarkError('USAGE', `${message(error)} (the Chrome driver; the desktop app reads the system proxy itself).`); }
    const signedIn = plan.mode === 'fixed' ? Boolean(plan.server.username) : plan.mode === 'pac' ? profileSettings(this.config).rules.some(rule => rule.server.kind === 'proxy' && rule.server.username) || (plan.fallback.kind === 'proxy' && Boolean(plan.fallback.username)) : false;
    if (signedIn) throw new WaymarkError('USAGE', `Profile ${profile}: proxies with a user name and password work in the desktop app only; the Chrome driver cannot answer them without also answering sites.`, { profile });
    if (plan.mode === 'direct') args.push('--no-proxy-server');
    else if (plan.mode === 'fixed') args.push(`--proxy-server=${plan.server.scheme}://${plan.server.host.includes(':') ? `[${plan.server.host}]` : plan.server.host}:${plan.server.port}`);
    else if (plan.mode === 'pac') args.push(`--proxy-pac-url=${pacUrl(plan.script)}`);
    return { executablePath, headless: this.config.browser.headless, viewport: null, args };
  }

  /** With the Chrome driver: a named profile's own persistent context, launched on first use. */
  private async contextFor(profile: string): Promise<BrowserContext> {
    if (profile === DEFAULT_PROFILE || this.driver) return this.context!;
    let pending = this.profileContexts.get(profile);
    if (!pending) {
      pending = (async () => {
        const context = await chromium.launchPersistentContext(profileDir(this.config, profile, fromRoot(this.config.browser.userDataDir)), this.launchOptions(profile, this.resolveExecutable()));
        this.contextProfiles.set(context, profile);
        // The blank page a persistent context opens with becomes the profile's first tab (newPage), not an extra one.
        this.watch(context);
        this.audit.record({ action: 'browser.launch', status: 'info', detail: { driver: 'chromium', profile } });
        return context;
      })();
      pending.catch(() => this.profileContexts.delete(profile));
      this.profileContexts.set(profile, pending);
    }
    return await pending;
  }

  /** A profile's cookie store: the DevTools context for default (and for every profile with the Chrome driver), else the shell's. */
  private async jarFor(profile: string): Promise<CookieJar> {
    if (profile === DEFAULT_PROFILE || !this.driver) return await this.contextFor(profile);
    const shell = this.driver.profiles;
    if (!shell) throw new WaymarkError('USAGE', `This Waymark cannot reach the cookies of profile ${profile}.`, { profile });
    return {
      cookies: async urls => await shell.cookies(profile, 'get', urls === undefined ? undefined : Array.isArray(urls) ? urls : [urls]) as Awaited<ReturnType<CookieJar['cookies']>>,
      addCookies: async list => { await shell.cookies(profile, 'set', list); },
      clearCookies: async (filter = {}) => {
        const plain = (value: unknown) => typeof value === 'string' ? value : undefined;
        await shell.cookies(profile, 'clear', { name: plain(filter.name), domain: plain(filter.domain), path: plain(filter.path) });
      }
    };
  }

  /**
   * fetch() for Waymark's own requests in a profile (download, auth_status): the profile's session in the desktop app.
   * The Chrome driver has no such session and uses Node's network, which knows no proxy: a request whose address the
   * settings send through a proxy is refused there rather than sent directly.
   */
  private fetchFor(profile: string, address?: string): typeof fetch | undefined {
    if (this.driver) return profile === DEFAULT_PROFILE ? this.driver.fetch : this.driver.profiles?.fetch?.(profile);
    if (address) {
      const route = routeFor(this.config, profile, address);
      if (route.server.kind === 'proxy') throw new WaymarkError('USAGE', `${address} goes through ${describeRoute(route).proxy} (${describeRoute(route).via}) in profile ${profile}; with the Chrome driver Waymark's own requests cannot use a proxy. Use the desktop app, or read the page in a tab.`, { profile, ...describeRoute(route) });
    }
    return undefined;
  }

  /** The profile a tab belongs to; asked of the shell the first time when the tab was not made by the runtime. */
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

  /** The profiles there are, how they reach the network (never a password), and how many tabs each has open. */
  async profiles(): Promise<unknown> {
    await this.launch();
    const counts = new Map<string, number>();
    for (const [id, page] of this.pages) if (!page.isClosed()) { const profile = await this.profileOf(id); counts.set(profile, (counts.get(profile) ?? 0) + 1); }
    return describeProfiles(this.config, fromRoot(this.config.browser.userDataDir)).map(item => ({ ...item, tabs: counts.get(item.name) ?? 0 }));
  }

  /**
   * A failed load through a proxy says which proxy, chosen by which setting, in which profile: the net error alone does
   * not tell the agent that the site may be fine and the proxy is not.
   */
  private async proxyDetails(pageId: number, address: string | undefined, error: unknown): Promise<Record<string, unknown> | undefined> {
    if (!address || !PROXY_ERRORS.test(message(error))) return undefined;
    const profile = await this.profileOf(pageId);
    const route = describeRoute(routeFor(this.config, profile, address));
    return { profile, ...route, hint: `The proxy failed, not necessarily the site: ${route.proxy} (${route.via}, profile ${profile}). Check that the proxy runs and accepts this address, or change the proxy settings (docs/proxy.md).` };
  }

  private watch(context: BrowserContext): void {
    context.on('page', page => this.register(page));
    context.browser?.()?.once('disconnected', () => this.connectionLost(context));
    context.once?.('close', () => this.connectionLost(context));
  }

  /** The tab's DevTools target id, which survives a reconnect (unlike the Page object). */
  async targetIdOf(page: Page): Promise<string | undefined> {
    let known = this.targetIds.get(page);
    if (!known) {
      known = (async () => {
        const cdp = await page.context().newCDPSession(page);
        try { return (await cdp.send('Target.getTargetInfo')).targetInfo.targetId as string; }
        finally { await cdp.detach().catch(() => undefined); }
      })().catch(() => undefined);
      this.targetIds.set(page, known);
    }
    return await known;
  }

  /**
   * The DevTools connection dropped. Steps that were running fail (they are not repeated: they may have taken effect);
   * calls arriving now wait for the reconnect, then find their tabs under the same ids.
   */
  private connectionLost(context: BrowserContext, budget = RECOVERY_BUDGET_MS): void {
    if (this.closing || this.context !== context || this.reconnecting || this.connectionFailed) return;
    this.lostAt = Date.now();
    this.disconnects++;
    this.ambient.stop();
    this.audit.record({ action: 'browser.disconnected', status: 'warning', detail: { tabs: this.pages.size } });
    this.recoverBrowser(budget);
  }

  private degradedError(): WaymarkError {
    return new WaymarkError('BROWSER_DEGRADED', `${this.connectionFailed}. Waymark retries recovery in the background.`, { degraded: true });
  }

  private recoverBrowser(budget = RECOVERY_BUDGET_MS): void {
    if (this.closing || this.reconnecting) return;
    const reconnect = this.driver?.reconnect?.bind(this.driver);
    if (!reconnect && this.driver) {
      this.connectionFailed = 'The browser driver disconnected and does not support reconnect';
      this.onStatus?.();
      return;
    }
    this.reconnecting = recover(async signal => {
      const context = reconnect ? await reconnect() :
        await chromium.launchPersistentContext(fromRoot(this.config.browser.userDataDir), { ...this.launchOptions(DEFAULT_PROFILE, this.resolveExecutable()), timeout: budget });
      if (signal.aborted || this.closing) {
        if (!reconnect) await context.close().catch(() => undefined);
        throw signal.reason ?? new Error('Runtime closed');
      }
      await this.reattach(context, signal);
    }, budget).then(() => {
      const wasDegraded = this.isDegraded();
      this.connectionFailed = undefined;
      if (wasDegraded) this.onStatus?.();
    }, error => {
      if (this.closing) return;
      this.connectionFailed = `The browser connection was lost (${message(error).split('\n')[0]})`;
      this.audit.record({ action: 'browser.reconnect', status: 'failure', error: this.connectionFailed });
      this.onStatus?.();
      this.healTimer = setTimeout(() => this.recoverBrowser(), SELF_HEAL_MS).unref();
    }).finally(() => { this.reconnecting = undefined; });
  }

  /** Long quiet (sleep?): check the connection answers before using it; a dead one is replaced like a dropped one. */
  private async probeConnection(): Promise<void> {
    const context = this.context!;
    const browser = context.browser();
    if (!browser) return;
    const started = Date.now();
    const answered = await Promise.race([
      browser.newBrowserCDPSession().then(async cdp => { try { await cdp.send('Browser.getVersion'); return true; } finally { await cdp.detach().catch(() => undefined); } }).catch(() => false),
      new Promise<boolean>(resolve => setTimeout(() => resolve(false), 3000).unref?.())
    ]);
    if (answered) return;
    this.audit.record({ action: 'browser.unresponsive', status: 'warning', detail: { quietMs: Date.now() - this.lastCall } });
    this.connectionLost(context, Math.max(1, RECOVERY_BUDGET_MS - (Date.now() - started)));
    if (this.reconnecting) await this.reconnecting;
    if (this.connectionFailed) throw this.degradedError();
  }

  /** Take the new connection's pages; a tab that existed before keeps its id, refs and opener. */
  private async reattach(context: BrowserContext, signal: AbortSignal): Promise<void> {
    const byTarget = new Map<string, number>();
    for (const [id, target] of this.pageTargets) byTarget.set(target, id);
    const previous = new Set(this.pages.keys());
    const kept: number[] = [];
    const entries = await Promise.all(context.pages().map(async page => [page, await this.targetIdOf(page)] as const));
    signal.throwIfAborted();
    if (this.closing) throw new Error('Runtime closed');
    this.context = context;
    for (const [page, target] of entries) {
      const id = target ? byTarget.get(target) : undefined;
      if (id !== undefined) { this.register(page, id); kept.push(id); }
      else this.register(page);
    }
    for (const id of previous) if (!kept.includes(id)) this.unregister(id, { kind: 'reconnect' });
    this.watch(context);
    this.lostAt = undefined;
    if (this.config.browser.ambientMouse.enabled) this.ambient.start();
    this.audit.record({ action: 'browser.reconnect', status: 'success', detail: { kept: kept.length, closed: previous.size - kept.length } });
  }

  async close(): Promise<void> {
    this.closing = true;
    clearTimeout(this.healTimer);
    this.stopShellEvents?.();
    this.ambient.stop();
    if (this.driver) await this.driver.close();
    else if (this.context) await this.context.close();
    for (const pending of this.profileContexts.values()) await pending.then(context => context.close(), () => undefined).catch(() => undefined);
    this.profileContexts.clear();
    this.context = undefined;
    this.pages.clear();
    await this.capabilities.close();
  }

  /** Export or import cookies. Values never go to the audit ledger, only counts and domains. */
  async cookies(action: 'export' | 'import', options: { domains?: string[]; cookies?: CookieRecord[]; fromCdp?: string; profile?: string } = {}): Promise<unknown> {
    await this.launch();
    const profile = checkProfile(this.config, options.profile);
    const context = await this.jarFor(profile);
    const named = profile !== DEFAULT_PROFILE ? { profile } : {};
    if (action === 'export') {
      const list = (await context.cookies()).filter(cookie => domainMatches(cookie.domain, options.domains));
      this.audit.record({ action: 'cookies.export', status: 'success', detail: { count: list.length, domains: [...new Set(list.map(c => c.domain))], ...named } });
      return { count: list.length, cookies: list, ...named };
    }
    const source = options.cookies ?? (options.fromCdp ? await readCdpCookies(options.fromCdp) : undefined);
    if (!source) throw new Error('import needs cookies (a JSON array) or fromCdp (a DevTools endpoint such as http://127.0.0.1:9222)');
    const list = source.filter(cookie => cookie?.name && cookie.domain && domainMatches(cookie.domain, options.domains)).map(toPlaywright);
    if (list.length) await context.addCookies(list);
    const domains = [...new Set(list.map(c => c.domain))];
    this.audit.record({ action: 'cookies.import', status: 'success', detail: { count: list.length, domains, from: options.fromCdp ? 'cdp' : 'json', ...named } });
    return { imported: list.length, domains, ...named };
  }

  /**
   * Sign-in status per site (auth_status; docs/auth-status.md). A site with a recipe is asked once (one GET with its own
   * cookies, outside every tab); mode "cookies" only reads cookie metadata. Refused while paused, like every agent call.
   * The ledger gets site, state and method per site and the time taken: no cookie names or values, no account names.
   */
  async authStatus(input: AuthCheckInput & { profile?: string } = {}): Promise<AuthStatusResult & { profile?: string; profiles?: string[] }> {
    this.assertNotPaused();
    await this.launch();
    this.assertNotPaused();
    // One profile per call (default when left out): sign-ins are per profile, and so are cookies and the proxy.
    const profile = checkProfile(this.config, input.profile);
    const jar = await this.jarFor(profile);
    const browserFetch = this.fetchFor(profile);
    // The Chrome driver probes over Node's network, which knows no proxy: with proxy settings for this profile it does not
    // probe at all (mode "cookies" still works), rather than ask sites directly from the machine's own address.
    if (!this.driver && input.mode !== 'cookies' && usesProxy(this.config, profile)) throw new WaymarkError('USAGE', `Profile ${profile} uses a proxy, and with the Chrome driver Waymark's own requests cannot; use mode "cookies", or the desktop app.`, { profile, example: { mode: 'cookies' } });
    let probe = this.authProbes.get(profile);
    if (!probe) {
      probe = new AuthProbe({
        jar: () => profile === DEFAULT_PROFILE && this.driver ? this.context! : jar,
        recipes: this.config.auth?.recipes,
        sites: this.config.auth?.sites,
        // Only the desktop app keeps session cookies across restarts (electron-main.ts); a launched Chrome profile does not.
        persistSessionCookies: this.driver ? this.config.browser.persistSessionCookies !== false : false,
        refuseOrigins: [`http://${this.config.server.host}:${this.config.server.port}`],
        userAgent: () => this.browserUserAgent(),
        takeover: () => this.takenOverOrigins(),
        restoreInfo: () => cookieRestoreInfo(profile),
        ...(browserFetch ? { browserFetch } : {})
      });
      this.authProbes.set(profile, probe);
    }
    const started = Date.now();
    const { profile: _asked, ...checkInput } = input;
    const result = await probe.check(checkInput);
    const names = profileNames(this.config);
    this.audit.record({ action: 'auth.check', status: 'info', durationMs: Date.now() - started, detail: { mode: input.mode ?? 'probe', ...(profile !== DEFAULT_PROFILE ? { profile } : {}), sites: result.sites.map(({ site, state, method }) => ({ site, state, ...(method ? { method } : {}) })) } });
    // With profiles configured the result names the profile it describes, and the others there are to ask about.
    return names.length > 1 ? { profile, ...result, profiles: names } : result;
  }

  /** Origins of tabs a person holds (the automation guard refuses them, e.g. a CAPTCHA handed over): auth_status skips them. */
  private takenOverOrigins(): Set<string> {
    const origins = new Set<string>();
    for (const [id, page] of this.pages) {
      if (page.isClosed()) continue;
      try { this.guard(id); } catch { try { origins.add(new URL(page.url()).origin); } catch { /* no address */ } }
    }
    return origins;
  }

  /**
   * The user agent the tabs send, for auth probes (the download tool sends the same): read from a tab nobody has taken
   * over, which changes nothing in it; else from DevTools. Read once per run.
   */
  private async browserUserAgent(): Promise<string | undefined> {
    const page = [...this.pages].find(([id, item]) => { if (item.isClosed()) return false; try { this.guard(id); return true; } catch { return false; } })?.[1];
    if (page) {
      let timer: NodeJS.Timeout | undefined;
      const value = await Promise.race([
        page.evaluate('navigator.userAgent').then(agent => typeof agent === 'string' ? agent : undefined, () => undefined),
        new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 2000); })
      ]).finally(() => clearTimeout(timer));
      if (value) return value;
    }
    const browser = this.context?.browser();
    if (!browser) return undefined;
    try {
      const cdp = await browser.newBrowserCDPSession();
      try { return (await cdp.send('Browser.getVersion')).userAgent; } finally { await cdp.detach().catch(() => undefined); }
    } catch { return undefined; }
  }

  async tabs(action: 'list' | 'new' | 'close' | 'active', pageRef?: PageRef, url?: string, options: { profile?: string; keepOnError?: boolean; filter?: CloseFilter; exceptPage?: number } = {}): Promise<unknown> {
    await this.launch();
    if (action !== 'list' && currentActor()?.source !== 'local-ui') this.assertNotPaused();
    if (action !== 'list') await this.ambient.yield();
    // new: the profile the tab is opened in; list: only that profile's tabs.
    const profile = options.profile === undefined ? undefined : checkProfile(this.config, options.profile);
    if (action === 'new') {
      const actor = currentActor();
      let created: PageSummary;
      try { created = await this.newPage(url ?? 'about:blank', profile, async id => {
        this.ownTab(id, actor);
        if (actor) actor.pageUsed = id;
        this.rememberOpened(id, actor);
        const key = this.keyOf(actor);
        if (key) this.focus.set(key, id);
        try { await this.tabOpenedHook?.(id, actor, this.page(id)); } catch { /* badge only */ }
      }); } catch (error) {
        const payload = errorPayload(error);
        if (typeof payload.page !== 'number' || !actor?.taskId) throw error;
        const id = payload.page;
        if (options.keepOnError || !this.alive(id)) throw error;
        await this.closeTab(id);
        return { ok: false, closed: true, error: payload.error.replace(' The tab stays open on the browser\'s error page.', ''), code: payload.code, page: id };
      }
      this.audit.record({ pageId: created.id, action: 'tabs.new', target: { url }, after: { url: created.url, title: created.title }, status: 'success' });
      const opened = { ...created, openedBy: actor ? { agent: actor.agent, session: actor.session, window: actor.window } : undefined };
      if (actor?.taskId) {
        const challenge = url ? await this.settledHook(created.id) : undefined;
        return { ...describeTab(opened, this.tabOwnership.get(created.id), this.tasks), challenge };
      }
      return opened;
    }
    if (action === 'active') {
      if (pageRef === undefined || pageRef === 0) throw usage('page is required for tabs.active, e.g. {"action": "active", "page": 3}', { action: 'active', page: 3 });
      const pageId = (await this.resolvePage(pageRef, 'write')).id;
      this.writeGuard(pageId);
      const page = this.page(pageId);
      await page.bringToFront();
      await this.pageActivator?.(page);
      this.activePage = pageId;
      this.audit.record({ pageId, action: 'tabs.active', status: 'success' });
      return { pageId };
    }
    if (action === 'close') {
      if (options.filter) {
        const { filter, exceptPage } = options;
        const closed: number[] = [], errors: Array<Record<string, unknown>> = [];
        const caller = currentActor();
        for (const [id, page] of this.pages) {
          if (id === exceptPage || page.isClosed() || profile && (this.pageProfiles.get(id) ?? DEFAULT_PROFILE) !== profile) continue;
          if (!matchesCloseFilter(this.tabOwnership.get(id) ?? { lastUsed: this.observedAt.get(id) ?? Date.now() }, caller?.taskId, filter)) continue;
          try { this.writeGuard(id); this.assertAllowed(id); await this.closeTab(id); closed.push(id); }
          catch (error) { errors.push({ page: id, ...errorPayload(error) }); }
        }
        return { closed, errors };
      }
      if (pageRef === undefined || pageRef === 0) throw usage('page is required for tabs.close, e.g. {"action": "close", "page": 3}', { action: 'close', page: 3 });
      const pageId = (await this.resolvePage(pageRef, 'write')).id;
      this.writeGuard(pageId);
      if (currentActor()?.source !== 'local-ui') this.assertAllowed(pageId);
      return await this.closeTab(pageId);
    }
    const pages = (await this.listPages()).filter(page => profile === undefined || (page.profile ?? DEFAULT_PROFILE) === profile);
    this.audit.record({ action: 'tabs.list', status: 'info', detail: { count: pages.length, ...(profile ? { profile } : {}) } });
    return pages;
  }

  private async closeTab(pageId: number): Promise<{ closed: number }> {
      const closing = this.page(pageId);
      const before = await this.pageState(closing);
      this.noteClosing(pageId, this.closeReasonOf(currentActor()));
      try {
        if (this.pageCloser) await this.pageCloser(closing);
        else await closing.close();
        // The desktop shell takes its tab down after the call returns. A tab still open is neither reported closed nor
        // forgotten: forgetting it left a tab in the window that no agent could list again (issue #14).
        if (!await this.closedWithin(closing, this.tabCloseWaitMs)) {
          throw new WaymarkError('TIMEOUT', `Tab ${pageId} did not close within ${this.tabCloseWaitMs / 1000} s; it is still open and still listed in tabs.`, { page: pageId, hint: `Try tabs {"action": "close", "page": ${pageId}} again, or close it in the Waymark window.` });
        }
      } catch (error) { this.pendingClose.delete(pageId); throw error; }
      this.unregister(pageId);
      this.audit.record({ pageId, action: 'tabs.close', before, status: 'success' });
      return { closed: pageId };
  }

  async navigateAction(pageRef: PageRef | undefined, action: 'url' | 'back' | 'forward' | 'reload', url?: string, options: { newTab?: boolean; profile?: string } = {}): Promise<unknown> {
    if (action === 'url' && !url) throw usage('url is required: navigate {"url": "https://example.com"}', { url: 'https://example.com' });
    let target: ResolvedPage;
    // A profile asked for: a tab given by id must be in it (a tab never changes profile); without one, the session's
    // current tab is used when it is in that profile, else a new tab is opened in it.
    const profile = options.profile === undefined ? undefined : checkProfile(this.config, options.profile);
    let newTab = options.newTab;
    let profileNote: string | undefined;
    if (profile !== undefined && !newTab) {
      await this.launch();
      if (pageRef !== undefined) {
        const given = await this.resolvePage(pageRef, action === 'url' ? 'navigate' : 'write', { url });
        const has = await this.profileOf(given.id);
        if (has !== profile) throw usage(`Tab ${given.id} is in profile ${has}, not ${profile}; a tab keeps its profile. Open the address in a new tab of ${profile}: navigate {"url": ..., "profile": "${profile}", "newTab": true}.`, { url: url ?? 'https://example.com', profile, newTab: true });
      } else {
        const key = this.keyOf(currentActor());
        const focus = key ? this.focus.get(key) : undefined;
        if (focus === undefined || !this.alive(focus) || await this.profileOf(focus) !== profile) {
          if (action !== 'url') throw usage(`This session has no tab in profile ${profile} to go ${action} in; pass page, or navigate with a url to open one.`, { url: 'https://example.com', profile });
          newTab = true;
          profileNote = focus !== undefined && this.alive(focus) ? `Tab ${focus} is in profile ${await this.profileOf(focus)}; opened a tab in profile ${profile} instead.` : undefined;
        }
      }
    }
    if (newTab) {
      await this.launch();
      this.assertNotPaused();
      target = await this.openForCaller('navigate', profile);
      if (profileNote) target.note = profileNote;
      const key = this.keyOf(currentActor());
      if (key) this.focus.set(key, target.id);
      this.assertAllowed(target.id);
    } else target = await this.enter(pageRef, action === 'url' ? 'navigate' : 'write', { url });
    const pageId = target.id;
    this.agentPage = pageId;
    const page = this.page(pageId);
    const before = await this.pageState(page);
    await this.claim(pageId, true);
    const started = this.audit.record({ pageId, action: 'navigate', target: { action, url }, before, status: 'started' });
    const start = Date.now();
    const epoch = this.disconnects;
    let shownLines: number | undefined;
    try {
      if (action === 'url') { if (!url) throw new Error('url is required'); await this.goto(page, url); }
      else if (action === 'back') await page.goBack({ waitUntil: 'domcontentloaded' });
      else if (action === 'forward') await page.goForward({ waitUntil: 'domcontentloaded' });
      else await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(this.config.browser.settleMs);
      this.markNavigated(pageId, page.url());
      this.refs.delete(pageId);
      this.refFrames.delete(pageId);
      this.frameSeq.delete(pageId);
      this.fresh.delete(pageId);
      this.pinnedPages.delete(pageId);
      shownLines = 2;
      const after = await this.pageState(page);
      const event = this.audit.record({ pageId, action: 'navigate', target: { action, url }, before, after, durationMs: Date.now() - start, status: 'success' });
      await this.capturePage(page, event);
      return { pageId, ...this.echo(target), ...after, traceId: event.id, challenge: await this.settledHook(pageId) };
    } catch (raw) {
      const error = this.unlessDisconnected(raw, epoch, pageId);
      const failed = this.audit.record({ pageId, action: 'navigate', target: { action, url }, before, durationMs: Date.now() - start, status: 'failure', error: message(error) });
      if (raw === error) await this.capturePage(page, failed);
      // The caller has not heard of a tab opened for this call yet: name it (issue #15).
      const failure = target.from === 'new-tab' && action === 'url' && raw === error ? this.openFailed(pageId, raw) : error;
      // A load the proxy refused says so (which proxy, which setting, which profile).
      const proxy = raw === error ? await this.proxyDetails(pageId, url, raw).catch(() => undefined) : undefined;
      if (proxy) throw new WaymarkError(failure instanceof WaymarkError ? failure.code : 'NAVIGATION_FAILED', message(failure), { ...(failure instanceof WaymarkError ? failure.data : { page: pageId }), ...proxy });
      throw failure;
    } finally { this.release(pageId, shownLines); }
  }

  async snapshot(pageRef: PageRef | undefined, options: { mode?: 'full' | 'interactive'; depth?: number } = {}): Promise<SnapshotResult & { page: number; pageFrom?: PageFrom; note?: string; challenge?: ChallengeSummary }> {
    const target = await this.enter(pageRef, 'read');
    const pageId = target.id;
    this.agentPage = pageId;
    const page = this.page(pageId);
    await this.claim(pageId);
    let shownLines: number | undefined;
    try {
      const challenge = await this.recheckHook(pageId);
      const { saved, refs, storedText, frames } = await this.capture(pageId, page);
      shownLines = saved.text.split('\n').length;
      this.fresh.delete(pageId);
      // contentHash covers the ledger copy, so it cannot be used to confirm a guessed field value.
      this.audit.record({ pageId, action: 'snapshot', target: { snapshotId: saved.id, refCount: refs.size }, basisSnapshotId: saved.id, basisSnapshotHash: saved.hash, before: { url: saved.url, title: saved.title }, after: { url: saved.url, title: saved.title }, status: 'success', detail: { textLength: saved.text.length, lines: shownLines, contentHash: contentHash(storedText) } });
      // mode and depth were accepted and silently ignored before: say so instead (the snapshot is always every visible control).
      const ignored = [...(options.mode === 'full' ? ['mode "full"'] : []), ...(options.depth !== undefined ? ['depth'] : [])];
      const echo = this.echo(target);
      const note = [echo.note, ignored.length ? `${ignored.join(' and ')} ${ignored.length > 1 ? 'are' : 'is'} not supported: a snapshot always lists every visible interactive element and the h1-h3 headings. Use read for page text.` : undefined, snapshotNote(refs, page.frames().length - 1)].filter(Boolean).join(' ');
      return { ...saved, ...echo, ...(note ? { note } : {}), ...(frames.length ? { frames } : {}), ...this.idleNotice(pageId), ...(challenge ? { challenge } : {}) };
    } finally { this.release(pageId, shownLines); }
  }

  async grepSource(pageRef: PageRef | undefined, over: 'ax' | 'content') {
    if (over === 'ax') return await this.snapshot(pageRef);
    const target = await this.enter(pageRef, 'read');
    const page = this.page(target.id);
    await this.claim(target.id);
    try {
      const challenge = await this.recheckHook(target.id);
      return { ...this.echo(target), ...await this.pageState(page), text: (await this.visibleText(page)).text, challenge };
    } finally { this.release(target.id); }
  }

  async upload(pageRef: PageRef | undefined, ref: string | undefined, files: string[]) {
    const target = await this.enter(pageRef, 'write');
    const page = this.page(target.id);
    const limit = this.config.uploads?.maxBytes;
    const selected = await validateFiles(files, Number.isSafeInteger(limit) && limit! > 0 ? limit! : DEFAULT_UPLOAD_BYTES);
    const guard = () => { this.assertTaskTabWrite(target.id); this.assertAllowed(target.id); };
    await this.claim(target.id, true);
    try {
      await this.recheckHook(target.id);
      guard();
      const locator = ref ? await this.liveLocator(target.id, ref) : undefined;
      await this.uploads.select(page, this.uploadOwner(), selected.map(file => file.path), locator, this.timeout(), guard);
      const detail = { files: selected.map(({ name, bytes }) => ({ name, bytes })) };
      const after = await this.pageState(page);
      this.audit.record({ action: 'upload', status: 'success', pageId: target.id, after, detail });
      return { ok: true, ...this.echo(target), ...after, ...detail };
    } finally { this.release(target.id); }
  }

  private uploadOwner() { return this.keyOf(currentActor()) ?? 'unidentified'; }

  async diff(pageRef: PageRef | undefined) {
    const target = await this.enter(pageRef, 'read');
    const page = this.page(target.id);
    await this.claim(target.id);
    try {
      const challenge = await this.recheckHook(target.id);
      const previous = this.lastCapture.get(target.id);
      const { saved } = await this.capture(target.id, page);
      const delta = previous ? compareSnapshotLines(previous, this.lastCapture.get(target.id)!) : undefined;
      const place = { url: saved.url, title: saved.title };
      const detail = delta ? { added: delta.added.length, removed: delta.removed.length, changed: delta.changed.length } : { baseline: false };
      this.audit.record({ action: 'diff', pageId: target.id, status: 'success', after: place, detail });
      return { ...this.echo(target), ...place, snapshotId: saved.id, baseline: !!delta, challenge,
        ...(delta ?? { snapshot: saved.text, note: 'No previous snapshot for this tab.' }) };
    } finally { this.release(target.id); }
  }

  async pdf(pageRef: PageRef | undefined, options: PdfOptions) {
    const target = await this.enter(pageRef, 'read');
    const page = this.page(target.id);
    await this.claim(target.id);
    try {
      const print = this.driver?.printPdf;
      const targetId = print ? await this.targetIdOf(page) : undefined;
      const file = await savePagePdf(page, this.downloads.directory, options, print && targetId ? () => print(targetId, options) : undefined);
      const after = await this.pageState(page);
      this.audit.record({ action: 'pdf', pageId: target.id, status: 'success', after, detail: { bytes: file.bytes } });
      return { ...this.echo(target), ...after, ...file };
    } finally { this.release(target.id); }
  }

  /**
   * Collect visible interactive elements. Refs are stamped on the element and kept while it exists, so a ref from an
   * earlier snapshot stays valid and a later capture can report exactly which elements appeared or disappeared.
   */
  private async capture(pageId: number, page: Page, unchangedFrom?: Map<string, RefInfo>): Promise<{ saved: SnapshotResult; refs: Map<string, RefInfo>; storedText: string; frames: FrameInfo[] }> {
    // seed: refs handed out in frames are numbered on from the page's, so a ref names one element across all frames.
    const script = (seed: number) => `(() => {
      // Visible to a person: has size, no transparent/hidden ancestor, not clipped away by an overflow:hidden|clip ancestor.
      // Scroll containers (overflow:auto|scroll) do not count as clipping: their content is reachable by scrolling.
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        if (rect.width <= 1 || rect.height <= 1) return false;
        if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
        const style = getComputedStyle(el);
        if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) <= 0.05) return false;
        for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
          const ps = getComputedStyle(p);
          if (!/hidden|clip/.test(ps.overflow + ps.overflowX + ps.overflowY)) continue;
          const pr = p.getBoundingClientRect();
          if (Math.min(rect.right, pr.right) - Math.max(rect.left, pr.left) <= 1 || Math.min(rect.bottom, pr.bottom) - Math.max(rect.top, pr.top) <= 1) return false;
        }
        return true;
      };
      const clean = (text) => (text || '').replace(/\\s+/g, ' ').trim().slice(0, 180);
      const labelOf = (el) => {
        const by = el.getAttribute('aria-labelledby');
        if (by) { const text = by.split(/\\s+/).map(id => document.getElementById(id)?.innerText || '').join(' '); if (clean(text)) return clean(text); }
        if (el.labels && el.labels.length) return clean(Array.from(el.labels).map(l => l.innerText).join(' '));
        const wrap = el.closest('label');
        return wrap ? clean(wrap.innerText) : '';
      };
      const nameOf = (el) => clean(
        el.getAttribute('aria-label') || labelOf(el) || el.getAttribute('title') ||
        (el instanceof HTMLInputElement ? el.placeholder || (['button', 'submit', 'reset'].includes(el.type) ? el.value : '') : '') ||
        (el instanceof HTMLSelectElement ? '' : el.textContent) || el.getAttribute('name') || ''
      );
      // Fields whose value is never shown: passwords, payment cards, one-time codes, files, and fields named like them.
      const SECRET_HINT = /(^|[^a-z])(pass(word|wd|code|phrase)?|pwd|pin|cvv2?|cvc2?|csc|otp|ssn)([^a-z]|$)|card.?(number|num|no)|cc.?(num|csc|cvv|exp)|security.?code|one.?time|verif(y|ication).?code|sms.?code|auth.?code|密码|口令|卡号|验证码|校验码|安全码|动态码/i;
      const secretField = (el) => {
        if (el.type === 'password' || el.type === 'file') return true;
        const tokens = (el.getAttribute('autocomplete') || '').toLowerCase().split(/\\s+/);
        if (tokens.some(token => token.startsWith('cc-') || token === 'one-time-code' || token.endsWith('-password'))) return true;
        return SECRET_HINT.test([el.name, el.id, el.getAttribute('aria-label'), labelOf(el), el.placeholder].filter(Boolean).join(' '));
      };
      const VALUE_LIMIT = 60;
      const shownValue = (value) => {
        const chars = Array.from(value);
        return chars.length > VALUE_LIMIT ? JSON.stringify(chars.slice(0, VALUE_LIMIT).join('') + '…') + ' (' + chars.length + ' chars)' : JSON.stringify(value);
      };
      // [what the agent is shown, what the ledger keeps]: the ledger never gets a field's value.
      const stateOf = (el) => {
        if (el instanceof HTMLSelectElement) {
          const options = Array.from(el.options).filter(o => !o.disabled).map(o => clean(o.label || o.text)).filter(Boolean);
          const shown = options.slice(0, 15).map(o => JSON.stringify(o)).join(', ') + (options.length > 15 ? ', +' + (options.length - 15) + ' more' : '');
          const state = ' selected=' + JSON.stringify(clean(el.selectedOptions[0]?.label || '')) + ' options=[' + shown + ']';
          return [state, state];
        }
        if (el instanceof HTMLInputElement && ['checkbox', 'radio'].includes(el.type)) return el.checked ? [' checked', ' checked'] : [' unchecked', ' unchecked'];
        if ((el instanceof HTMLInputElement && !['button', 'submit', 'reset', 'image'].includes(el.type)) || el instanceof HTMLTextAreaElement) {
          if (!el.value) return [' empty', ' empty'];
          return [secretField(el) ? ' filled (value hidden)' : ' filled value=' + shownValue(el.value), ' filled'];
        }
        const expanded = el.getAttribute('aria-expanded');
        return expanded ? [' expanded=' + expanded, ' expanded=' + expanded] : ['', ''];
      };
      // Name from content when an element has no text: alt of images, aria-label of parts, <title> of SVG icons.
      const fromContent = (node, depth) => {
        if (depth > 6) return '';
        const parts = [];
        for (const child of Array.from(node.childNodes)) {
          if (child.nodeType === 3) { parts.push(child.textContent); continue; }
          if (child.nodeType !== 1 || child.getAttribute('aria-hidden') === 'true') continue;
          const label = child.getAttribute('aria-label');
          if (label && label.trim()) { parts.push(label); continue; }
          const tag = child.tagName.toLowerCase();
          if (tag === 'img' || (tag === 'input' && child.type === 'image')) { parts.push(child.hasAttribute('alt') ? child.getAttribute('alt') : child.getAttribute('title') || ''); continue; }
          if (tag === 'svg') { parts.push(child.querySelector('title')?.textContent || child.getAttribute('title') || ''); continue; }
          const inner = fromContent(child, depth + 1);
          parts.push(inner.trim() ? inner : child.getAttribute('title') || '');
        }
        return parts.join(' ');
      };
      // Inferred names (shown in parentheses): hints the page left for people or developers, never the accessible name.
      const GENERIC = new Set(['icon', 'icons', 'iconfont', 'ico', 'i', 'btn', 'button', 'buttons', 'header', 'toolbar', 'nav', 'navbar', 'bar', 'item', 'link', 'wrap', 'wrapper', 'container', 'box', 'svg', 'img', 'image', 'sprite', 'fa', 'fas', 'far', 'fab', 'fal', 'fad', 'fat', 'solid', 'regular', 'light', 'thin', 'duotone', 'brands', 'sharp', 'fw', 'lg', 'sm', 'xs', 'xl', 'bi', 'ri', 'mdi', 'ti', 'la', 'las', 'lar', 'lab', 'el', 'anticon', 'glyphicon', 'material', 'symbols', 'outlined', 'round', 'rounded', 'filled', 'fill', 'outline', 'line', 'default', 'primary', 'secondary', 'active', 'small', 'large', 'mini', 'inner', 'outer', 'main', 'common', 'global', 'ui', 'js', 'is', 'has']);
      const words = (token) => token.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9\\u00c0-\\uffff]+/)
        .filter(word => word && !GENERIC.has(word) && !/^[0-9]+x?$/.test(word)).join(' ');
      const ICON_CLASS = /icon|btn|^(fa|fas|far|fab|bi|ri|mdi|ti|las|lar|lab)-/i;
      const iconOfClass = (node) => {
        for (const token of (node.getAttribute('class') || '').split(/\\s+/)) if (ICON_CLASS.test(token)) { const w = words(token); if (w) return w; }
        return '';
      };
      const inferredName = (el) => {
        const hinted = [el, ...Array.from(el.querySelectorAll('[data-tooltip],[data-title],[data-original-title],[data-bs-original-title]')).slice(0, 10)];
        for (const node of hinted) for (const attr of ['data-tooltip', 'data-title', 'data-original-title', 'data-bs-original-title']) {
          const hint = clean(node.getAttribute(attr));
          if (hint) return { name: '(tooltip: ' + hint + ')' };
        }
        for (const use of Array.from(el.querySelectorAll('use')).slice(0, 5)) {
          const ref = use.getAttribute('href') || use.getAttribute('xlink:href') || '';
          const w = ref.includes('#') ? words(ref.slice(ref.lastIndexOf('#') + 1)) : '';
          if (w) return { name: '(icon: ' + w + ')' };
        }
        for (const node of [...Array.from(el.querySelectorAll('[class]')).slice(0, 20), el]) { const w = iconOfClass(node); if (w) return { name: '(icon: ' + w + ')' }; }
        if (el instanceof HTMLAnchorElement && /^https?:$/.test(el.protocol)) {
          const samePage = el.origin === location.origin && el.pathname === location.pathname && el.search === location.search;
          if (!(samePage && el.hash)) return { link: el.href };
        }
        const img = el.matches('img,input[type="image"]') ? el : el.querySelector('img');
        const src = img ? img.getAttribute('src') || '' : '';
        if (src && !src.startsWith('data:')) {
          let file = src.split(/[?#]/)[0].split('/').pop() || '';
          try { file = decodeURIComponent(file); } catch { /* keep as written */ }
          file = clean(file.replace(/\\.[a-z0-9]{2,5}$/i, ''));
          if (file) return { name: '(image: ' + file + ')' };
        }
        return { name: '' };
      };
      const textField = (el) => el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && !['button', 'submit', 'reset', 'image'].includes(el.type));
      const named = (el) => {
        const name = nameOf(el);
        if (name || textField(el)) return { name };
        const content = clean((el instanceof HTMLInputElement ? el.alt : '') || fromContent(el, 0));
        if (content) return { name: content };
        const inferred = inferredName(el);
        return inferred.link ? { name: '', link: inferred.link } : { name: inferred.name, inferred: Boolean(inferred.name) };
      };
      const selector = 'a[href],button,input,textarea,select,summary,[role="button"],[role="link"],[role="textbox"],[role="checkbox"],[role="radio"],[role="switch"],[role="tab"],[role="combobox"],[role="option"],[role="menuitem"],[role="slider"],[contenteditable="true"],[data-agent-challenge-handle]';
      window.__agentRefSeq = Math.max(window.__agentRefSeq || 0, ${seed});
      const items = [];
      for (const el of Array.from(document.querySelectorAll(selector))) {
        if (el.type === 'hidden') continue;
        // Styled controls hide the real input and draw their own look. A checkbox/radio is clicked through its visible label;
        // a transparent submit/button laid over a visible button face still takes the click itself.
        let target = el;
        if (!visible(el)) {
          const input = el instanceof HTMLInputElement ? el : null;
          const label = input && ['checkbox', 'radio'].includes(input.type) ? ((input.labels && input.labels[0]) || input.closest('label')) : null;
          const r = el.getBoundingClientRect();
          if (label && visible(label)) target = label;
          else if (!(input && ['submit', 'button'].includes(input.type) && r.width > 1 && r.height > 1 && el.parentElement && visible(el.parentElement))) continue;
        }
        let ref = target.getAttribute('data-agent-ref');
        if (!ref) { ref = 'e' + (++window.__agentRefSeq); target.setAttribute('data-agent-ref', ref); }
        // The grip of a slider challenge Waymark found (often a bare div) is listed too, so an agent can drag it (#18).
        const grip = el.hasAttribute('data-agent-challenge-handle');
        const role = el.getAttribute('role') || (grip ? 'slider' : el instanceof HTMLInputElement ? el.type : el.tagName.toLowerCase());
        const [state, stored] = stateOf(el);
        const label = named(el);
        items.push({ ref, role, ...(grip && !label.name && !label.link ? { name: '(challenge slider handle)', inferred: true } : label), state, stored });
      }
      const headings = Array.from(document.querySelectorAll('h1,h2,h3')).filter(visible)
        .map(el => el.tagName.toLowerCase() + ': ' + nameOf(el)).slice(0, 60);
      return { items, headings, document: window.__waymarkDocumentId ||= Math.random().toString(36).slice(2) };
    })()`;
    type Captured = { items: Array<{ ref: string; role: string; name: string; inferred?: boolean; link?: string; state: string; stored: string }>; headings: string[]; document: string };
    const data = await page.evaluate(script(this.frameSeq.get(pageId) ?? 0)) as Captured;
    // Frames too when the document itself has nothing to act on, or a challenge is open on the page: a verification
    // widget is often drawn in a frame. Frames of other origins are evaluated in their own context.
    const inFrames: Array<Captured & { frame: Frame; info: FrameInfo }> = [];
    const frameOf = new Map<string, Frame>();
    if (!data.items.length || this.challengeOpen(pageId)) {
      let seq = Math.max(this.frameSeq.get(pageId) ?? 0, ...data.items.map(item => refNumber(item.ref)));
      const frames = page.frames().filter(frame => frame !== page.mainFrame() && !frame.isDetached()).slice(0, 10);
      for (const [index, frame] of frames.entries()) {
        const got = await bounded(frame.evaluate(script(seq)) as Promise<Captured>, 3000).catch(() => undefined);
        if (!got) continue;
        seq = Math.max(seq, ...got.items.map(item => refNumber(item.ref)));
        for (const item of got.items) frameOf.set(item.ref, frame);
        inFrames.push({ ...got, frame, info: { frame: index + 1, url: redactUrl(frame.url()), name: frame.name(), refs: got.items.length } });
      }
      this.frameSeq.set(pageId, seq);
    }
    this.refFrames.set(pageId, frameOf);
    const id = randomUUID();
    const url = page.url();
    const title = await page.title();
    this.titles.set(pageId, title);
    const refs = new Map<string, RefInfo>();
    const storedLines = new Map<string, string>();
    const header = [`Page: ${title}`, `URL: ${url}`, `Snapshot: ${id}`, '', ...data.headings, ''];
    const lines = [...header];
    const kept = [...header];
    // The page's own elements first, then each frame's under a "Frame N: address" line.
    const groups: Array<{ items: Captured['items']; frame?: FrameInfo; base: string; heading: string[] }> = [
      { items: data.items, base: url, heading: [] },
      ...inFrames.map(got => ({ items: got.items, frame: got.info, base: got.frame.url(), heading: ['', `Frame ${got.info.frame}: ${got.info.url}${got.info.name ? ` (name ${JSON.stringify(got.info.name)})` : ''}`, ...got.headings] }))
    ];
    for (const group of groups) {
      lines.push(...group.heading);
      kept.push(...group.heading);
      for (const item of group.items) {
        // A link known only by where it goes is named after its address, with credential-like parameters masked.
        const name = item.link ? `(link: ${linkLabel(item.link, group.base)})` : item.name;
        const start = `[ref=${item.ref}] ${item.role} ${JSON.stringify(name)}`;
        const line = start + item.state;
        // An element the agent is not told about again keeps the snapshot it was last observed in (trace basis).
        const seen = unchangedFrom?.get(item.ref);
        refs.set(item.ref, { ref: item.ref, role: item.role, name, ...(item.inferred || item.link ? { nameInferred: true } : {}), ...(group.frame ? { frame: group.frame.frame } : {}), snapshotId: seen && seen.line === line ? seen.snapshotId : id, line });
        storedLines.set(item.ref, start + item.stored);
        lines.push(line);
        kept.push(start + item.stored);
      }
    }
    this.refs.set(pageId, refs);
    this.noteRefs(pageId, url, refs.keys());
    // The agent sees field values; the ledger copy of the snapshot keeps only filled/empty, like the ledger's fill entries.
    const persisted = this.audit.saveSnapshot({ id, pageId, url, title, text: kept.join('\n'), refs: Object.fromEntries([...refs].map(([ref, info]) => [ref, { ...info, line: storedLines.get(ref) }])) });
    this.snapshotHashes.set(id, persisted.hash);
    // Only snapshots that a live ref still points at are needed as a trace basis; drop the rest (no growth over time).
    const live = new Set([...this.refs.values()].flatMap(map => [...map.values()].map(info => info.snapshotId)));
    for (const key of this.snapshotHashes.keys()) if (!live.has(key)) this.snapshotHashes.delete(key);
    const text = lines.join('\n');
    this.lastCapture.set(pageId, { text, document: data.document });
    return { saved: { ...persisted, text, refs: Object.fromEntries(refs) }, refs, storedText: persisted.text, frames: inFrames.map(got => got.info) };
  }

  /** Wait until the DOM stops changing (quietMs without mutations) and finite CSS animations/transitions end, bounded by maxMs. */
  private async settle(page: Page, quietMs = 200, maxMs = 2000): Promise<void> {
    await page.evaluate(`new Promise(resolve => {
      let timer, finished = false;
      const done = () => {
        if (finished) return; finished = true; observer.disconnect(); clearTimeout(cap); clearTimeout(timer);
        const running = (document.getAnimations ? document.getAnimations() : [])
          .filter(a => a.playState === 'running' && a.effect && Number.isFinite(a.effect.getComputedTiming().endTime));
        Promise.race([Promise.all(running.map(a => a.finished.catch(() => null))), new Promise(r => setTimeout(r, 1500))]).then(() => resolve(true));
      };
      const observer = new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(done, ${quietMs}); });
      observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
      timer = setTimeout(done, ${quietMs}); const cap = setTimeout(done, ${maxMs});
    })`).catch(() => undefined);
  }

  /** After an action: what appeared, disappeared or changed state, so the agent rarely needs a separate snapshot. */
  private async changes(pageId: number, page: Page, previous: Map<string, RefInfo> | undefined, baseline: SnapshotLines | undefined, beforeUrl: string) {
    const navigated = page.url() !== beforeUrl;
    const { saved, refs } = await this.capture(pageId, page, navigated ? undefined : previous);
    const full = () => { for (const info of refs.values()) info.snapshotId = saved.id; return saved.text; };
    const actual = this.lastCapture.get(pageId)!;
    if (!baseline || !previous || navigated || baseline.document !== actual.document) {
      this.fresh.delete(pageId);
      return { navigated: navigated || !!baseline && baseline.document !== actual.document, snapshot: full() };
    }
    const appeared = [...refs.values()].filter(r => !previous.has(r.ref));
    this.fresh.set(pageId, appeared.slice(0, 20).map(r => r.ref));
    const delta = compareSnapshotLines(baseline, actual);
    if (delta.added.length > 80) return { snapshotId: saved.id, note: `${delta.added.length} lines appeared; full snapshot follows`, snapshot: full() };
    return { snapshotId: saved.id, added: delta.added, changed: delta.changed,
      removed: delta.removed.flatMap(line => /^\[ref=(e\d+)\]/.exec(line)?.[1] ?? []), removedLines: delta.removed };
  }

  /** Text of the page's frames (at most 10, 2 s each), each read in its own context, so frames of other origins too. */
  private async frameTexts(page: Page): Promise<Array<{ frame: number; url: string; name: string; text: string }>> {
    const frames = page.frames().filter(frame => frame !== page.mainFrame() && !frame.isDetached()).slice(0, 10);
    return await Promise.all(frames.map(async (frame, index) => ({
      frame: index + 1, url: redactUrl(frame.url()), name: frame.name(),
      text: await bounded(frame.evaluate('document.body?.innerText ?? ""') as Promise<string>, 2000).catch(() => '')
    })));
  }

  private async visibleText(page: Page) {
    let text = await page.evaluate('document.body?.innerText ?? ""') as string;
    const frames = !text.trim() ? await this.frameTexts(page) : undefined;
    if (frames?.some(frame => frame.text.trim())) text = frames.filter(frame => frame.text.trim()).map(frame => `[frame ${frame.frame}: ${frame.url}]\n${frame.text}`).join('\n\n');
    return { text, frames };
  }

  /**
   * Page text (or rendered HTML). `offset` starts that many characters in, so a long page can be read in parts:
   * `nextOffset` is where the next part starts. `grep` keeps only matching lines, as "LINE: text" (line numbers count
   * from 1 in the full text), and offset/limit then apply to those lines.
   */
  async read(pageRef: PageRef | undefined, limit?: number, format: 'text' | 'markdown' | 'html' = 'text', options: { offset?: number; grep?: string } = {}): Promise<{ pageId: number; page: number; pageFrom?: PageFrom; note?: string; url: string; title: string; text: string; format?: 'text'; sourceLength: number; totalLength: number; truncated: boolean; offset?: number; nextOffset?: number; matches?: number; idle?: IdleNotice; frames?: Array<{ frame: number; url: string; name: string; textLength: number }>; challenge?: ChallengeSummary }> {
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const match = options.grep ? grepMatcher(options.grep) : undefined;
    const target = await this.enter(pageRef, 'read');
    const pageId = target.id;
    const page = this.page(pageId);
    await this.claim(pageId);
    let shownLines: number | undefined;
    try {
      const challenge = await this.recheckHook(pageId);
      const { text, frames } = format === 'html'
        ? { text: await page.evaluate('document.documentElement?.outerHTML ?? ""') as string, frames: undefined }
        : await this.visibleText(page);
      const title = await page.title();
      this.titles.set(pageId, title);
      let source = text;
      let matches: number | undefined;
      if (match) {
        const lines = text.split(/\r?\n/).map((line, index) => ({ line, number: index + 1 })).filter(({ line }) => line.trim() && match(line));
        matches = lines.length;
        source = lines.map(({ line, number }) => `${number}: ${line.length > 500 ? line.slice(0, 500) + '…' : line}`).join('\n');
      }
      const end = offset + (limit ?? this.config.browser.readLimit);
      const clipped = source.slice(offset, end);
      const truncated = end < source.length;
      this.audit.record({ pageId, action: 'read', before: { url: page.url(), title }, after: { url: page.url(), title }, status: 'success', detail: { format: format === 'markdown' ? 'text' : format, ...(format === 'markdown' ? { requested: 'markdown' } : {}), textLength: clipped.length, sourceLength: text.length, totalLength: source.length, truncated, ...(offset ? { offset } : {}), ...(match ? { grep: true, matches } : {}) } });
      shownLines = Math.ceil(clipped.length / 120);
      // Markdown is not implemented: say that the text is plain text instead of passing it off as markdown.
      const echo = this.echo(target);
      const markdown = format === 'markdown' ? { format: 'text' as const } : {};
      const note = [echo.note, format === 'markdown' ? 'markdown is not implemented yet; this is the plain visible text.' : undefined, frames ? readNote(frames) : undefined].filter(Boolean).join(' ');
      const frameList = frames?.length ? { frames: frames.map(({ text: inner, ...frame }) => ({ ...frame, textLength: inner.length })) } : {};
      return { pageId, ...echo, ...markdown, ...(note ? { note } : {}), url: page.url(), title, text: clipped, sourceLength: text.length, totalLength: source.length, truncated, ...(offset ? { offset } : {}), ...(truncated ? { nextOffset: end } : {}), ...(match ? { matches } : {}), ...frameList, ...this.idleNotice(pageId), ...(challenge ? { challenge } : {}) };
    } finally { this.release(pageId, shownLines); }
  }

  async act(input: ActInput): Promise<unknown> {
    return await meters.run(newMeter(), () => this.actMetered(input));
  }

  private meter(): InputMeter | undefined { const meter = meters.getStore(); return meter ? { ...meter } : undefined; }

  private async actMetered(raw: ActInput): Promise<unknown> {
    checkRefs(raw);
    const resolved = await this.enter(raw.page, 'write');
    const input: ActOn = { ...raw, page: resolved.id };
    this.agentPage = input.page;
    const page = this.page(input.page);
    await this.claim(input.page);
    const epoch = this.disconnects;
    let shownLines: number | undefined;
    try {
      // A challenge drawn since the agent last looked is found before the step, and a page that now needs a person is refused.
      await this.recheckHook(input.page);
      this.writeGuard(input.page);
      this.assertAllowed(input.page);
      const before = await this.pageState(page);
      const previous = this.refs.get(input.page);
      const baseline = this.lastCapture.get(input.page);
      const basis = this.basisFor(input);
      const target = this.safeTarget(input);
      const capabilities = this.actionCapabilities(input);
      const info = input.ref ? previous?.get(input.ref) : undefined;
      const commit = looksLikeCommit(info?.role, info?.name);
      const pacedMs = input.kind === 'copy' ? 0 : await this.pace({ pageId: input.page, kind: input.kind, commit });
      this.writeGuard(input.page);
      await this.captureDone(page);
      this.startWork(input.page);
      // Tabs that exist now; any other tab registered by the end of the step was opened by it (link, window.open, form).
      const known = new Set(this.pages.keys());
      const started = this.audit.record({ pageId: input.page, action: input.kind, target, basisSnapshotId: basis?.snapshotId, basisSnapshotHash: basis?.hash, capabilities: [...capabilities, this.pacing.manifest], before, status: 'started', detail: { pacedMs } });
      const start = Date.now();
      let fileChooser: { fileChooserOpen: true; multiple: boolean } | undefined;
      const withPicker = async (invoke: () => Promise<unknown>) => {
        const settleMs = this.config.browser.settleMs;
        const { chooser } = await this.uploads.intercept(page, this.uploadOwner(), async () => {
          await invoke();
          await page.waitForTimeout(settleMs);
        }, Math.max(0, 150 - settleMs));
        if (chooser) fileChooser = { fileChooserOpen: true, multiple: chooser.isMultiple() };
      };
      try {
        if (input.kind === 'click' || input.kind === 'hover') {
          const point = await this.pointOf(input.page, required(input.ref, 'ref'));
          if (input.kind === 'click') await withPicker(() => this.pointerInvoke({ page, x: point.x, y: point.y }));
          else await this.pointerMove({ page, x: point.x, y: point.y }, 'hover');
        } else if (input.kind === 'fill') {
          if (!input.fields?.length) throw new Error('fields is required for fill: [{ ref, value }]');
          for (const [index, field] of input.fields.entries()) {
            if (index > 0) await this.pace({ pageId: input.page, kind: 'field', commit: false, index });
            this.writeGuard(input.page);
            await this.fillField(input.page, page, field.ref, field.value);
          }
        } else if (input.kind === 'select') {
          await this.choose(input.page, page, required(input.ref, 'ref'), required(input.value, 'value'));
        } else if (input.kind === 'type') {
          const value = required(input.value, 'value');
          const kind = input.ref ? await this.kindOf(input.page, input.ref) : undefined;
          // Selects, toggles and date-like inputs cannot take keystrokes meaningfully: route them through fill's dispatch.
          if (input.ref && kind && (kind.tag === 'SELECT' || ['checkbox', 'radio', 'date', 'time', 'datetime-local', 'month', 'week', 'color', 'range'].includes(kind.type))) await this.fillField(input.page, page, input.ref, value);
          else {
            if (input.ref) await this.focusText(input.page, page, input.ref, false);
            else await this.assertTypingTarget(page);
            await this.typeText(page, value);
          }
        } else if (input.kind === 'paste') {
          await this.focusText(input.page, page, required(input.ref, 'ref'), false);
          await this.clipboard.invoke({ page, text: input.value ?? await this.clipboard.read() });
        } else if (input.kind === 'copy') {
          const locator = await this.liveLocator(input.page, required(input.ref, 'ref'));
          const text = await locator.inputValue().catch(async () => await locator.textContent() ?? '');
          await this.clipboard.write(text);
        } else if (input.kind === 'press') {
          const key = required(input.key, 'key');
          if (key.length > 1 && !/^([A-Z][A-Za-z0-9]*|F\d+)(\+([A-Z][A-Za-z0-9]*|.))*$/.test(key)) throw usage(`press takes a key name such as Enter, Tab, ArrowDown or ControlOrMeta+A; to enter text use kind "type" or "fill"`, { kind: 'press', key: 'Enter' });
          await withPicker(() => page.keyboard.press(key));
        } else if (input.kind === 'scroll') {
          const amount = (input.amount ?? 3) * 160;
          const delta = input.direction === 'up' || input.direction === 'left' ? -amount : amount;
          await page.mouse.wheel(input.direction === 'left' || input.direction === 'right' ? delta : 0, input.direction === 'left' || input.direction === 'right' ? 0 : delta);
        } else if (input.kind === 'drag') {
          await this.drag(input.page, page, input);
        }
        if (input.kind !== 'click' && input.kind !== 'press') await page.waitForTimeout(this.config.browser.settleMs);
        const readyState = await page.evaluate('document.readyState').catch(() => null);
        if (readyState === 'loading') await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => undefined);
        await this.settle(page);
        const opened = await this.openedTabs(input, page, known);
        if (opened.length) this.rememberOpened(opened[0].id, currentActor());
        const after = await this.pageState(page);
        if (input.kind === 'paste') { const meter = meters.getStore(); if (meter) meter.pastes++; }
        const event = this.audit.record({ pageId: input.page, action: input.kind, target, basisSnapshotId: basis?.snapshotId, basisSnapshotHash: basis?.hash, capabilities: [...capabilities, this.pacing.manifest], before, after, durationMs: Date.now() - start, status: 'success', detail: { pacedMs, input: this.meter(), ...(opened.length ? { opened: opened.map(tab => tab.id) } : {}) } });
        await this.capturePage(page, event);
        const changes = input.kind === 'copy' ? undefined : await this.changes(input.page, page, previous, baseline, before.url).catch(() => undefined);
        shownLines = changes?.snapshot ? changes.snapshot.split('\n').length : (changes?.added?.length ?? 0) + (changes?.changed?.length ?? 0);
        // A page reached by submitting something cannot always be returned to; idle behaviour stays on it.
        if (after.url !== before.url) {
          if (commit || input.kind === 'press' || info?.role === 'submit') this.pinnedPages.set(input.page, 'shows the result of a submission');
          else this.pinnedPages.delete(input.page);
        }
        // Reported only when the step opened a tab: the changes above describe the page acted on, not the new tab.
        const report = opened.length ? {
          opened,
          note: `This action opened ${opened.length === 1 ? 'tab' : 'tabs'} ${opened.map(tab => tab.id).join(', ')}; changes describe page ${input.page}. To continue in the new tab, use page ${opened[0].id}.`
        } : {};
        return { ok: true, ...this.echo(resolved), traceId: event.id, before, after, changes, ...report, ...fileChooser, ...this.idleNotice(input.page), challenge: await this.settledHook(input.page) };
      } catch (raw) {
        const error = this.unlessDisconnected(raw, epoch, input.page);
        const failed = this.audit.record({ pageId: input.page, action: input.kind, target, basisSnapshotId: basis?.snapshotId, basisSnapshotHash: basis?.hash, capabilities: [...capabilities, this.pacing.manifest], before, durationMs: Date.now() - start, status: 'failure', error: message(error), detail: { pacedMs, input: this.meter() } });
        if (raw === error) await this.capturePage(page, failed);
        throw error;
      }
    } finally { this.release(input.page, shownLines); }
  }

  private timeout(): number { return this.config.browser.actionTimeoutMs ?? 5000; }

  /** A step that failed because the connection dropped under it: say so, and that it was not repeated. */
  private unlessDisconnected(error: unknown, epoch: number, pageId: number): unknown {
    if (this.disconnects === epoch) return error;
    return new WaymarkError('CONNECTION_LOST', `${CONNECTION_LOST}. Waymark reconnected but did not repeat the step, which may or may not have taken effect: take a snapshot of page ${pageId} before doing it again.`, { page: pageId, mayHaveTakenEffect: true });
  }

  /**
   * Tabs that appeared while a step ran: each is reported with its id, address and title, attributed to the acting
   * agent (tabs list shows it as openedBy) and recorded in the ledger as tabs.new on that page, like tabs it opens itself.
   */
  private async openedTabs(input: ActOn, source: Page, known: Set<number>): Promise<Array<{ id: number; url: string; title: string }>> {
    const unclaimed = () => [...this.pages].filter(([id, page]) => !known.has(id) && !this.reportedTabs.has(id) && !page.isClosed());
    if (!unclaimed().length) return [];
    // A tab another call is creating right now registers before it is claimed: let that finish first.
    for (const deadline = Date.now() + 3000; this.creatingTabs > 0 && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 25));
    const fresh = unclaimed();
    if (!fresh.length) return [];
    const actor = currentActor();
    const found = await Promise.all(fresh.map(async ([id, page]) => {
      // Chromium links a popup to the page that opened it: a tab with another opener came from somewhere else.
      const opener = await page.opener().catch(() => null);
      if (opener && opener !== source) return undefined;
      if (this.canClaimPopup && !await this.canClaimPopup(page).catch(() => false)) return undefined;
      this.reportedTabs.add(id);
      // A new tab starts blank and then loads its address; report the address it was opened for.
      if (!page.url() || page.url() === 'about:blank') await page.waitForURL(url => url.href !== 'about:blank', { timeout: 2000, waitUntil: 'commit' }).catch(() => undefined);
      await page.waitForLoadState('domcontentloaded', { timeout: this.timeout() }).catch(() => undefined);
      // The page filter can drop a window once it has an address (Waymark's own windows): those are not agent tabs.
      if (page.isClosed() || this.pages.get(id) !== page) return undefined;
      if (this.config.browser.automationViewport) await page.setViewportSize(this.config.browser.automationViewport).catch(() => undefined);
      const title = await page.title().catch(() => '');
      this.titles.set(id, title);
      return { id, page, url: page.url(), title };
    }));
    const opened: Array<{ id: number; url: string; title: string }> = [];
    for (const tab of found) {
      if (!tab) continue;
      if (actor && !this.openers.has(tab.id)) this.ownTab(tab.id, actor);
      this.audit.record({ pageId: tab.id, action: 'tabs.new', target: { from: input.page, via: input.kind, ...(input.ref ? { ref: input.ref } : {}) }, after: { url: tab.url, title: tab.title }, status: 'success' });
      try { await this.tabOpenedHook?.(tab.id, actor, tab.page); } catch { /* badge only */ }
      opened.push({ id: tab.id, url: tab.url, title: tab.title });
    }
    return opened.sort((a, b) => a.id - b.id);
  }

  /**
   * `type` without a ref types at the caret: refuse when no editable control has focus, instead of reporting success for
   * keystrokes that went nowhere. Focus inside an iframe of another origin cannot be inspected and is let through.
   */
  private async assertTypingTarget(page: Page): Promise<void> {
    const focus = await page.evaluate(`(() => {
      let doc = document, el = doc.activeElement;
      for (let depth = 0; depth < 10; depth++) {
        while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
        if (!el || (el.tagName !== 'IFRAME' && el.tagName !== 'FRAME')) break;
        let inner = null;
        try { inner = el.contentDocument; } catch { inner = null; }
        if (!inner) return { ok: true };
        doc = inner; el = inner.activeElement;
      }
      if (doc.designMode === 'on' || (el && el.isContentEditable)) return { ok: true };
      if (!el || el === doc.body || el === doc.documentElement) return { ok: false };
      const tag = el.tagName.toLowerCase(), type = (el.getAttribute('type') || el.type || '').toLowerCase(), role = (el.getAttribute('role') || '').toLowerCase();
      const textual = tag === 'textarea' || (tag === 'input' && !['button', 'submit', 'reset', 'image', 'checkbox', 'radio', 'file', 'range', 'color', 'hidden'].includes(type));
      const readOnly = Boolean(el.readOnly || el.disabled || el.getAttribute('aria-readonly') === 'true' || el.getAttribute('aria-disabled') === 'true');
      if ((textual || ['textbox', 'searchbox', 'combobox'].includes(role)) && !readOnly) return { ok: true };
      const wrap = el.closest && el.closest('label');
      const name = (el.getAttribute('aria-label') || (el.labels && el.labels[0] && el.labels[0].innerText) || (wrap && wrap.innerText) || el.getAttribute('title') || el.getAttribute('placeholder') || (textual ? '' : el.innerText) || '').replace(/\\s+/g, ' ').trim().slice(0, 60);
      const ref = el.getAttribute('data-agent-ref');
      return { ok: false, what: (readOnly ? 'read-only ' : '') + (role || (tag === 'input' ? type || 'text' : tag)) + ' ' + JSON.stringify(name) + (ref ? ' [ref=' + ref + ']' : '') };
    })()`) as { ok: boolean; what?: string };
    if (focus.ok) return;
    const where = focus.what ? `focus is on ${focus.what}` : 'nothing has focus';
    throw new Error(`Nothing to type into: ${where}. To enter text into a field, pass its ref (act kind "type" with ref; CLI: waymark type PAGE TEXT --ref eN), or click the field first; to send keys such as Enter or Tab, use press.`);
  }

  private async pointOf(pageId: number, ref: string): Promise<{ x: number; y: number }> {
    const locator = await this.liveLocator(pageId, ref);
    await locator.scrollIntoViewIfNeeded({ timeout: this.timeout() }).catch(() => undefined);
    const box = await locator.boundingBox({ timeout: this.timeout() });
    if (!box) throw new Error(`Target ${ref} is not visible; take a snapshot to see what is on screen`);
    return { x: box.x + box.width * (0.3 + Math.random() * 0.4), y: box.y + box.height * (0.3 + Math.random() * 0.4) };
  }

  /**
   * Press, move and let go the way a hand does (HumanDrag): the pointer travels to where it presses, holds a moment,
   * drags on an eased path that slows into the target (a little past it and back), and lets go. It starts at a ref or a
   * point and ends at a ref, a point or an offset from the start. Refs inside frames work like any other: their boxes
   * are in the page's viewport coordinates. The start is scrolled into view; both ends must then be on screen, since a
   * drag cannot scroll while it holds.
   */
  private async drag(pageId: number, page: Page, input: ActOn): Promise<void> {
    const start = input.ref ? await this.pointOf(pageId, input.ref) : input.from!;
    const end = typeof input.to === 'string' ? await this.dropPoint(pageId, input.to)
      : input.to ?? { x: start.x + (input.dx ?? 0), y: start.y + (input.dy ?? 0) };
    const view = await page.evaluate('({ width: window.innerWidth, height: window.innerHeight })') as { width: number; height: number };
    const outside = (point: ViewportPoint) => point.x < 0 || point.y < 0 || point.x > view.width || point.y > view.height;
    const where = (point: ViewportPoint) => `(${Math.round(point.x)}, ${Math.round(point.y)})`;
    if (outside(start)) throw usage(`The drag would start at ${where(start)}, outside the visible ${view.width}x${view.height} viewport. Points are CSS pixels from the viewport's top left corner; take a screenshot or a snapshot to find the element.`, { kind: 'drag', ref: 'e12', dx: 180 });
    if (outside(end)) throw usage(`The drag would end at ${where(end)}, outside the visible ${view.width}x${view.height} viewport${typeof input.to === 'string' ? ` (${input.to} is off screen)` : ''}. A drag cannot scroll while it holds: scroll so both ends are visible, or drag in shorter steps.`, { kind: 'drag', ref: 'e12', dx: 180 });
    await this.pointerMove({ page, x: start.x, y: start.y }, 'click');
    const meter = meters.getStore();
    if (meter) meter.pointerPaths++;
    await page.mouse.down();
    try {
      await page.waitForTimeout(90 + Math.random() * 140);
      const at = await dragTo(page, start, end);
      await release(page);
      // The pointer actor's next path starts where the drag let go, not where it last moved by itself.
      this.actor.place?.(page, at);
    } catch (error) {
      await page.mouse.up().catch(() => undefined);
      throw error;
    }
  }

  /** Where a drag lets go over a ref: near the middle of its box, without scrolling (that would move the start). */
  private async dropPoint(pageId: number, ref: string): Promise<ViewportPoint> {
    const box = await (await this.liveLocator(pageId, ref)).boundingBox({ timeout: this.timeout() });
    if (!box) throw new Error(`Drop target ${ref} is not visible; take a snapshot to see what is on screen`);
    return { x: box.x + box.width * (0.4 + Math.random() * 0.2), y: box.y + box.height * (0.4 + Math.random() * 0.2) };
  }

  private async kindOf(pageId: number, ref: string): Promise<{ tag: string; type: string; role: string; checked: boolean }> {
    return await (await this.liveLocator(pageId, ref)).evaluate(el => ({
      tag: el.tagName, type: (el as HTMLInputElement).type ?? '', role: el.getAttribute('role') ?? '', checked: Boolean((el as HTMLInputElement).checked)
    }), undefined, { timeout: this.timeout() });
  }

  /** Click into a text control, clear it if asked, leaving the caret ready for typing. */
  private async focusText(pageId: number, page: Page, ref: string, clear: boolean): Promise<void> {
    const point = await this.pointOf(pageId, ref);
    await this.pointerInvoke({ page, x: point.x, y: point.y });
    if (clear) { await page.keyboard.press(`${primaryModifier()}+A`); await page.keyboard.press('Backspace'); }
  }

  /** fill dispatches by control type: text-like controls are typed, selects chosen, checkboxes/radios toggled, date-like set. */
  private async fillField(pageId: number, page: Page, ref: string, value: string): Promise<void> {
    const kind = await this.kindOf(pageId, ref);
    if (kind.tag === 'SELECT' || kind.role === 'combobox' && kind.tag !== 'INPUT') return await this.choose(pageId, page, ref, value);
    if (kind.type === 'checkbox' || kind.type === 'radio' || kind.role === 'checkbox' || kind.role === 'radio' || kind.role === 'switch') {
      const want = kind.type === 'radio' || kind.role === 'radio' ? true : !/^(false|0|no|off|unchecked|)$/i.test(value.trim());
      if (want !== kind.checked) { const point = await this.pointOf(pageId, ref); await this.pointerInvoke({ page, x: point.x, y: point.y }); }
      return;
    }
    if (['date', 'time', 'datetime-local', 'month', 'week', 'color', 'range'].includes(kind.type)) {
      const point = await this.pointOf(pageId, ref);
      await this.pointerMove({ page, x: point.x, y: point.y });
      await this.locator(pageId, ref).fill(value, { timeout: this.timeout() });
      return;
    }
    if (kind.type === 'file') throw new Error('File inputs need an upload action; fill cannot set files');
    await this.focusText(pageId, page, ref, true);
    await this.typeText(page, value);
  }

  /** Choose an option by its visible label (or value): native <select>, or a custom combobox opened and picked by pointer. */
  private async choose(pageId: number, page: Page, ref: string, value: string): Promise<void> {
    const locator = this.locator(pageId, ref);
    const kind = await this.kindOf(pageId, ref);
    const point = await this.pointOf(pageId, ref);
    if (kind.tag === 'SELECT') {
      await this.pointerMove({ page, x: point.x, y: point.y });
      const options = await locator.evaluate(el => Array.from((el as HTMLSelectElement).options).map(o => ({ label: (o.label || o.text).trim(), value: o.value })));
      const wanted = value.trim().toLowerCase();
      const match = options.find(o => o.label.toLowerCase() === wanted || o.value.toLowerCase() === wanted)
        ?? options.find(o => o.label.toLowerCase().includes(wanted) && wanted.length > 0);
      if (!match) throw new Error(`No option "${value}" in ${ref}; options: ${options.map(o => o.label).filter(Boolean).slice(0, 20).join(' | ')}`);
      await locator.selectOption({ value: match.value }, { timeout: this.timeout() });
      return;
    }
    await this.pointerInvoke({ page, x: point.x, y: point.y });
    await this.settle(page, 150, 1500);
    const option = page.getByRole('option', { name: value }).or(page.getByRole('menuitem', { name: value })).first();
    const box = await option.boundingBox({ timeout: this.timeout() }).catch(() => null);
    if (!box) throw new Error(`Opened ${ref} but no visible option named "${value}"; take a snapshot to read the options`);
    await this.pointerInvoke({ page, x: box.x + box.width / 2, y: box.y + box.height / 2 });
  }

  /** User-held control lease: while paused every agent read/write and ambient movement is refused. */
  isPaused(): boolean { return this.paused; }
  setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    this.audit.record({ action: 'settings.control', status: 'info', detail: { paused } });
    this.onStatus?.();
  }
  busyCount(): number { return this.busyPages.size; }
  pageCount(): number { return [...this.pages.values()].filter(page => !page.isClosed()).length; }

  private assertAllowed(pageId: number): void {
    this.assertNotPaused();
    try { this.guard(pageId); }
    catch (error) { throw error instanceof WaymarkError ? error : new WaymarkError('HUMAN_TAKEOVER', message(error), { page: pageId }); }
  }

  getAmbientMouseState(): { enabled: boolean; moving: boolean } { return this.ambient.state(); }
  setAmbientMouseEnabled(enabled: boolean): void {
    this.config.browser.ambientMouse.enabled = enabled;
    if (enabled) this.ambient.start(); else this.ambient.stop();
    this.audit.record({ action: 'settings.ambientMouse', status: 'info', detail: { enabled } });
  }

  /** Pluggable capability slots: which registered providers can fill each one, and which is active. */
  slots(): Record<CapabilitySlot, { active: string; providers: Array<{ id: string; version: string; description: string; runtime: string }> }> {
    const result = {} as ReturnType<BrowserRuntime['slots']>;
    for (const slot of CAPABILITY_SLOTS) {
      result[slot] = {
        active: this.activeId(slot),
        providers: this.capabilities.list().filter(item => fitsSlot(slot, this.capabilities.get(item.id)))
          .map(({ id, version, description, runtime }) => ({ id, version, description, runtime }))
      };
    }
    return result;
  }

  setSlot(slot: CapabilitySlot, id: string): void {
    if (this.activeId(slot) === id) return;
    const provider = this.capabilities.get(id);
    if (!fitsSlot(slot, provider)) throw new Error(`${id} cannot fill the ${slot} slot`);
    if (slot === 'pointer') { this.actor = provider as unknown as PointerActor; this.config.capabilities.pointer = id; }
    else if (slot === 'keyboard') { this.keyboard = provider as unknown as KeyboardActor; this.config.capabilities.keyboard = id; }
    else if (slot === 'pacing') { this.pacing = provider as unknown as PacingModel; this.config.capabilities.pacing = id; }
    else if (slot === 'idle') { this.idle = provider as unknown as IdlePlanner; this.config.capabilities.idle = id; }
    else if (slot === 'clipboard') { this.clipboard = provider as unknown as ClipboardCapability; this.config.capabilities.clipboard = id; }
    else this.config.capabilities.challengeOcr = id;
    this.audit.record({ action: `settings.${slot}`, status: 'info', detail: { provider: id } });
  }

  private activeId(slot: CapabilitySlot): string {
    if (slot === 'pacing') return this.config.capabilities.pacing ?? 'action.pacing.human';
    if (slot === 'idle') return this.config.capabilities.idle ?? 'idle.adaptive';
    return slot === 'pointer' ? this.config.capabilities.pointer : slot === 'keyboard' ? this.config.capabilities.keyboard ?? 'action.keyboard.human' : slot === 'clipboard' ? this.config.capabilities.clipboard : this.config.capabilities.challengeOcr;
  }

  getPointerProviderId(): string { return this.config.capabilities.pointer; }

  getClipboardProviderId(): string { return this.config.capabilities.clipboard; }
  setClipboardProvider(id: string): void { this.setSlot('clipboard', id); }

  /**
   * The page of a tab the shell just made: by the token in its address, or, given the shell's tab id, by its DevTools
   * target. The address alone is not enough: the tab loads about:blank#token, and that in-document navigation of the
   * initial blank page does not always reach Playwright, so the page stayed about:blank and the tab was not found.
   */
  async findPageByUrl(fragment: string, shellId?: number): Promise<Page> {
    await this.launch();
    const known = new Set(this.pages.values());
    const checked = new Set<Page>();
    // A new tab needs a new renderer process; on a busy machine (little free memory) that alone can take over 10 s.
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const pages = this.context!.pages();
      const page = pages.find(item => item.url().includes(fragment));
      if (page) return page;
      if (shellId !== undefined && hasShellTargets()) {
        for (const candidate of pages) {
          if (known.has(candidate) || checked.has(candidate) || candidate.isClosed()) continue;
          const target = await this.targetIdOf(candidate);
          if (!target) continue;
          checked.add(candidate);
          if (shellIdForTarget(target) === shellId) return candidate;
        }
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(`Electron page target not found: ${fragment}`);
  }

  async getPage(pageId: number): Promise<Page> { await this.launch(); return this.page(pageId); }
  lastSuccessfulActionId(): string | undefined { return this.audit.list(20).find(e => e.status === 'success' && e.pageId)?.id; }

  /** How long tabs close waits for the page to be gone (the desktop shell closes its tab asynchronously). */
  tabCloseWaitMs = 5000;

  private async closedWithin(page: Page, ms: number): Promise<boolean> {
    if (page.isClosed()) return true;
    await new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); page.off('close', done); resolve(); };
      const timer = setTimeout(done, ms);
      page.once('close', done);
    });
    return page.isClosed();
  }

  /**
   * A new tab whose first load failed (an unreachable site, a TLS error). The tab is kept: its error page shows a person
   * what went wrong. The error names it, so the agent can close or reuse it instead of leaving an unknown tab (issue #15).
   */
  private openFailed(pageId: number, error: unknown): WaymarkError {
    const reason = message(error).split('\n')[0];
    return new WaymarkError(error instanceof Error && error.name === 'TimeoutError' ? 'TIMEOUT' : 'NAVIGATION_FAILED',
      `New tab ${pageId} could not load the address (${reason}). The tab stays open on the browser's error page.`, {
        page: pageId, hint: `Close it with tabs {"action": "close", "page": ${pageId}} (CLI: waymark close ${pageId}), or load another address in it with navigate {"page": ${pageId}, "url": "..."}.`
      });
  }

  private async goto(page: Page, url: string): Promise<void> {
    if (!await this.handleNavigation?.(page, url)) await page.goto(url, { waitUntil: 'domcontentloaded' });
  }

  /** `claim` runs once the tab exists and before it loads, so a tab whose load fails still belongs to its caller. */
  private async newPage(url: string, profile = DEFAULT_PROFILE, claim?: (id: number) => Promise<void>): Promise<PageSummary> {
    // A tab made here is opened by tabs new, not by a step another agent is running meanwhile (see openedTabs).
    this.creatingTabs++;
    let page: Page;
    let id: number;
    try {
      if (this.pageFactory) page = await this.pageFactory('about:blank', profile);
      else {
        const context = await this.contextFor(profile);
        // A profile's context opens with one blank page: that is its first tab.
        const unused = profile !== DEFAULT_PROFILE ? context.pages().find(item => !this.ids.has(item) && item.url() === 'about:blank' && !item.isClosed()) : undefined;
        page = unused ?? await context.newPage();
      }
      id = this.register(page);
      if (profile !== DEFAULT_PROFILE) this.pageProfiles.set(id, profile);
      this.reportedTabs.add(id);
    } finally { this.creatingTabs--; }
    if (this.config.browser.automationViewport) await page.setViewportSize(this.config.browser.automationViewport);
    await claim?.(id);
    try { await this.goto(page, url); }
    catch (error) {
      this.activePage = id;
      const ownership = this.tabOwnership.get(id);
      if (ownership) { ownership.error = 'NAVIGATION_FAILED'; this.onTaskTabChange?.(id, 'updated'); }
      const failure = this.openFailed(id, error);
      const proxy = await this.proxyDetails(id, url, error).catch(() => undefined);
      throw proxy ? new WaymarkError(failure.code, failure.message, { ...failure.data, ...proxy }) : failure;
    }
    this.activePage = id;
    return { id, url: page.url(), title: await page.title(), active: true, ...(profile !== DEFAULT_PROFILE ? { profile } : {}) };
  }

  private register(page: Page, keep?: number): number {
    if (!this.pageFilter(page)) return 0;
    const existing = this.ids.get(page);
    if (existing) return existing;
    const id = keep ?? this.nextPageId++;
    this.ids.set(page, id);
    this.pages.set(id, page);
    if (!this.tabOwnership.has(id)) this.tabOwnership.set(id, { lastUsed: Date.now() });
    this.onTaskTabChange?.(id, 'updated');
    if (!this.activePage) this.activePage = id;
    // The tab's profile: its context's with the Chrome driver; asked of the shell in the desktop app (a window.open of a
    // profile's tab is in that profile too).
    const contextProfile = this.profileContexts.size ? this.contextProfiles.get(page.context()) : undefined;
    if (contextProfile) this.pageProfiles.set(id, contextProfile);
    else if (this.driver?.profiles && profileNames(this.config).length > 1) void this.profileOf(id).catch(() => undefined);
    // With a driver that reconnects, pages also "close" when the connection drops (Playwright closes them before it
    // reports the drop); those tabs still exist and come back on reconnect, so decide once the drop is known.
    page.on('close', () => {
      const gone = () => { if (this.pages.get(id) === page && !this.lostAt && !this.reconnecting) this.unregister(id); };
      if (this.driver?.reconnect) setImmediate(gone); else gone();
    });
    page.on('crash', () => { if (this.pages.get(id) === page) this.pageCrashed(id); });
    page.on('framenavigated', frame => {
      if (frame !== page.mainFrame() || this.pages.get(id) !== page) return;
      this.uploads.forget(page);
      const url = frame.url();
      if (this.pageFilter(page) && url !== `http://${this.config.server.host}:${this.config.server.port}/home`) {
        void recordVisit(this.audit, page, id, this.pageProfiles.get(id), url).catch(() => undefined);
      }
    });
    // The DevTools target id survives a reconnect, and maps the tab to the desktop shell's own tab (close reasons).
    if (this.driver?.reconnect || hasShellTargets()) void this.targetIdOf(page).then(target => {
      if (!target || this.pages.get(id) !== page) return;
      if (this.driver?.reconnect) this.pageTargets.set(id, target);
      const shellId = shellIdForTarget(target);
      if (shellId !== undefined) this.shellIds.set(id, shellId);
    });
    // A window registered before its first load (blank URL) is checked again once it has one.
    if (!page.url() || page.url() === 'about:blank') page.once('framenavigated', () => { if (!this.pageFilter(page)) this.unregister(id, null); });
    return id;
  }

  /** Forget a tab. `reason` says why it closed when nothing more specific was noted; null: not a tab (Waymark's own window). */
  private unregister(id: number, reason?: CloseReason | null): void {
    const page = this.pages.get(id);
    if (page) this.onTaskTabChange?.(id, 'closed');
    const help = this.humanHelp?.pending(id);
    if (help) this.humanHelp?.finish(help.id, 'cancelled', 'Tab closed');
    this.tabOwnership.delete(id);
    if (page && reason !== null) this.bury(id, page, this.pendingClose.get(id) ?? reason ?? { kind: 'unknown' });
    const order = [...this.pages.keys()];
    const index = order.indexOf(id);
    this.pages.delete(id);
    if (page) this.uploads.forget(page);
    this.lastCapture.delete(id);
    this.refs.delete(id);
    this.refFrames.delete(id);
    this.frameSeq.delete(id);
    this.tabTakeovers.delete(id);
    for (const [key, event] of this.work) if (event.tabId === id) this.endWork(key);
    if (this.busyPages.delete(id)) this.onStatus?.();
    this.observedAt.delete(id);
    this.shown.delete(id);
    this.fresh.delete(id);
    this.pinnedPages.delete(id);
    this.openers.delete(id);
    this.reportedTabs.delete(id);
    this.pageTargets.delete(id);
    this.pendingClose.delete(id);
    this.crashed.delete(id);
    this.titles.delete(id);
    this.shellIds.delete(id);
    this.seenRefs.delete(id);
    this.navigations.delete(id);
    this.captureUrls.delete(id);
    this.pageProfiles.delete(id);
    if (this.activePage === id) this.activePage = order[index + 1] ?? order[index - 1] ?? 0;
  }

  private page(id: number): Page {
    const page = this.pages.get(id);
    if (!page || page.isClosed()) throw this.missingPage(id);
    return page;
  }

  private async listPages(): Promise<PageSummary[]> {
    const result: PageSummary[] = [];
    for (const [id, page] of this.pages) {
      if (page.isClosed()) continue;
      const opener = this.openers.get(id);
      const title = await page.title();
      this.titles.set(id, title);
      const profile = await this.profileOf(id);
      result.push({ id, url: page.url(), title, active: id === this.activePage, ...(profile !== DEFAULT_PROFILE ? { profile } : {}), ...(opener ? { openedBy: { agent: opener.agent, session: opener.session, window: opener.window } } : {}) });
    }
    return result;
  }

  private locator(pageId: number, ref: string) {
    const info = this.refs.get(pageId)?.get(ref);
    if (!info) throw this.staleRef(pageId, ref);
    // A ref from a frame is found in that frame; a frame that went away took the element with it.
    const frame = this.refFrames.get(pageId)?.get(ref);
    if (frame?.isDetached()) throw this.staleRef(pageId, ref, true);
    return (frame ?? this.page(pageId)).locator(`[data-agent-ref="${ref}"]`);
  }

  private basisFor(input: ActOn): { snapshotId: string; hash?: string } | undefined {
    const ref = input.ref ?? input.fields?.[0]?.ref;
    if (!ref) return undefined;
    const info = this.refs.get(input.page)?.get(ref);
    if (!info) throw this.staleRef(input.page, ref);
    return { snapshotId: info.snapshotId, hash: this.snapshotHashes.get(info.snapshotId) };
  }

  private actionCapabilities(input: ActOn): Array<{ id: string; version: string }> {
    if (input.kind === 'click' || input.kind === 'hover' || input.kind === 'select' || input.kind === 'drag') return [this.actor.manifest];
    if (input.kind === 'fill' || input.kind === 'type') return [this.actor.manifest, this.keyboardFor(this.page(input.page)).manifest];
    if (input.kind === 'paste' || input.kind === 'copy') return [this.clipboard.manifest];
    return [];
  }

  private safeTarget(input: ActInput): unknown {
    if (input.kind === 'fill') return { fields: input.fields?.map(f => ({ ref: f.ref, valueLength: f.value.length })) };
    if (input.kind === 'paste' || input.kind === 'type' || input.kind === 'select') return { ref: input.ref, valueLength: input.value?.length };
    if (input.kind === 'copy') return { ref: input.ref };
    if (input.kind === 'drag') return { ref: input.ref, from: input.from, to: input.to, dx: input.dx, dy: input.dy };
    return { ref: input.ref, key: input.key, direction: input.direction, amount: input.amount };
  }

  private async pageState(page: Page): Promise<{ url: string; title: string }> {
    const title = await page.title();
    const id = this.ids.get(page);
    if (id) this.titles.set(id, title);
    return { url: page.url(), title };
  }

  private resolveExecutable(): string | undefined {
    if (this.config.browser.executablePath !== 'auto') return fromRoot(this.config.browser.executablePath);
    // A Chrome named in WAYMARK_CHROME comes first (CI and machines without one of the paths below, issue #15).
    const named = process.env.WAYMARK_CHROME?.trim();
    if (named) {
      if (!existsSync(fromRoot(named))) throw new Error(`WAYMARK_CHROME names ${named}, which does not exist`);
      return fromRoot(named);
    }
    const local = process.env.LOCALAPPDATA ?? '';
    const candidates = process.platform === 'win32' ? [
      `${local}\\Google\\Chrome\\Application\\chrome.exe`,
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
    ] : process.platform === 'darwin' ? [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      // Installed without admin rights, Chrome goes to the user's own Applications folder.
      join(homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
    ] : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge', '/snap/bin/chromium'];
    const found = candidates.find(existsSync);
    if (!found) throw new Error('No Chromium executable found; set browser.executablePath or WAYMARK_CHROME');
    return found;
  }
}

/** An address without its #fragment: moving to an anchor keeps the document (and its refs). */
function withoutHash(url: string): string { const at = url.indexOf('#'); return at < 0 ? url : url.slice(0, at); }

function safeAddress(address: string, base: string): string { try { return new URL(address, base).href; } catch { return address.slice(0, 200); } }

/** Pixel size of a PNG or JPEG, read from its header. */
export function imageSize(bytes: Buffer): { width: number; height: number } | undefined {
  if (bytes.length > 24 && bytes.readUInt32BE(0) === 0x89504e47) return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  if (bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    for (let at = 2; at + 9 < bytes.length;) {
      if (bytes[at] !== 0xff) { at++; continue; }
      const marker = bytes[at + 1];
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { height: bytes.readUInt16BE(at + 5), width: bytes.readUInt16BE(at + 7) };
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { at += 2; continue; }
      at += 2 + bytes.readUInt16BE(at + 2);
    }
  }
  return undefined;
}

/** How a link named only by its address is shown: path on this site, host and path elsewhere; secrets in the query masked. */
function linkLabel(href: string, pageUrl: string): string {
  const masked = redactUrl(href);
  try {
    const target = new URL(masked);
    let origin = '';
    try { origin = new URL(pageUrl).origin; } catch { /* not a URL */ }
    const path = target.pathname + target.search;
    return (target.origin === origin ? path : target.host + (path === '/' ? '' : path)).slice(0, 120);
  } catch { return masked.slice(0, 120); }
}

/**
 * Refs are the e12-style ids a snapshot hands out. Anything else is a malformed call: say so at once, before the step
 * waits on idle behaviour or pacing, instead of reporting a stale ref seconds later (issue #6: `fill 14 e1=Tom`).
 */
/** A frame whose elements a snapshot lists: its number in the snapshot, address (masked), name and how many refs. */
export interface FrameInfo { frame: number; url: string; name: string; refs: number }

const refNumber = (ref: string) => Number(ref.slice(1)) || 0;

function bounded<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
    timer.unref?.();
    work.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}

/** Said with a snapshot whose page has nothing of its own to act on: where the elements came from, or what to do. */
export function snapshotNote(refs: Map<string, RefInfo>, frameCount: number): string | undefined {
  const own = [...refs.values()].filter(info => info.frame === undefined).length;
  if (own) return undefined;
  if (refs.size) return 'The page\'s own document has no interactive elements; the ones listed are inside its frames (under the "Frame N: address" lines), and their refs work like any other.';
  if (frameCount > 0) return `The page's own document and its ${frameCount} frame${frameCount > 1 ? 's' : ''} have no interactive elements Waymark can reach. read shows their text; take a screenshot to see the page.`;
  return 'The page has no interactive elements and no frames. If read shows no text either, it may still be loading or be between redirects: wait {"ms": 1000} and snapshot again, or navigate {"action": "reload"}.';
}

/** Said with a read of a document that has no text of its own. */
export function readNote(frames: Array<{ frame: number; url: string; text: string }>): string {
  const filled = frames.filter(frame => frame.text.trim());
  if (filled.length) return `The page's own document has no text; this is the text of ${filled.length === 1 ? 'its frame' : `${filled.length} of its frames`}, each after a "[frame N: address]" line. snapshot lists the frames' interactive elements too.`;
  if (frames.length) return `The page's own document and its ${frames.length} frame${frames.length > 1 ? 's' : ''} have no text: the content may be drawn (canvas, images) or not loaded yet. Take a snapshot or a screenshot, or wait {"ms": 1000} and read again.`;
  return 'The page\'s document is empty (no text) and has no frames: it may still be loading or be between redirects. wait {"ms": 1000} and read again, or navigate {"action": "reload"}.';
}

export function checkRefs(input: Pick<ActInput, 'kind' | 'ref' | 'fields' | 'to' | 'from' | 'dx' | 'dy'>): void {
  const valid = /^e[0-9]+$/;
  const bad = (ref: string) => {
    const pair = /^(e[0-9]+)=/.exec(ref);
    return usage(pair
      ? `Invalid ref "${ref}": it looks like REF=VALUE. Pass fields as [{"ref": "${pair[1]}", "value": "..."}] (CLI: waymark fill PAGE ${pair[1]}=VALUE).`
      : `Invalid ref "${ref}": refs look like e12 and come from the page's snapshot.`);
  };
  if (input.ref !== undefined && !valid.test(input.ref)) throw bad(input.ref);
  if (input.kind === 'fill') {
    if (!input.fields?.length) throw usage('fill needs fields: [{"ref": "e12", "value": "..."}] or {"e12": "..."} (CLI: waymark fill PAGE e12=VALUE ...).', { kind: 'fill', fields: { e12: '...' } });
    for (const field of input.fields) if (!valid.test(field.ref)) throw bad(field.ref);
  }
  if (input.kind === 'drag') {
    if (typeof input.to === 'string' && !valid.test(input.to)) throw bad(input.to);
    checkDrag(input);
  }
}

const DRAG_EXAMPLE = { kind: 'drag', ref: 'e12', to: 'e15' };

/**
 * A drag names one start (ref, or a point `from`) and one end (`to`, a ref or a point; or `dx`/`dy`, pixels from the
 * start). Points are CSS pixels in the page's viewport. Checked before the step waits on pacing, like refs.
 */
export function checkDrag(input: Pick<ActInput, 'ref' | 'to' | 'from' | 'dx' | 'dy'>): void {
  const point = (value: unknown, name: string) => {
    const p = value as Partial<ViewportPoint> | null;
    if (!p || typeof p !== 'object' || typeof p.x !== 'number' || typeof p.y !== 'number' || !Number.isFinite(p.x) || !Number.isFinite(p.y) || p.x < 0 || p.y < 0 || p.x > 100000 || p.y > 100000) {
      throw usage(`${name} must be a point {"x": ..., "y": ...} in the page's viewport: CSS pixels from its top left corner, as in a screenshot at scale 1.`, { kind: 'drag', from: { x: 120, y: 340 }, to: { x: 300, y: 340 } });
    }
  };
  if (input.ref !== undefined && input.from !== undefined) throw usage('drag starts at ref or at from, not both.', DRAG_EXAMPLE);
  if (input.ref === undefined && input.from === undefined) throw usage('drag needs where to press: ref (an element from the snapshot) or from {"x": ..., "y": ...}.', DRAG_EXAMPLE);
  if (input.from !== undefined) point(input.from, 'from');
  const offset = input.dx !== undefined || input.dy !== undefined;
  if (offset && input.to !== undefined) throw usage('drag ends at to, or dx/dy from where it pressed, not both.', DRAG_EXAMPLE);
  if (!offset && input.to === undefined) throw usage('drag needs where to let go: to (a ref, or {"x": ..., "y": ...}) or dx/dy (CSS pixels from where it pressed).', DRAG_EXAMPLE);
  for (const [name, value] of [['dx', input.dx], ['dy', input.dy]] as const) {
    if (value !== undefined && !(typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 10000)) throw usage(`${name} must be a number of CSS pixels between -10000 and 10000.`, { kind: 'drag', ref: 'e12', dx: 180 });
  }
  if (offset && !input.dx && !input.dy) throw usage('drag with dx/dy needs a distance: dx and dy are both 0.', { kind: 'drag', ref: 'e12', dx: 180 });
  if (input.to !== undefined && typeof input.to !== 'string') point(input.to, 'to');
}

/** Patterns as in browser.ambientMouse.protectedSites: a substring of the URL, or /regex/. */
export function matchesSite(url: string, patterns: string[] | undefined): boolean {
  return (patterns ?? []).some(pattern => {
    if (pattern.length > 2 && pattern.startsWith('/') && pattern.endsWith('/')) { try { return new RegExp(pattern.slice(1, -1), 'i').test(url); } catch { return false; } }
    return pattern !== '' && url.toLowerCase().includes(pattern.toLowerCase());
  });
}

/** read's grep: a case-insensitive substring, or /regex/flags. Throws on an invalid regex before the page is touched. */
export function grepMatcher(pattern: string): (line: string) => boolean {
  const literal = /^\/(.+)\/([a-z]*)$/.exec(pattern);
  if (literal) {
    let regex: RegExp;
    try { regex = new RegExp(literal[1], literal[2].replace(/[gy]/g, '')); } catch (error) { throw usage(`Invalid grep pattern ${pattern}: ${error instanceof Error ? error.message : error}`); }
    return line => regex.test(line);
  }
  const needle = pattern.toLowerCase();
  return line => line.toLowerCase().includes(needle);
}

function required(value: string | undefined, name: string): string { if (!value) throw usage(`${name} is required`); return value; }
function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
/** Hash of what the page showed, without the per-capture snapshot id, so identical page states compare equal. */
function contentHash(text: string): string { return createHash('sha256').update(text.replace(/^Snapshot: .*$/m, '')).digest('hex').slice(0, 16); }
