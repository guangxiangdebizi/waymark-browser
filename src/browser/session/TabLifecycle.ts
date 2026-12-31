import { layoutOf, prepareLayout } from '../input/phone.js';
import { netLogOf } from '../../audit/netlog/netlog.js';
import { adoptHabits } from './profileHabits.js';
import type { Page } from 'playwright-core';
import { LOCAL_UI_ACTOR, SYSTEM_ACTOR, type Actor } from '../../audit/Actor.js';
import { redactUrl } from '../../audit/AuditLog.js';
import { activeTask, type HumanHelpPort } from '../../core/taskPorts.js';
import { isVisitorName } from '../../core/collectOptions.js';
import { DEFAULT_PROFILE, isAnonymousProfile, profileNames } from '../../profiles.js';
import { isRestorableUrl } from '../WorkspaceStore.js';
import { recordVisit } from '../history.js';
import { tellOwner } from '../netlog/tabs.js';
import { watchSessions } from '../idle/liveConsole.js';
import { browserEnded } from '../engine/ownedProcess.js';
import { type CloseCause, type CloseReason, type Notice, type Tombstone } from '../PageRef.js';
import { hasShellTargets, shellIdForTarget, type ShellTabEvent } from '../TabEvents.js';
import type { ActionGuardBundle } from './ActionGuardBundle.js';
import { followAppLinks } from './appLinks.js';
import { awaitedDocument, followDocuments } from './nextDocument.js';
import type { ParkedTab, RuntimeState } from './RuntimeState.js';

const TOMBSTONE_MS = 24 * 3600 * 1000;
const TOMBSTONE_LIMIT = 200;
const NOTICE_LIMIT = 10;
const lifecycleByFitted = new WeakMap<object, TabLifecycle>();

/** Release any CDP viewport overrides held by a runtime's TabLifecycle when its desktop window is revealed (#93). */
export async function releaseRuntimeFittedViewports(runtime?: { fittedPages?: object }): Promise<void> {
  const lifecycle = runtime?.fittedPages ? lifecycleByFitted.get(runtime.fittedPages) : undefined;
  if (lifecycle) await lifecycle.releaseFittedViewports();
}

export class TabLifecycle {
  private readonly materializing = new Map<number, Promise<void>>();
  /** What else remembers a tab by its number. */
  guards?: Pick<ActionGuardBundle, 'forgetPage'>;
  /** Cleans up after a page that crashed. */
  afterCrash?: () => void;
  constructor(private readonly s: RuntimeState) {
    lifecycleByFitted.set(this.s.fittedPages, this);
  }

  noteClosing(pageId: number, reason: CloseReason, options: { override?: boolean } = {}): void {
    if (options.override === false && this.s.pendingClose.has(pageId)) return;
    this.s.pendingClose.set(pageId, reason);
  }

  closeReasonOf(actor: Actor | undefined, cause?: CloseCause): CloseReason {
    const key = this.s.keyOf(actor) ?? 'internal';
    if (actor?.agent === 'human') return { kind: 'user', key, ...(cause ? { cause } : {}) };
    return { kind: 'agent', agent: actor?.agent ?? 'waymark', session: actor?.session, window: actor?.window, key, ...(cause ? { cause } : {}) };
  }

  rememberOpened(id: number, actor: Actor | undefined): void {
    const key = this.s.keyOf(actor);
    if (key) this.s.lastOpened.set(key, id);
  }

  shellTabEnded(event: ShellTabEvent): void {
    const live = [...this.s.shellIds].find(([, shellId]) => shellId === event.shellId)?.[0];
    if (live !== undefined && this.s.pages.has(live)) {
      if (event.kind === 'crash') { this.pageCrashed(live); return; }
      this.noteClosing(live, { kind: event.kind }, { override: false });
      return;
    }
    const tomb = [...this.s.tombstones.values()].find(item => item.shellId === event.shellId);
    if (!tomb || tomb.closedBy.kind !== 'unknown' || event.kind === 'crash') return;
    tomb.closedBy = { kind: event.kind };
    for (const queue of this.s.notices.values()) for (const notice of queue) if (notice.page === tomb.page && notice.type === 'tab_closed') notice.by = event.kind;
  }

  pageCrashed(id: number): void {
    if (this.s.crashed.has(id)) return;
    this.s.crashed.add(id);
    this.noteClosing(id, { kind: 'crash' }, { override: false });
    this.notify(id, { type: 'tab_crashed', page: id, at: new Date().toISOString(), lastUrl: this.lastUrlOf(id), title: this.s.titles.get(id) });
    this.afterCrash?.();
  }

  lastUrlOf(id: number): string | undefined {
    try { return redactUrl(this.s.pages.get(id)?.url() ?? '') || undefined; } catch { return undefined; }
  }

  notify(id: number, notice: Notice, except?: string, opener = this.s.openers.get(id)): void {
    const keys = new Set<string>();
    const openerKey = this.s.keyOf(opener);
    const openerTask = opener?.taskId ? this.s.tasks?.get(opener.taskId) : undefined;
    // A task that went quiet goes on when its session comes back, and that is when it has to hear of it.
    if (openerKey && (!openerTask || activeTask(openerTask) || openerTask.status === 'idle')) keys.add(openerKey);
    for (const [key, focused] of this.s.focus) if (focused === id) keys.add(key);
    if (except) keys.delete(except);
    for (const key of keys) {
      const queue = this.s.notices.get(key) ?? [];
      queue.push({ ...notice });
      this.s.notices.set(key, queue.slice(-NOTICE_LIMIT));
    }
    if (this.s.notices.size > 500) for (const key of [...this.s.notices.keys()].slice(0, this.s.notices.size - 500)) this.s.notices.delete(key);
  }

  takeNotices(actor: Actor | undefined): Notice[] {
    const key = this.s.keyOf(actor);
    const queue = key ? this.s.notices.get(key) : undefined;
    if (!key || !queue?.length) return [];
    this.s.notices.delete(key);
    return queue;
  }

  private bury(id: number, reason: CloseReason, last: { url?: string; title?: string; opener?: Actor; profile?: string }): void {
    const now = Date.now(), { opener } = last;
    const tomb: Tombstone = {
      page: id, closedAt: new Date(now).toISOString(), closedBy: reason, lastUrl: last.url, lastTitle: last.title,
      openedBy: opener ? { agent: opener.agent, session: opener.session, window: opener.window } : undefined,
      profile: last.profile, shellId: this.s.shellIds.get(id)
    };
    this.s.tombstones.set(id, tomb);
    for (const [other, old] of this.s.tombstones) if (now - Date.parse(old.closedAt) > TOMBSTONE_MS) this.s.tombstones.delete(other);
    while (this.s.tombstones.size > TOMBSTONE_LIMIT) this.s.tombstones.delete(this.s.tombstones.keys().next().value!);
    if (reason.key === undefined) {
      try { this.s.audit.record({ actor: reason.kind === 'user' ? LOCAL_UI_ACTOR : SYSTEM_ACTOR, pageId: id, action: 'tabs.closed', status: 'info', before: { url: last.url ?? '', title: last.title ?? '' }, detail: { by: reason.kind, ...(reason.cause ? { cause: reason.cause } : {}) } }); } catch { /* bookkeeping */ }
    }
    this.notify(id, { type: 'tab_closed', page: id, at: tomb.closedAt, by: reason.kind, ...(reason.agent ? { agent: reason.agent } : {}), lastUrl: tomb.lastUrl, title: tomb.lastTitle }, reason.key, opener);
  }

  /** A parked tab is closed without coming back first. Whoever used it hears of that as of any other tab. */
  endParked(tab: ParkedTab, reason: CloseReason): void {
    this.s.parked.delete(tab.id);
    this.s.tabOwnership.delete(tab.id);
    this.bury(tab.id, reason, { ...tab, url: redactUrl(tab.url) || undefined });
    this.forget(tab.id);
    this.persistWorkspace();
  }

  /** All that is kept under the number of a tab whose page is gone. The number itself goes on only for a parked tab. */
  forget(id: number): void {
    const { s } = this;
    if (!s.parked.has(id)) { this.guards?.forgetPage(id); s.refNumbers.forget(id); }
    this.dropRefs(id);
    s.perceptionCache.forgetPage(id);
    s.pointerOverlay.forgetPage(id);
    s.dialogs.forget(id);
    s.pageDownloads.forget(id);
    s.opened.forget(id);
    s.visits.forget(id);
    s.painting.release(id);
    for (const kept of [s.lastCapture, s.lazyTabs, s.idleNotices, s.lastShotUrl, s.acted, s.tabTakeovers, s.reportedTabs, s.crashed, s.observedAt, s.shown, s.fresh, s.pinnedPages, s.openers, s.pageTargets, s.pendingClose, s.titles, s.shellIds, s.seenRefs, s.navigations, s.captureUrls, s.pageProfiles, s.lastRequestedUrl, s.lastNavStatus, s.lastNavFailure]) kept.delete(id);
  }

  register(page: Page, keep?: number): number {
    this.s.dialogs.attach(page);
    if (!this.s.pageFilter(page)) return 0;
    // A profile's startup blank is quarantined until a newPage claims it, so a late 'page' event never makes it a tab.
    if (keep === undefined && this.s.helperPages.has(page)) return 0;
    const existing = this.s.ids.get(page);
    if (existing) return existing;
    const id = keep ?? this.s.nextPageId++;
    watchSessions(page, this.s.pages.get(id));
    this.s.ids.set(page, id);
    this.s.pages.set(id, page);
    if (!this.s.tabOwnership.has(id)) this.s.tabOwnership.set(id, { lastUsed: Date.now() });
    this.s.onTaskTabChange?.(id, 'updated');
    if (!this.s.activePage) this.s.activePage = id;
    const contextProfile = typeof page.context === 'function'
      ? ((this.s.profileContexts.size ? this.s.contextProfiles.get(page.context()) : undefined) ?? this.s.externalEngines.profileOfContext(page.context()))
      : undefined;
    if (contextProfile) this.s.pageProfiles.set(id, contextProfile);
    else if (this.s.driver?.profiles && profileNames(this.s.config).length > 1) void this.s.profileOf(id).catch(() => undefined);
    if (contextProfile) void prepareLayout(this.s, page, contextProfile).catch(() => this.s.audit.record({
      action:'layout.failed', pageId:id, status:'warning', detail:{profile:contextProfile}
    }));
    adoptHabits(this.s, page, id, contextProfile);
    this.s.signIns.attach(page);
    this.s.visits.attach(id, page);
    this.s.pageDownloads.attach(page);
    followDocuments(page);
    followAppLinks(page);
    // A form can submit back to the same address, including outside an agent action.
    page.on('response', response => {
      const request = response.request();
      if (!request.isNavigationRequest() || this.s.pages.get(id) !== page) return;
      try { if (request.frame() !== page.mainFrame()) return; } catch { return; }
      if (request.method() === 'POST') this.s.pinnedPages.set(id, 'shows the result of a submission');
      else if (!request.redirectedFrom() && response.ok()) this.s.pinnedPages.delete(id);
    });
    this.s.loadedAt.set(page, Date.now());
    // One that was there before a restart may be in front of somebody since then.
    if (keep === undefined) this.s.person?.shown(page);
    page.on('close', () => {
      const gone = () => { if (this.s.pages.get(id) === page && !this.s.lostAt && !this.s.reconnecting) this.unregister(id, browserEnded(page.context?.() ?? {}) ? { kind: 'crash', cause: 'browser_ended' } : undefined); };
      if (this.s.driver?.reconnect) setImmediate(gone); else gone();
    });
    page.on('domcontentloaded', () => { if (this.s.pages.get(id) === page) { this.s.acted.delete(id); this.s.opened.forget(id); } });
    page.on('crash', () => { if (this.s.pages.get(id) === page) this.pageCrashed(id); });
    page.on('framenavigated', frame => {
      if (frame !== page.mainFrame() || this.s.pages.get(id) !== page) return;
      this.s.loadedAt.set(page, Date.now());
      this.s.uploads.forget(page);
      const url = frame.url();
      if (this.s.pageFilter(page) && url !== `http://${this.s.config.server.host}:${this.s.config.server.port}/home`) {
        void recordVisit(this.s.audit, page, id, this.s.pageProfiles.get(id), url, this.s.tabOwnership.get(id)?.taskId).catch(() => undefined);
      }
    });
    if (this.s.driver || hasShellTargets() || netLogOf(this.s.config)?.enabled) void this.s.targetIdOf(page).then(target => {
      if (!target || this.s.pages.get(id) !== page) return;
      this.s.pageTargets.set(id, target);
      tellOwner(netLogOf(this.s.config), this.s, id);
      const shellId = shellIdForTarget(target);
      if (shellId !== undefined) this.s.shellIds.set(id, shellId);
    });
    if (!page.url() || page.url() === 'about:blank') page.once('framenavigated', () => { if (!this.s.pageFilter(page)) this.unregister(id, null); });
    return id;
  }

  private parkLostTab(id: number, page: Page): void {
    const s = this.s, lazy = s.lazyTabs.get(id), url = lazy?.url ?? page.url();
    const opener = s.openers.get(id), ownership = s.tabOwnership.get(id);
    const openedBy = opener ? { agent: opener.agent, session: opener.session, window: opener.window } : lazy?.openedBy;
    const { host, port } = s.config.server, pinned = s.pinnedPages.get(id);
    const notRestored = isRestorableUrl(url, pinned, host, port) ? undefined : pinned ?? 'address cannot be reloaded automatically';
    s.parked.set(id, {
      id, url, title: lazy?.title ?? s.titles.get(id) ?? '', profile: s.pageProfiles.get(id) ?? lazy?.profile ?? DEFAULT_PROFILE,
      opener, openedBy, ownership, wholeContext: false, restored: true, browserEnded: true, notRestored
    });
  }

  unregister(id: number, reason?: CloseReason | null): void {
    const page = this.s.pages.get(id);
    if (!page) return;
    if (!this.s.closing && !this.s.pendingClose.has(id) && reason?.cause === 'browser_ended') {
      this.parkLostTab(id, page);
      reason = null;
    }
    this.s.cancelChallengeOnClose(id);
    this.s.onTaskTabChange?.(id, 'closed', this.s.pageTargets.get(id));
    let help = this.s.humanHelp?.pending(id);
    while (help) {
      const finished = this.s.humanHelp?.finish(help.id, 'cancelled', 'Tab closed');
      const next = this.s.humanHelp?.pending(id);
      if (!next || next === help || finished === undefined) break;
      help = next;
    }
    (this.s.humanHelp as (HumanHelpPort & { clearAccountCheck?: (page: number) => void }) | undefined)?.clearAccountCheck?.(id);
    this.s.tabOwnership.delete(id);
    if (reason !== null) this.bury(id, this.s.pendingClose.get(id) ?? reason ?? { kind: 'unknown' }, { url: this.lastUrlOf(id), title: this.s.titles.get(id), opener: this.s.openers.get(id), profile: this.s.pageProfiles.get(id) });
    const order = [...this.s.pages.keys()];
    const index = order.indexOf(id);
    this.s.pages.delete(id);
    this.s.uploads.forget(page);
    const fit = this.s.fittedPages.get(page);
    this.s.fittedPages.delete(page);
    if (fit) void fit.session.detach().catch(() => undefined);
    this.s.capturing.delete(page);
    for (const [key, event] of this.s.work) if (event.tabId === id) this.s.endWork(key);
    if (this.s.busyPages.delete(id)) this.s.onStatus?.();
    this.forget(id);
    if (this.s.activePage === id) this.s.activePage = order[index + 1] ?? order[index - 1] ?? 0;
    if (!this.s.closing) this.persistWorkspace();
  }

  /** The document the refs of a tab were given in is gone. */
  dropRefs(id: number): void {
    for (const ref of this.s.refs.get(id)?.values() ?? []) this.s.snapshotHashes.delete(ref.snapshotId);
    this.s.refs.delete(id);
    this.s.refFrames.delete(id);
  }

  /** Debounced: called on every navigate/act/close, so the write leaves the hot path (#21). */
  persistWorkspace(): void {
    if (this.s.closing || !this.workspaceEnabled()) return;
    this.s.workspace.saveSoon(() => this.workspaceState());
  }

  /** Synchronous final write for shutdown. */
  persistWorkspaceNow(): void {
    if (this.workspaceEnabled()) this.s.workspace.save(this.workspaceState());
  }

  /** Server mode restores before any browser runs (#61); until it has, a save would overwrite the file with nothing. */
  private workspaceRestored = false;

  private workspaceEnabled(): boolean {
    return (Boolean(this.s.context) || this.workspaceRestored) && this.s.workspace.isEnabled(this.s.config, Boolean(this.s.driver && !this.s.driver.windowState));
  }

  private workspaceState() {
    return { nextPageId: this.s.nextPageId, activePage: this.s.activePage, pages: this.s.pages, lazyTabs: this.s.lazyTabs, parked: this.s.parked, ownership: this.s.tabOwnership, titles: this.s.titles, profiles: this.s.pageProfiles, openers: this.s.openers, pinnedPages: this.s.pinnedPages,
      passing: (profile: string) => isVisitorName(profile) && isAnonymousProfile(this.s.config, profile) };
  }

  async restoreWorkspaceOnLaunch(): Promise<void> {
    // Server mode parks every restored tab: it comes back, and its profile's browser starts, when a call names it (#61).
    const server = !this.s.driver;
    if ((!server && !this.s.context) || !this.s.workspace.isEnabled(this.s.config, Boolean(this.s.driver && !this.s.driver.windowState))) return;
    await this.s.workspace.restore({
      context: this.s.context ?? { pages: () => [] }, hasPage: p => this.s.ids.has(p), nextId: () => this.s.nextPageId, setNextId: n => { this.s.nextPageId = n; },
      markTouched: id => { this.s.tabOwnership.set(id, { touched: true, lastUsed: Date.now() }); },
      park: (tab, profile) => {
        // The Waymark before this one said more about it a moment ago: its owner and its task (#142).
        if (this.s.parked.has(tab.id)) return true;
        const agent = tab.openedBy?.agent;
        if (!server && (!agent || agent === 'human') && !this.s.externalEngines.chooseExternal(profile, tab.url, true)) return false;
        const opener = tab.openedBy ? { ...tab.openedBy, source: 'declared', transport: 'internal', isolation: 'shared-stateless' } as Actor : undefined;
        const { touched, temporary } = tab, ownership = touched || temporary !== undefined ? { ...(touched ? { touched } : { temporary }), lastUsed: Date.now() } : undefined;
        this.s.parked.set(tab.id, { ...tab, profile, opener, ownership, wholeContext: false, restored: true });
        return true;
      },
      createPage: async profile => this.s.pageFactory ? await this.s.pageFactory('about:blank', profile) : await (await this.s.ops.contextFor(profile)).newPage(),
      register: (page, id) => this.register(page, id), hasRegistered: id => this.s.pages.has(id),
      setTitle: (id, title) => { this.s.titles.set(id, title); }, setProfile: (id, profile) => { this.s.pageProfiles.set(id, profile); },
      setOpener: (id, actor) => { this.s.openers.set(id, actor); }, setActive: id => { this.s.activePage = id; },
      markReported: id => { this.s.reportedTabs.add(id); },
      addTombstone: (id, tab, savedAt) => { this.s.tombstones.set(id, { page: id, closedAt: savedAt, closedBy: { kind: 'restart' }, lastUrl: tab.url, lastTitle: tab.title, openedBy: tab.openedBy, profile: tab.profile }); },
      lazyTabs: this.s.lazyTabs, serverHost: this.s.config.server.host, serverPort: this.s.config.server.port
    });
    this.workspaceRestored = server;
    for (const { id, ...detail } of this.s.workspace.deferredTabs()) {
      // An update can also have passed a parked copy of the same tab.
      if (detail.reason === 'missing_profile') this.s.parked.delete(id);
      this.s.audit.record({ actor: SYSTEM_ACTOR, action: 'tabs.restore_deferred', status: 'warning', pageId: id, detail });
    }
    // The shell has to know a restored tab's id too, or its task group and the user's Takeover button point at nothing.
    for (const id of this.s.lazyTabs.keys()) {
      const page = this.s.pages.get(id);
      if (page) try { await this.s.tabOpenedHook?.(id, this.s.openers.get(id), page); } catch { /* badge only */ }
    }
  }

  async materializeLazyTab(id: number, intent: 'read' | 'write' | 'navigate'): Promise<void> {
    const existing = this.materializing.get(id);
    if (existing) { await existing; return; }
    const lazy = this.s.lazyTabs.get(id);
    if (!lazy) return;
    if (intent === 'navigate') {
      this.s.lazyTabs.delete(id);
      this.notify(id, { type: 'tab_restored', page: id, at: new Date().toISOString(), lastUrl: lazy.url, title: lazy.title });
      return;
    }
    const work = (async () => {
      await this.s.ops.goto(this.s.page(id), lazy.url);
      this.s.lazyTabs.delete(id);
      this.s.ops.markNavigated(id, this.s.page(id).url());
      this.notify(id, { type: 'tab_restored', page: id, at: new Date().toISOString(), lastUrl: lazy.url, title: lazy.title });
    })().finally(() => { this.materializing.delete(id); });
    this.materializing.set(id, work);
    await work;
  }

  async releaseFittedViewports(): Promise<void> {
    if (!this.s.fittedPages.size) return;
    const fitted = [...this.s.fittedPages];
    this.s.fittedPages.clear();
    await Promise.all(fitted.map(async ([, fit]) => {
      await fit.session.send?.('Emulation.clearDeviceMetricsOverride').catch(() => undefined);
      await fit.session.detach().catch(() => undefined);
    }));
    // Detaching cleared every device emulation of those tabs, the persona's DPR and screen included (issue #15).
    await Promise.all(fitted.map(async ([fittedPage]) => {
      const target = await this.s.targetIdOf(fittedPage).catch(() => undefined);
      if (target) await this.s.driver?.reapplyIdentity?.(target).catch(() => undefined);
    }));
  }

  async fitViewport(page: Page): Promise<void> {
    if (layoutOf(page) || this.s.externalEngines.has(page)) return;
    const state = await this.s.driver?.windowState?.().catch(() => undefined);
    if (!state) return;
    if (state.laidOut ?? state.shown) {
      await this.releaseFittedViewports();
      return;
    }
    if (this.s.fittedPages.has(page) || page.isClosed() || awaitedDocument(page)) return;
    const session = await this.s.context!.newCDPSession(page).catch(() => undefined);
    if (!session) return;
    const metrics = await session.send('Page.getLayoutMetrics').catch(() => undefined);
    if (!metrics || metrics.cssLayoutViewport.clientWidth > 0) { await session.detach().catch(() => undefined); return; }
    const target = await this.s.targetIdOf(page).catch(() => undefined);
    const identity = target ? await this.s.driver?.deviceIdentity?.(target).catch(() => undefined) : undefined;
    await session.send('Emulation.setDeviceMetricsOverride', { width: state.width, height: state.height, deviceScaleFactor: identity?.deviceScaleFactor ?? 0, mobile: false, ...(identity ? { screenWidth: identity.screenWidth, screenHeight: identity.screenHeight } : {}) });
    this.s.fittedPages.set(page, { session, width: state.width, height: state.height });
    page.once('close', () => this.s.fittedPages.delete(page));
  }

  async findPageByUrl(fragment: string, shellId?: number): Promise<Page> {
    if (!this.s.context) await this.s.ops.launch();
    const known = new Set(this.s.pages.values());
    const checked = new Set<Page>();
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const pages = this.s.context!.pages();
      const page = pages.find(item => item.url().includes(fragment));
      if (page) return page;
      if (shellId !== undefined && hasShellTargets()) {
        for (const candidate of pages) {
          if (known.has(candidate) || checked.has(candidate) || candidate.isClosed()) continue;
          const target = await this.s.targetIdOf(candidate);
          if (!target) continue;
          checked.add(candidate);
          if (shellIdForTarget(target) === shellId) return candidate;
        }
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(`Electron page target not found: ${fragment}`);
  }
}
