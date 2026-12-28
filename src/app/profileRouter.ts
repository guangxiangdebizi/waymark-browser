import type { WebContentsView } from 'electron';
import { randomUUID } from 'node:crypto';
import type { Page } from 'playwright-core';
import { LOCAL_UI_ACTOR, runAs } from '../audit/Actor.js';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { autoExternalEngine, findEngineExecutable } from '../browser/engine/ExternalEngines.js';
import { runtimeStateOf } from '../browser/session/profileCookieJar.js';
import type { RuntimeState } from '../browser/session/RuntimeState.js';
import { hasLegacyElectronBrowsingData, isWaymarkLocalUiUrl, readEngineMode } from '../core/engineState.js';
import {
  checkProfile,
  DEFAULT_PROFILE,
  describeServer,
  profileDataDir,
  profileSettings,
  resolveEnginePolicy,
  type ConcreteEngine,
  type EngineKind,
} from '../profiles.js';
import type { AppConfig } from '../types.js';
import type { HistoryStep } from './menus.js';
import { isCoPilotTitle } from './windowText.js';

export interface ProfileSessionPort {
  effectiveEngine(profile: string): ConcreteEngine;
  profileSession(profile: string): { ready: Promise<void> };
}

function normalizeUrlInput(input: string): string {
  const value = input.trim();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) return value;
  if (/^(localhost|\d{1,3}(\.\d{1,3}){3})(:\d+)?(\/|$)/.test(value)) return `http://${value}`;
  if (!/\s/.test(value) && /^[^\s/]+\.[a-z]{2,}(:\d+)?(\/.*)?$/i.test(value)) return `https://${value}`;
  return `https://www.bing.com/search?q=${encodeURIComponent(value)}`;
}

/**
 * Pure desktop effective-engine resolver aligned with ExternalEnginePool.chooseExternal (#90 dark pit 1):
 * chrome -> edge -> chromium -> electron.
 */
export function resolveDesktopEffectiveEngine(
  config: AppConfig,
  profile: string,
  findExecutable: typeof findEngineExecutable = findEngineExecutable
): ConcreteEngine {
  const policy = resolveEnginePolicy(config, profile);
  if (policy !== 'auto') return policy;
  return autoExternalEngine(findExecutable, config.browser.executablePath) ?? 'electron';
}

/** Whether a desktop profile actually renders business pages in Electron (false when auto resolves to Chrome/Edge/Chromium). */
export function resolveDesktopUsesElectron(
  config: AppConfig,
  profile: string,
  findExecutable: typeof findEngineExecutable = findEngineExecutable
): boolean {
  const own = profileSettings(config).profiles.get(profile)?.engine;
  if (own && own !== 'auto') return own === 'electron';
  if (config.browser.engineRules?.some(r => r.engine === 'electron')) return true;
  return resolveDesktopEffectiveEngine(config, profile, findExecutable) === 'electron';
}

/**
 * Pure persona adoption gate (#90 dark pit 1):
 * Only adopt a WebContents when it is a real business tab belonging to a profile that actually runs in Electron.
 * Remote DevTools, Waymark uiSession() views (/home, /copilot mirrors), and Chrome/Edge-routed profiles skip immediately
 * so they can never deadlock waiting on an unsettled persona promise.
 */
export function shouldAdoptElectronPersona(input: {
  contentsType: string;
  isUiSession: boolean;
  profile?: string;
  usesElectron?: (profile: string) => boolean;
}): boolean {
  if (input.contentsType === 'remote' || input.isUiSession || input.profile === undefined) return false;
  if (input.usesElectron && !input.usesElectron(input.profile)) return false;
  return true;
}

export interface RoutedTabState {
  view: WebContentsView;
  profile: string;
  mirrorPageId?: number;
  isUiSession?: boolean;
  cachedUrl: string;
  cachedTitle: string;
  canGoBack: boolean;
  canGoForward: boolean;
  loading: boolean;
  zoom: number;
}

export interface ShellProfileSummary {
  name: string;
  label: string;
  color: string;
  proxy: string;
  engine: EngineKind;
  effectiveEngine: ConcreteEngine;
  legacyElectron: boolean;
  isDefault: boolean;
}

export interface ProfileRouterDeps<T extends RoutedTabState> {
  config: AppConfig;
  apiBase: string;
  homeUrl: string;
  tabs: Map<number, T>;
  runtime: () => BrowserRuntime | undefined;
  sessionMgr: ProfileSessionPort;
  focusFollowsAgent: () => boolean;
  hasActiveTab: () => boolean;
  createNativeTab: (token: string, url: string, owner: 'agent' | 'user', background: boolean, profile: string, forceUi?: boolean) => number;
  loadDirect: (state: T, url: string) => Promise<void>;
  activate: (id: number) => void;
  closeTab: (id: number) => void;
  setOwner: (id: number, owner: 'agent' | 'user') => void;
  publish: () => void;
}

/**
 * L6 desktop per-profile engine router and /copilot mirror proxy (#90 dark pits 1–3, #92):
 * - Ensures human-opened tabs and AI-opened tabs for a profile always share the same engine & cookie jar.
 * - Routes omnibox navigation and back/forward/reload on /copilot/:pageId mirror tabs to the backing external Chrome page
 *   rather than overwriting the mirror WebContentsView.
 */
export class ProfileTabRouter<T extends RoutedTabState> {
  private readonly boundMirrors = new WeakSet<Page>();

  constructor(private readonly d: ProfileRouterDeps<T>) {}

  private safeProfile(raw?: string): string {
    if (!raw) return DEFAULT_PROFILE;
    return checkProfile(this.d.config, raw);
  }

  private externalPool() {
    return runtimeStateOf<RuntimeState>(this.d.runtime())?.externalEngines;
  }

  chooseExternal(profile: string, url?: string): Exclude<ConcreteEngine, 'electron'> | undefined {
    const clean = this.safeProfile(profile);
    if (url && isWaymarkLocalUiUrl(url, this.d.config.server)) return undefined;
    const pool = this.externalPool();
    if (pool) return pool.chooseExternal(clean, url, true);
    const policy = resolveEnginePolicy(this.d.config, clean, url);
    if (policy === 'electron') return undefined;
    if (policy !== 'auto') return policy;
    return autoExternalEngine(findEngineExecutable, this.d.config.browser.executablePath);
  }

  listProfiles(): ShellProfileSummary[] {
    const settings = profileSettings(this.d.config);
    return [...settings.profiles.values()].map(entry => {
      const route = entry.proxy ?? settings.fallback;
      const engine = resolveEnginePolicy(this.d.config, entry.name);
      const effectiveEngine = this.d.sessionMgr.effectiveEngine(entry.name);
      const dir = profileDataDir(this.d.config, entry.name);
      const legacyElectron = effectiveEngine === 'electron'
        && (hasLegacyElectronBrowsingData(dir) || readEngineMode(dir)?.reason === 'legacy-electron-data' || entry.engine === 'electron');
      return {
        name: entry.name,
        label: entry.label,
        color: entry.color || '#5b5bd6',
        proxy: describeServer(route),
        engine,
        effectiveEngine,
        legacyElectron,
        isDefault: entry.name === DEFAULT_PROFILE,
      };
    });
  }

  async openUserTab(rawUrl?: string, rawProfile?: string, background = false): Promise<number> {
    const profile = this.safeProfile(rawProfile);
    const url = rawUrl && rawUrl.trim() ? normalizeUrlInput(rawUrl) : undefined;
    const runtime = this.d.runtime();
    if (url && isWaymarkLocalUiUrl(url, this.d.config.server)) {
      return this.d.createNativeTab(randomUUID(), url, 'user', background, profile, true);
    }
    const external = this.chooseExternal(profile, url ?? 'about:blank');
    if (url && external && runtime) {
      return await this.openInExternal(runtime, profile, url, background);
    }
    if (!url && profile !== DEFAULT_PROFILE && external && runtime) {
      return await this.openInExternal(runtime, profile, 'about:blank', background);
    }
    if (!url) {
      return this.d.createNativeTab(randomUUID(), this.d.homeUrl, 'user', background, profile, true);
    }
    return this.d.createNativeTab(randomUUID(), url, 'user', background, profile, false);
  }

  private async openInExternal(runtime: BrowserRuntime, profile: string, url: string, background: boolean): Promise<number> {
    const created = await runAs(LOCAL_UI_ACTOR, () => runtime.tabs('new', undefined, url, { profile })) as { id: number };
    const existingShellId = runtime.shellTabOf(created.id);
    if (existingShellId !== undefined) {
      this.d.setOwner(existingShellId, 'user');
      if (!background) this.d.activate(existingShellId);
      return existingShellId;
    }
    const id = await this.createMirrorTab(created.id, profile, background, 'user');
    runtime.bindMirror(created.id, id);
    return id;
  }

  async createMirrorTab(
    pageId: number,
    profile = DEFAULT_PROFILE,
    background = Boolean(this.d.hasActiveTab() && !this.d.focusFollowsAgent()),
    owner: 'agent' | 'user' = 'agent'
  ): Promise<number> {
    const mirrorUrl = `${this.d.apiBase}/copilot/${pageId}?waymark-mirror=1`;
    const id = this.d.createNativeTab(randomUUID(), mirrorUrl, owner, background, profile, true);
    const state = this.d.tabs.get(id);
    if (state) {
      state.profile = profile;
      state.mirrorPageId = pageId;
      state.isUiSession = true;
      this.attachMirrorEvents(id, pageId);
      this.syncTabCache(state);
      this.d.publish();
    }
    return id;
  }

  private mirrorPageOf(pageId: number): Page | undefined {
    const page = runtimeStateOf<RuntimeState>(this.d.runtime())?.pages.get(pageId);
    return page && !page.isClosed() ? page : undefined;
  }

  private attachMirrorEvents(id: number, pageId: number): void {
    const page = this.mirrorPageOf(pageId);
    if (!page || this.boundMirrors.has(page)) return;
    this.boundMirrors.add(page);
    const refresh = () => {
      const state = this.d.tabs.get(id);
      if (!state || state.mirrorPageId !== pageId) return;
      void this.refreshMirrorNavState(state).then(() => this.d.publish());
    };
    page.on('framenavigated', frame => { if (frame === page.mainFrame()) refresh(); });
    page.on('load', refresh);
  }

  async refreshMirrorNavState(state: T): Promise<void> {
    if (state.mirrorPageId === undefined) return;
    const page = this.mirrorPageOf(state.mirrorPageId);
    if (!page) return;
    const url = page.url();
    if (url) state.cachedUrl = url;
    state.cachedTitle = await page.title().catch(() => state.cachedTitle) || state.cachedTitle;
    const cdp = await page.context().newCDPSession(page).catch(() => undefined);
    if (!cdp) return;
    try {
      const history = await cdp.send('Page.getNavigationHistory') as { currentIndex?: number; entries?: unknown[] };
      const idx = history.currentIndex ?? 0;
      const len = history.entries?.length ?? 0;
      state.canGoBack = idx > 0;
      state.canGoForward = idx >= 0 && idx < len - 1;
    } catch { /* closing */ }
    finally { await cdp.detach().catch(() => undefined); }
  }

  syncTabCache(state: T): void {
    const contents = state.view.webContents;
    if (contents.isDestroyed()) return;
    state.zoom = Math.round(contents.getZoomFactor() * 100);
    if (state.mirrorPageId !== undefined) {
      const page = this.mirrorPageOf(state.mirrorPageId);
      if (page) {
        const url = page.url();
        if (url) state.cachedUrl = url;
      }
      const locTitle = this.d.runtime()?.pageLocation(state.mirrorPageId).title;
      const viewTitle = contents.getTitle();
      state.cachedTitle = locTitle || (viewTitle && !isCoPilotTitle(viewTitle, state.mirrorPageId) ? viewTitle : state.cachedTitle);
      return;
    }
    state.cachedUrl = contents.getURL();
    state.cachedTitle = contents.getTitle();
    state.canGoBack = contents.navigationHistory.canGoBack();
    state.canGoForward = contents.navigationHistory.canGoForward();
  }

  async navigateTab(id: number, rawUrl: string): Promise<void> {
    const state = this.d.tabs.get(id);
    const trimmed = rawUrl.trim();
    if (!state || !trimmed) return;
    const url = normalizeUrlInput(trimmed);
    const runtime = this.d.runtime();
    const isUiUrl = isWaymarkLocalUiUrl(url, this.d.config.server);

    if (state.mirrorPageId !== undefined) {
      if (isUiUrl) { await this.openUserTab(url, DEFAULT_PROFILE, false); return; }
      if (!runtime) return;
      state.loading = true;
      state.cachedUrl = url;
      this.d.publish();
      try { await runAs(LOCAL_UI_ACTOR, () => runtime.navigateAction(state.mirrorPageId!, 'url', url)); }
      catch { /* network errors are surfaced by the page and audit log */ }
      finally {
        state.loading = false;
        await this.refreshMirrorNavState(state);
        this.d.publish();
      }
      return;
    }

    if (state.isUiSession) {
      if (isUiUrl) { await this.d.loadDirect(state, url); return; }
      const wasHome = state.cachedUrl.startsWith(this.d.homeUrl);
      const external = this.chooseExternal(state.profile, url);
      if (external && runtime) {
        await this.openInExternal(runtime, state.profile, url, false);
        if (wasHome) this.d.closeTab(id);
        return;
      }
      const nextId = this.d.createNativeTab(randomUUID(), url, 'user', false, state.profile, false);
      if (wasHome && nextId !== id) this.d.closeTab(id);
      return;
    }

    if (!isUiUrl && runtime && this.chooseExternal(state.profile, url)) {
      await this.openInExternal(runtime, state.profile, url, false);
      return;
    }
    await this.d.sessionMgr.profileSession(state.profile).ready;
    await this.d.loadDirect(state, url);
  }

  async historyTab(id: number, action: HistoryStep): Promise<void> {
    const state = this.d.tabs.get(id);
    if (!state) return;
    if (state.mirrorPageId !== undefined) {
      const runtime = this.d.runtime();
      if (action === 'home') { await this.openUserTab(this.d.homeUrl, DEFAULT_PROFILE, false); return; }
      if (!runtime) return;
      if (action === 'stop') {
        const page = this.mirrorPageOf(state.mirrorPageId);
        await page?.evaluate('window.stop()').catch(() => undefined);
        state.loading = false;
        this.d.publish();
        return;
      }
      state.loading = true;
      this.d.publish();
      try { await runAs(LOCAL_UI_ACTOR, () => runtime.navigateAction(state.mirrorPageId!, action)); }
      catch { /* navigation errors are surfaced by the page */ }
      finally {
        state.loading = false;
        await this.refreshMirrorNavState(state);
        this.d.publish();
      }
      return;
    }
    const contents = state.view.webContents;
    if (action === 'back' && contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
    else if (action === 'forward' && contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
    else if (action === 'reload') contents.reload();
    else if (action === 'stop') contents.stop();
    else if (action === 'home') {
      if (state.isUiSession) void contents.loadURL(this.d.homeUrl).catch(() => undefined);
      else void this.openUserTab(this.d.homeUrl, DEFAULT_PROFILE, false);
    }
  }
}
