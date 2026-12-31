import { existsSync, readFileSync } from 'node:fs';
import { atomicWriteFile, atomicWriteFileSync } from '../core/atomicWrite.js';
import { join } from 'node:path';
import type { Page } from 'playwright-core';
import type { Actor } from '../audit/Actor.js';
import { fromRoot } from '../config.js';
import { DEFAULT_PROFILE, isProfileName, profileSettings } from '../profiles.js';
import type { AppConfig } from '../types.js';

export interface WorkspaceTabEntry {
  id: number;
  url: string;
  title: string;
  profile?: string;
  openedBy?: { agent: string; session?: string; window?: string };
  pinnedReason?: string;
  touched?: boolean;
  /** The task that had it, so that what is left of finished tasks can still be told apart after a restart (#209). */
  task?: string;
  /** Its caller had called it temporary: it goes as it would have without the restart (#414). */
  temporary?: number;
}

export interface WorkspaceFile {
  savedAt: string;
  nextPageId: number;
  activePage: number;
  tabs: WorkspaceTabEntry[];
}

export interface LazyTabState {
  notRestored?: string;
  browserEnded?: boolean;
  id: number;
  url: string;
  title: string;
  profile?: string;
  openedBy?: { agent: string; session?: string; window?: string };
}

export interface WorkspaceSaveInput {
  nextPageId: number;
  activePage: number;
  pages: Map<number, Page>;
  lazyTabs: Map<number, LazyTabState>;
  titles: Map<number, string>;
  profiles: Map<number, string>;
  openers: Map<number, Actor>;
  pinnedPages: Map<number, string>;
  /** Tabs hygiene parked without a page (#20): kept on disk so a restart still knows them. */
  parked?: Map<number, LazyTabState & { ownership?: { touched?: boolean; taskId?: string; temporary?: number }; task?: string }>;
  ownership?: Map<number, { touched?: boolean; taskId?: string; temporary?: number }>;
  /** Profiles whose tabs belong to a run and end with it: a restart must not bring them back to nobody. */
  passing?: (profile: string) => boolean;
}

/** Navigations and acts persist often; one write per burst keeps fsync off the hot path (#21). */
const SAVE_DEBOUNCE_MS = 500;
const WORKSPACE_FILE = 'waymark-workspace.json';

/** Submission result pages, internal cockpit URLs, non-HTTP documents, and download links never auto-reload on restart. */
export function isRestorableUrl(url: string, pinnedReason: string | undefined, serverHost: string, serverPort: number): boolean {
  if (pinnedReason || !/^https?:\/\//i.test(url)) return false;
  if (url.startsWith(`http://${serverHost}:${serverPort}/`)) return false;
  if (/\/download(\/|$|\?)/i.test(url)) return false;
  return true;
}

export class WorkspaceStore {
  private path: string;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private latest: (() => WorkspaceSaveInput) | undefined;
  /** Kept on disk, never exposed as a usable tab of a different account (#517). */
  private readonly deferred = new Map<number, { tab: WorkspaceTabEntry; reason: 'missing_profile' | 'open_failed' }>();

  /** No title, address, or exception text on a lock screen or in the ledger. */
  deferredTabs() {
    return Array.from(this.deferred, ([id, { tab, reason }]) => ({
      id, profile: tab.profile === undefined ? DEFAULT_PROFILE : isProfileName(tab.profile) ? tab.profile : '?', reason, file: WORKSPACE_FILE
    }));
  }

  constructor(private config: AppConfig) {
    this.path = join(fromRoot(config.browser.userDataDir), WORKSPACE_FILE);
  }

  isEnabled(config: AppConfig, isMockDriver: boolean): boolean {
    if (config.browser.restoreWorkspace !== undefined) return config.browser.restoreWorkspace && !isMockDriver;
    return config.mode === 'desktop' && !isMockDriver;
  }

  load(): WorkspaceFile | undefined {
    if (!existsSync(this.path)) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as WorkspaceFile;
      return parsed && Array.isArray(parsed.tabs) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  /** Writes now, synchronously: only for shutdown, when no later tick is coming. */
  save(state: WorkspaceSaveInput): void {
    this.cancelPending();
    try {
      atomicWriteFileSync(this.path, JSON.stringify(this.payload(state), null, 2));
    } catch { /* persistence must never crash browser operations */ }
  }

  /** Coalesces a burst of changes into one async write of the latest state. */
  saveSoon(state: () => WorkspaceSaveInput): void {
    this.latest = state;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const build = this.latest;
      this.latest = undefined;
      if (!build) return;
      let body: string;
      try { body = JSON.stringify(this.payload(build()), null, 2); } catch { return; }
      void atomicWriteFile(this.path, body).catch(() => undefined);
    }, SAVE_DEBOUNCE_MS);
    this.timer.unref?.();
  }

  private cancelPending(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.latest = undefined;
  }

  private payload(state: WorkspaceSaveInput): WorkspaceFile {
    const tabs: WorkspaceTabEntry[] = [];
    const entry = (id: number, url: string, title: string, profile: string | undefined, openedBy: WorkspaceTabEntry['openedBy']) => {
      const pinnedReason = state.pinnedPages.get(id) ?? state.parked?.get(id)?.notRestored;
      const touched = state.ownership?.get(id)?.touched || state.parked?.get(id)?.ownership?.touched;
      const kept = state.parked?.get(id), task = state.ownership?.get(id)?.taskId ?? kept?.ownership?.taskId ?? kept?.task, temporary = (state.ownership?.get(id) ?? kept?.ownership)?.temporary;
      if (url === 'about:blank' && !openedBy || profile && state.passing?.(profile)) return;
      tabs.push({
        id,
        url,
        title,
        ...(profile && profile !== DEFAULT_PROFILE ? { profile } : {}),
        ...(openedBy ? { openedBy } : {}),
        ...(touched ? { touched: true } : {}),
        ...(task ? { task } : {}),
        ...(temporary !== undefined && !touched ? { temporary } : {}),
        ...(pinnedReason ? { pinnedReason } : {})
      });
    };
    for (const [id, page] of state.pages) {
      if (page.isClosed()) continue;
      const lazy = state.lazyTabs.get(id);
      const opener = state.openers.get(id);
      const openedBy = lazy?.openedBy ?? (opener ? { agent: opener.agent, ...(opener.session ? { session: opener.session } : {}), ...(opener.window ? { window: opener.window } : {}) } : undefined);
      entry(id, lazy?.url ?? page.url(), lazy?.title ?? state.titles.get(id) ?? '', lazy?.profile ?? state.profiles.get(id), openedBy);
    }
    for (const [id, tab] of state.parked ?? []) if (!state.pages.has(id)) entry(id, tab.url, tab.title, tab.profile, tab.openedBy);
    for (const [id, { tab }] of this.deferred) {
      if (!state.pages.has(id) && !state.parked?.has(id) && !(tab.profile && state.passing?.(tab.profile))) tabs.push(tab);
    }
    return {
      savedAt: new Date().toISOString(),
      nextPageId: state.nextPageId,
      activePage: state.activePage,
      tabs
    };
  }

  async restore(deps: {
    context: { pages(): Page[] };
    hasPage(p: Page): boolean;
    nextId(): number;
    setNextId(n: number): void;
    park?(tab: WorkspaceTabEntry, profile: string): boolean;
    createPage(profile: string): Promise<Page>;
    register(page: Page, id: number): number;
    hasRegistered(id: number): boolean;
    markTouched?(id: number): void;
    setTitle(id: number, title: string): void;
    setProfile(id: number, profile: string): void;
    setOpener(id: number, actor: Actor): void;
    setActive(id: number): void;
    markReported(id: number): void;
    addTombstone(id: number, tab: WorkspaceTabEntry, savedAt: string): void;
    lazyTabs: Map<number, LazyTabState>;
    serverHost: string;
    serverPort: number;
  }): Promise<void> {
    const saved = this.load();
    if (!saved?.tabs.length) return;
    this.deferred.clear();
    const profiles = profileSettings(this.config).profiles;
    deps.setNextId(Math.max(deps.nextId(), saved.nextPageId, ...saved.tabs.map(t => t.id + 1)));
    const blanks = deps.context.pages().filter(p => !deps.hasPage(p) && !p.isClosed() && (!p.url() || p.url() === 'about:blank'));
    for (const tab of saved.tabs) {
      if (!isRestorableUrl(tab.url, tab.pinnedReason, deps.serverHost, deps.serverPort)) {
        deps.addTombstone(tab.id, tab, saved.savedAt);
        continue;
      }
      const profile = tab.profile ?? DEFAULT_PROFILE;
      if (!profiles.has(profile)) {
        this.deferred.set(tab.id, { tab, reason: 'missing_profile' });
        continue;
      }
      let page: Page;
      try {
        if (deps.park?.(tab, profile)) continue;
        page = (profile === DEFAULT_PROFILE ? blanks.shift() : undefined) ?? await deps.createPage(profile);
      } catch {
        this.deferred.set(tab.id, { tab, reason: 'open_failed' });
        continue;
      }
      deps.register(page, tab.id);
      deps.markReported(tab.id);
      if (tab.touched) deps.markTouched?.(tab.id);
      deps.setTitle(tab.id, tab.title);
      if (profile !== DEFAULT_PROFILE) deps.setProfile(tab.id, profile);
      if (tab.openedBy) deps.setOpener(tab.id, { ...tab.openedBy, source: 'declared', transport: 'internal', isolation: 'shared-stateless' });
      deps.lazyTabs.set(tab.id, { id: tab.id, url: tab.url, title: tab.title, profile: tab.profile, openedBy: tab.openedBy });
    }
    if (deps.hasRegistered(saved.activePage)) deps.setActive(saved.activePage);
  }
}
