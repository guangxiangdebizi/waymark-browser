import { app, BrowserWindow, WebContentsView, nativeTheme, safeStorage, webContents, type LoadURLOptions, type WebContents, type WebContentsViewConstructorOptions, type WebPreferences } from 'electron';
import { randomUUID } from 'node:crypto';
import v8 from 'node:v8';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fromRoot } from '../config.js';
import { CHOSEN_ZONE } from '../core/readerClock.js';
import { UiConfigStore, type UiConfig } from '../core/uiConfig.js';
import { createTranslator } from '../i18n.js';
import { agentPressing, appAddress } from '../core/appAddress.js';
import { ExternalNavigation } from './external-protocol.js';
import { isWaymarkLocalUiUrl, keepAutoEngineInWindow } from '../core/engineState.js';
import { ownHeaders } from './accessHooks.js';
import { uiSession } from './personaApplier.js';
import { addressFailure, ProfileTabRouter, type AddressFailure } from './profileRouter.js';
import { reportShellTabEnd, setShellTargetResolver } from '../browser/TabEvents.js';
import { disabledFeatures, titleBar, titleBarOverlay } from './macos.js';
import { DEFAULT_PROFILE, profileSettings, usesProxy } from '../profiles.js';
import type { WorkEvent } from '../browser/BrowserRuntime.js';
import type { ShellBridge } from './boot.js';
import type { ConsoleHumanHelp as HumanHelp } from '../core/ports.js';
import { PageWindows } from './pageWindows.js';
import { chromiumUserAgent } from './userAgent.js';
import { createNetworkPool, poolBridge } from '../browser/network/runtime.js';
import { SYSTEM_ACTOR } from '../audit/Actor.js';
import type { PdfOptions } from '../browser/media/Pdf.js';
import { createSafetySurface } from './safetySurface.js';
import { TabDownloads } from './tabDownloads.js';
import { showInFolder } from './savedFiles.js';
import { popupRequest } from './popupRequest.js';
import { dismissToastCard } from './toastCard.js';
import { serveIcons, SiteIcons } from './siteIcons.js';
import type { ShownIcon } from '../browser/siteIcon.js';
import { captureOwned, captureTab, printTabPdf } from './tabCapture.js';
import { shellTargets } from './shellTargets.js';
import { limitSessionCaches } from './sessionCaches.js';
import { SessionProxyManager } from './sessionProxy.js';
import { normalizeOmniboxInput, setApplicationMenu, showPageContextMenu, showTabContextMenu, type HistoryStep, type MenuCallbacks } from './menus.js';
import { pageMenuHeld } from '../core/pageMenu.js';
import { installAppLifecycleMonitor } from './lifecycleMonitor.js';
import { ShellAuxController } from './shellNotifications.js';
import { registerShellIpcHandlers, type ShellInsets } from './shellIpc.js';
import { ShellBoundsController } from './shellBounds.js';
import { releaseRuntimeFittedViewports } from '../browser/session/TabLifecycle.js';
import { claimed } from './claim.js';
import { endIfItHangs } from './exitGuard.js';
import { WindowName } from './windowName.js';
import { InstanceWatch } from './instanceWatch.js';
import { OffDesktop, onScreen } from './offDesktop.js';
import { electronGraphics } from '../browser/engine/graphics.js';
import { SharedWindow } from './sharedWindow.js';
import { WindowPresence } from './windowPresence.js';
import { applyWindowsTaskbarDetails } from './windowsTaskbar.js';
import { followShortcuts, keepStartMenuIcon, removeEarlierVersions, shareStartMenuIcon, standsWithOthers } from './windowsShortcuts.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
// The settings, the data folder and the port are this process's own by now (claim.ts).
const { config, appRoot, launchFlags, userDataLock, listener } = claimed();
let startOk!: () => void, startFailed!: (error: unknown) => void;
/** Settled when the desktop is usable, or cannot be: electron-main.ts, which loads this module, says so and ends. */
export const started = new Promise<void>((done, failed) => { startOk = done; startFailed = failed; });
if (!launchFlags.inProcess) keepAutoEngineInWindow();
app.userAgentFallback = chromiumUserAgent(app.userAgentFallback);
// The runtime owns the settings once it runs (startRuntime); until then this is what the file says.
let currentUiConfig: UiConfig = new UiConfigStore(fromRoot(config.settingsFile)).get();

const networkPool = createNetworkPool(config, event => {
  runtimeHandle?.runtime.audit.record({ ...event, actor: SYSTEM_ACTOR });
  if (event.action === 'network.node_changed') sessionMgr.closeProfileConnections(String(event.detail.profile));
});
const t = (key: string, values?: unknown[]) => createTranslator(config.uiLanguage).t(key, values);

type Owner = 'agent' | 'user';
type TabMetadata = Parameters<NonNullable<ShellBridge['publishGroup']>>[1];
interface TabState {
  addressFailure?: AddressFailure;
  view: WebContentsView; external: ExternalNavigation; owner: Owner; icon?: ShownIcon; loading: boolean;
  agent?: string; profile: string; mirrorPageId?: number; isUiSession?: boolean; opener?: number; group?: TabMetadata;
  cachedUrl: string; cachedTitle: string; canGoBack: boolean; canGoForward: boolean; zoom: number;
}
type Insets = ShellInsets;
const noInsets: Insets = { top: 0, right: 0, bottom: 0, left: 0 };
let pageInsets = noInsets;
let overlayOpen = false;
let shell: BrowserWindow;
let activeId = 0;
let visibleId = 0;
let panelOpen = currentUiConfig.autoOpenPanel;
let panelManualOverride: boolean | undefined;
const tabs = new Map<number, TabState>(), siteIcons = new SiteIcons();

const tabDownloads = new TabDownloads({ get: id => tabs.get(id)?.isUiSession ? undefined : tabs.get(id) }, id => close(id), ids => safetySurface.files.begins(ids));
const sessionMgr = new SessionProxyManager({
  config,
  endpointForProfile: profile => networkPool.endpoint(profile),
  selectedPoolRegion: profile => networkPool.region(profile), selectedPoolNode: profile => networkPool.selected(profile),
  externalOfTab: id => tabs.get(id)?.external, askPermission: (...question) => safetySurface.dialogs.permission(...question), watchDownloads: store => tabDownloads.watch(store),
  audit: event => runtimeHandle?.runtime.audit.record({ ...event, actor: SYSTEM_ACTOR }),
});

sessionMgr.install();
limitSessionCaches(config);
app.commandLine.appendSwitch('disable-features', disabledFeatures(process.platform));
for (const name of ['disable-backgrounding-occluded-windows', 'disable-renderer-backgrounding']) app.commandLine.appendSwitch(name);
app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');
if (config.browser.memory?.networkServiceInProcess !== false) app.commandLine.appendSwitch('enable-features', 'NetworkServiceInProcess2');
if (launchFlags.inProcess) {
  v8.setFlagsFromString(`--max-semi-space-size=${Number(process.env.WAYMARK_SEMI_SPACE_MB ?? 2)}`);
  app.commandLine.appendSwitch('remote-debugging-port', '0');
  app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1');
}
const API = `http://${config.server.host}:${config.server.port}`;
const HOME_URL = `${API}/home`;
const TOP = 84;
const PANEL_WIDTH = 340;

const pageWindows = new PageWindows(() => shell, id => tabs.get(id)?.view, id => {
  if (visibleId === id) visibleId = 0;
  if (activeId === id) selectMainTab();
  else publish();
}, id => closeByUser(id));
const unsized = new Set<number>();
const shellBounds = new ShellBoundsController();
const inputLocks = new Map<number, Map<string, number>>();
const workById = new Map<string, WorkEvent>();
const openHelps = new Map<string, HumanHelp & { tabId?: number }>();
setShellTargetResolver(targetId => webContents.fromDevToolsTargetId(targetId)?.id);

let contentSize = { width: 1440, height: 920 };
/** What the icons and the taskbar have to know to start this Waymark again. */
const ownStart = { platform: process.platform, appRoot, ...launchFlags };
const screenThere = onScreen();
// Enable only after the real Windows taskbar gate has passed (#347).
const MINIMISED_OWNER = false;
const offDesktop = new OffDesktop();
const sharedWindow = new SharedWindow({ port: config.server.port, areas: () => pageWindows.workAreas(), onScreen: () => screenThere });
const presence = new WindowPresence({
  window: () => shell, folder: app.getPath('userData'), used: () => shareStartMenuIcon(ownStart, config.server.port, true),
  ...(OffDesktop.works ? { away: offDesktop, shared: sharedWindow, went: () => layout() } : {}),
  ...(process.platform === 'darwin' ? { focusApp: () => app.focus({ steal: true }) } : {}),
  explain: () => { aux.notify(t('Waymark 还在后台运行'), t('关掉的只是窗口，任务和定时会继续。要再看到它，点这条通知或再打开一次 Waymark；要结束它，选窗口菜单里的“退出 Waymark”。')); }
});
const showWindow = (section?: string): void => { presence.bringForward(); if (section !== undefined) aux.shellCommand(`console:${section}`); };
const windowName = new WindowName(config.server.port);
const instances = new InstanceWatch({ shown: () => windowShown(), list: () => api('GET', '/api/instances'), send: items => shell.webContents.send('instances:changed', items) });
const windowShown = () => presence.shown();
const pageSize = () => ({ width: Math.max(320, contentSize.width - (panelOpen ? PANEL_WIDTH : 0)), height: contentSize.height - TOP });

function pageBounds(id: number) {
  const { width, height } = pageSize();
  const i = id === activeId ? pageInsets : noInsets;
  return { x: i.left, y: TOP + i.top, width: Math.max(1, width - i.left - i.right), height: Math.max(1, height - i.top - i.bottom) };
}

const safetySurface = createSafetySurface({
  getShell: () => shell, isWindowShown: windowShown, getActiveId: () => activeId,
  getActiveTabContents: () => tabs.get(activeId)?.view.webContents, pageBounds, inputLocks,
  hasOpenHelp: id => [...openHelps.values()].some(h => h.tabId === id),
  isOverlayOpen: () => overlayOpen, inProcess: launchFlags.inProcess, getTab: id => tabs.get(id), getPageWindow: id => pageWindows.windowOf(id),
  isLockEnabled: () => config.taskSettings?.showWorking !== false && config.taskSettings?.lockInputWhileWorking !== false,
  getUiSession: uiSession, getLanguage: () => config.uiLanguage || 'en', getRuntime: () => runtimeHandle?.runtime,
  openDownload: id => aux.shellCommand(`console:downloads?open=${id}`),
  onShortcut: input => { aux.shortcut(input); }, onWorkListChange: () => aux.publishWorkList(),
  onConfirmEvent: (active, count) => publishApiEvent({ type: 'confirm', data: active ? { active: true, count, ...active } : { active: false, count: 0 } })
});
const refreshInputShield = () => safetySurface.refreshShield();

function layout(): void {
  // A window that is not on the desktop has its size, which the screen may have made smaller than it was asked for. A minimised one has none.
  if (shell && !shell.isDestroyed() && !shell.isMinimized()) {
    const [width, height] = shell.getContentSize();
    if (width >= 200 && height >= TOP + 100) contentSize = { width, height };
  }
  shellBounds.layoutViews([...tabs].map(([id, state]) => [id, state.view]), activeId, overlayOpen, id => pageWindows.has(id), pageBounds);
  safetySurface.layout();
}

const capture = (targetId: string, params: Record<string, unknown>) => captureTab(app.getPath('userData'), targetId, params);
/** Only a minimised window takes the size from its pages; one that is put away does not. */
const windowState = () => ({ shown: windowShown(), laidOut: Boolean(shell && !shell.isDestroyed() && !shell.isMinimized()), ...pageSize() });

const syncTabCache = (state: TabState): void => profileRouter.syncTabCache(state);

function summary(id: number, state: TabState) {
  syncTabCache(state);
  const url = state.cachedUrl;
  return {
    id, url, owner: state.owner, agent: state.agent, favicon: state.icon?.address, loading: state.loading, active: id === activeId, error: null, ...state.group,
    ...(state.addressFailure ? { addressFailure: state.addressFailure } : {}),
    title: !url || url.startsWith('about:blank') ? t("新标签页") : state.cachedTitle || (url.startsWith(HOME_URL) ? t("新标签页") : url),
    canGoBack: state.canGoBack, canGoForward: state.canGoForward,
    isHome: url.startsWith(HOME_URL), zoom: state.zoom,
    ...(state.profile !== DEFAULT_PROFILE ? { profile: state.profile, profileLabel: profileSettings(config).profiles.get(state.profile)?.label ?? state.profile, profileColor: profileSettings(config).profiles.get(state.profile)?.color } : {})
  };
}

const listTabs = () => [...tabs.entries()].filter(([id]) => !pageWindows.has(id)).map(([id, state]) => summary(id, state));
function replaceTabOrder(entries: [number, TabState][]): void { tabs.clear(); for (const [id, state] of entries) tabs.set(id, state); }
/** For the window after an update (#496). The page of a mirror is Waymark's own as well, but it stands for a tab of a site. */
const strip = () => [...tabs].map(([id, state]) => {
  syncTabCache(state);
  const own = state.isUiSession && state.mirrorPageId === undefined && state.cachedUrl.startsWith(API + '/');
  return { shell: id, ...(own ? { path: state.cachedUrl.slice(API.length), profile: state.profile } : {}), ...(id === activeId ? { front: true as const } : {}) };
});
const openOwn = (path: string, profile = DEFAULT_PROFILE) => isWaymarkLocalUiUrl(API + path, config.server) ? createTab(randomUUID(), API + path, 'user', Boolean(activeId), profile, true) : undefined;
/** These tabs first, from left to right, and any others after them. */
function arrange(order: number[], front?: number): void {
  replaceTabOrder([...order.filter(id => tabs.has(id)).map((id): [number, TabState] => [id, tabs.get(id)!]), ...[...tabs].filter(([id]) => !order.includes(id))]);
  // A page that navigates tells its view how far it can go back; these have done so to the window before this one.
  for (const id of order) { const state = tabs.get(id); if (state?.mirrorPageId !== undefined) void profileRouter.refreshMirrorNavState(state).then(publish); }
  if (front !== undefined) activate(front);
  else publish();
}

let publishTimer: NodeJS.Timeout | undefined;
function flushPublish(): void {
  if (publishTimer) { clearTimeout(publishTimer); publishTimer = undefined; }
  if (!shell || shell.isDestroyed()) return;
  shell.webContents.send('tabs:changed', listTabs());
  const current = tabs.get(activeId);
  shell.setTitle(current ? `${summary(activeId, current).title} - ${windowName.text()}` : windowName.text());
  offDesktop.title(shell.getTitle());
}
function publish(): void {
  if (publishTimer) return;
  const delay = shell && !shell.isDestroyed() && shell.isFocused() ? 30 : 180;
  publishTimer = setTimeout(() => { publishTimer = undefined; flushPublish(); }, delay);
}

/** Issue #21: O(1) view visibility swap — hides only `visibleId` and shows `id` instead of touching all N views. */
function activate(id: number): void {
  const state = tabs.get(id);
  if (!state || pageWindows.focus(id)) return;
  const prevPanel = panelOpen;
  activeId = id;
  syncPanelForTab();
  if (panelOpen !== prevPanel) layout();
  if (visibleId && visibleId !== id && !pageWindows.has(visibleId)) tabs.get(visibleId)?.view.setVisible(false);
  if (shellBounds.activateView(id, state.view, overlayOpen, pageBounds)) {
    visibleId = id;
    state.view.webContents.focus();
  } else {
    visibleId = 0;
  }
  refreshInputShield();
  publish();
}
function selectByUser(id: number): void {
  if (!tabs.has(id)) return;
  runtimeHandle?.runtime.markUserTab(id, false, !pageWindows.has(id));
  activate(id);
}

function historyByUser(id: number, action: HistoryStep): void { runtimeHandle?.runtime.markUserTab(id); history(id, action); }

function selectMainTab(preferred?: number): void {
  if (!shell || shell.isDestroyed()) return;
  const id = preferred !== undefined && tabs.has(preferred) && !pageWindows.has(preferred)
    ? preferred : [...tabs.keys()].filter(item => !pageWindows.has(item)).at(-1);
  if (id) activate(id);
  else { activeId = 0; visibleId = 0; pageInsets = noInsets; refreshInputShield(); publish(); }
}

function close(id: number): void {
  const state = tabs.get(id);
  if (!state) return;
  const wasActive = activeId === id;
  const order = wasActive ? [...tabs.keys()].filter(item => !pageWindows.has(item)) : [];
  const index = wasActive ? order.indexOf(id) : -1;
  tabs.delete(id);
  shellBounds.delete(id);
  if (visibleId === id) visibleId = 0;
  inputLocks.delete(id);
  for (const [key, work] of workById) if (work.tabId === id) workById.delete(key);
  if (!pageWindows.detach(id, state.view) && !shell.isDestroyed()) shell.contentView.removeChildView(state.view);
  state.view.webContents.close();
  if (wasActive) selectMainTab(order[index + 1] ?? order[index - 1] ?? 0);
  else publish();
  aux.publishWorkList();
}

function closeByUser(id: number): void {
  const mirrorPageId = tabs.get(id)?.mirrorPageId;
  if (tabs.has(id)) reportShellTabEnd(id, 'user');
  close(id);
  if (mirrorPageId !== undefined) void runtimeHandle?.runtime.getPage(mirrorPageId).then(p => p.close()).catch(() => undefined);
}
const aux = new ShellAuxController({
  config, apiBase: API, homeUrl: HOME_URL, t,
  shell: () => shell, bringForward: () => presence.bringForward(), activeId: () => activeId, panelOpen: () => panelOpen, overlayOpen: () => overlayOpen, beforeNotice: () => keepStartMenuIcon(ownStart, config.server.port),
  tabs: () => tabs, runtime: () => runtimeHandle?.runtime,
  inputLocks, workById, openHelps,
  activate, selectByUser, closeByUser,
  createUserTab: (token, url) => createTab(token, url, 'user'),
  historyByUser, zoom, setPanel,
  toggleDevTools: () => tabs.get(activeId)?.view.webContents.toggleDevTools(),
  refreshInputShield, apiPost: (path, body) => api('POST', path, body ?? {}),
});

const publishProfiles = () => { if (shell && !shell.isDestroyed()) shell.webContents.send('profiles:changed', profileRouter.listProfiles()); };
const menuCallbacks: MenuCallbacks = {
  shell: () => shell, homeUrl: HOME_URL, t,
  tabIds: () => [...tabs.keys()],
  tabProfile: id => tabs.get(id)?.profile,
  tabUrl: id => tabs.get(id)?.cachedUrl,
  profiles: () => profileRouter.listProfiles(),
  createUserTab: (_token, url, bg = false, profile = DEFAULT_PROFILE) => { void openUserTab(url, profile, bg); },
  history: (id, action) => history(id, action),
  closeByUser,
};

function attachTabEvents(id: number, state: TabState, owner: Owner): void {
  const contents = state.view.webContents;
  safetySurface.dialogs.attach(id, contents);
  contents.on('input-event', (_event, input) => state.external.input(input.type, agentPressing(id)));
  contents.on('will-frame-navigate', event => state.external.navigation(event.url, false));
  contents.on('will-redirect', event => state.external.navigation(event.url, false));
  contents.on('page-title-updated', event => { event.preventDefault(); syncTabCache(state); publish(); });
  // A mirror and the console are pages of Waymark. What a mirror shows, its own browser has the icon of (profileRouter.ts).
  if (!state.isUiSession) contents.on('page-favicon-updated', (_event, [address]) => {
    const page = contents.getURL();
    void siteIcons.of(contents.session, address, page).then(icon => { if (tabs.get(id) === state && !contents.isDestroyed() && contents.getURL() === page) { state.icon = icon; publish(); } });
  });
  contents.on('did-start-loading', () => { state.loading = true; syncTabCache(state); publish(); });
  contents.on('did-stop-loading', () => { state.loading = false; syncTabCache(state); publish(); });
  contents.on('did-navigate', () => { if (!state.isUiSession) state.icon = undefined; syncTabCache(state); if (id === activeId) syncPanelForTab(); publish(); });
  contents.on('did-navigate-in-page', () => { syncTabCache(state); publish(); });
  contents.on('zoom-changed', (_event, direction) => zoom(id, direction === 'in' ? 1 : -1));
  contents.on('before-input-event', (event, input) => {
    if (safetySurface.onEscapeKey(input)) { event.preventDefault(); return; }
    if (!pageWindows.has(id)) { if (aux.shortcut(input)) event.preventDefault(); return; }
    if (input.type === 'keyDown' && (input.control || input.meta) && input.key.toLowerCase() === 'w') { event.preventDefault(); closeByUser(id); }
  });
  contents.on('context-menu', (_event, params) => { if (!pageMenuHeld(id)) showPageContextMenu(id, contents, params, menuCallbacks); });
  contents.on('render-process-gone', (_event, details) => {
    if (details.reason === 'clean-exit' || tabs.get(id) !== state) return;
    if (state.mirrorPageId !== undefined) profileRouter.mirrorGone(state, details);
    else reportShellTabEnd(id, 'crash');
  });
  contents.on('destroyed', () => {
    if (!tabs.delete(id)) return;
    shellBounds.delete(id);
    if (visibleId === id) visibleId = 0;
    pageWindows.detach(id, state.view);
    reportShellTabEnd(id, 'page');
    if (activeId === id) selectMainTab();
    else publish();
  });
  if (state.isUiSession) {
    contents.on('will-navigate', (event, target) => {
      if (/^https?:/i.test(target) && !isWaymarkLocalUiUrl(target, config.server)) {
        event.preventDefault();
        navigate(id, target);
      }
    });
  }
  contents.setWindowOpenHandler(details => {
    const { url: target, disposition } = details, own = isWaymarkLocalUiUrl(target, config.server);
    if (appAddress(target)) return { action: 'deny' };
    // A popup of a tab nobody looks at stays in the background; in the tab on screen a link opens where the click asked.
    const hidden = owner === 'agent' && id !== activeId && Boolean(activeId) && currentUiConfig.focusPolicy !== 'follow-agent';
    const bg = hidden || disposition === 'background-tab';
    if (state.isUiSession && /^https?:/i.test(target) && !own) {
      void openUserTab(target, state.profile, bg);
      return { action: 'deny' };
    }
    // Waymark's own pages have a session no site gets into. From a site the address counts and nothing it would send along.
    if (state.isUiSession || own) {
      tabs.get(createTab(randomUUID(), target, owner, bg, state.profile, false, state.isUiSession ? popupRequest(details) : undefined))!.opener = id;
      return { action: 'deny' };
    }
    return {
      action: 'allow', outlivesOpener: true, overrideBrowserWindowOptions: { webPreferences: pagePreferences(owner) },
      createWindow: options => openedTab(id, (options as WebContentsViewConstructorOptions).webContents!, target, bg)
    };
  });
}

const pagePreferences = (owner: Owner): WebPreferences => ({ sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false, backgroundThrottling: false, focusOnNavigation: owner !== 'agent' });

/** Puts a view into the window as a tab, whoever loads it. */
function addTab(view: WebContentsView, { url, owner, profile, isUiSession = false, background }: { url: string; owner: Owner; profile: string; isUiSession?: boolean; background: boolean }, opener?: number): number {
  const contents = view.webContents, id = contents.id;
  const state: TabState = {
    view, external: new ExternalNavigation(), owner, loading: true, profile, isUiSession, opener,
    cachedUrl: url, cachedTitle: '', canGoBack: false, canGoForward: false, zoom: 100,
  };
  if (!isUiSession && usesProxy(config, profile)) contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
  tabs.set(id, state);
  const attach = () => {
    if (tabs.get(id) !== state) return;
    shell.contentView.addChildView(view);
    view.setVisible(false);
    const { width, height } = pageSize();
    view.setBounds({ x: 0, y: TOP, width: Math.max(1, width), height: Math.max(1, height) });
    // A never-shown native view ignores setBounds (0×0 viewport, clicks land nowhere); one show/hide tick sizes it without painting (#21).
    if (background && activeId) {
      view.setVisible(true); view.setBounds({ x: 0, y: TOP, width: Math.max(1, width), height: Math.max(1, height) }); view.setVisible(false);
      shellBounds.markStale(id);
      if (!windowState().laidOut) unsized.add(id);
    }
  };
  // Chromium gives the keyboard to a tab that a page opened as soon as this returns, unless it is in no window yet.
  if (background && activeId && opener !== undefined) setImmediate(attach);
  else attach();
  attachTabEvents(id, state, owner);
  if (!background || !activeId) activate(id);
  else publish();
  return id;
}

function createTab(token: string, url = 'about:blank', owner: Owner = 'agent', background = false, profile = DEFAULT_PROFILE, forceUi = false, request?: LoadURLOptions): number {
  const isUiSession = Boolean(forceUi || token.startsWith('waymark-ui-') || isWaymarkLocalUiUrl(url, config.server));
  const store = isUiSession ? undefined : sessionMgr.profileSession(profile);
  const view = new WebContentsView({ webPreferences: { ...pagePreferences(owner), session: isUiSession ? uiSession() : store!.session } });
  const id = addTab(view, { url, owner, profile, isUiSession, background }), state = tabs.get(id)!;
  const ready = isUiSession ? Promise.resolve() : Promise.all([store!.ready, sessionMgr.personaReady(view.webContents)]);
  void ready
    .then(() => loadDirect(state, url === 'about:blank' ? `about:blank#${token}` : url, request))
    .catch(() => undefined);
  return id;
}

/**
 * The tab a page opens is the one Chromium made for it. Its first request says who asks, so a site gets no cookies that are
 * for its own pages alone, and the two pages know each other (#479).
 */
function openedTab(from: number, made: WebContents, url: string, background: boolean): WebContents {
  const { owner, profile, view: { webContents: opener } } = tabs.get(from)!;
  addTab(new WebContentsView({ webContents: made, webPreferences: pagePreferences(owner) }), { url, owner, profile, background }, from);
  sessionMgr.personaFollows(made, opener);
  return made;
}

async function createAgentTab(token: string, profile = DEFAULT_PROFILE): Promise<number> {
  const useUi = token.startsWith('waymark-ui-');
  if (!useUi) await (await sessionMgr.openProfile(profile)).ready;
  return createTab(token, 'about:blank', 'agent', Boolean(activeId && currentUiConfig.focusPolicy !== 'follow-agent'), profile, useUi);
}

const createMirrorTab = (pageId: number, profile = DEFAULT_PROFILE) => profileRouter.createMirrorTab(pageId, profile);

async function loadDirect(state: TabState, url: string, request?: LoadURLOptions): Promise<void> {
  state.external.navigation(url, true);
  state.cachedUrl = url; safetySurface.dialogs.opening(state.view.webContents.id, url);
  sessionMgr.personaInUse(state.view.webContents);
  await state.view.webContents.loadURL(url, request);
  syncTabCache(state);
}

async function openDirectExternal(tab: number | string, url: string): Promise<void> {
  const id = typeof tab === 'number' ? tab : webContents.fromDevToolsTargetId(tab)?.id;
  const state = id && tabs.get(id);
  if (!state || !appAddress(url)) throw new Error('Invalid external navigation');
  try { await loadDirect(state, url); } catch (error) {
    const code = (error as { code?: string }).code;
    if (code !== 'ERR_ABORTED' && code !== 'ERR_FAILED') throw error;
  }
}

function showOpenFailure(): void { aux.notify('Waymark', t('页面打开失败')); }
async function openUserTab(url?: string, profile?: string, background = false): Promise<number> {
  try { return await profileRouter.openUserTab(url, profile, background); }
  catch (error) {
    if (!activeId && url && !background && !profile) {
      const id = createTab(randomUUID(), HOME_URL, 'user');
      tabs.get(id)!.addressFailure = addressFailure(url, error);
      publish();
      return id;
    }
    showOpenFailure();
    return 0;
  }
}
const navigate = (id: number, url: string): void => { void profileRouter.navigateTab(id, url).catch(showOpenFailure); };
const history = (id: number, action: HistoryStep): void => { void profileRouter.historyTab(id, action).catch(showOpenFailure); };

function zoom(id: number, step: number): void {
  const state = tabs.get(id);
  const contents = state?.view.webContents;
  if (!state || !contents) return;
  const levels = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];
  const current = contents.getZoomFactor();
  const index = levels.findIndex(level => level >= current - 0.001);
  contents.setZoomFactor(step === 0 ? 1 : levels[Math.min(levels.length - 1, Math.max(0, (index < 0 ? 5 : index) + step))]);
  syncTabCache(state);
  publish();
}

function syncPanelForTab(): void {
  if (panelManualOverride !== undefined) return;
  const activeUrl = tabs.get(activeId)?.cachedUrl ?? '';
  const shouldOpen = currentUiConfig.autoOpenPanel && !activeUrl.startsWith(HOME_URL);
  if (panelOpen !== shouldOpen) setPanel(shouldOpen, false);
}

function setPanel(open: boolean, manual = false): void {
  if (manual) panelManualOverride = open;
  panelOpen = open;
  layout();
  if (shell && !shell.isDestroyed()) shell.webContents.send('panel:changed', panelOpen);
}

/** The shell is a file, so the zone that was chosen in the console is sent along by hand (src/core/readerClock.ts). */
const clockCookie = async () => (await uiSession().cookies.get({ url: API, name: CHOSEN_ZONE })).map(({ name, value }) => ({ cookie: `${name}=${value}` }))[0];
async function api(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<unknown> {
  if (!path.startsWith('/api/')) throw new Error('Only local cockpit APIs are reachable from the shell');
  const sendJson = method !== 'GET';
  const response = await fetch(API + path, { method, headers: { ...ownHeaders(config.server.port, sendJson), ...await clockCookie() }, body: sendJson ? JSON.stringify(body ?? {}) : undefined, signal: AbortSignal.timeout(8000) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error((data as { error?: string }).error || `HTTP ${response.status}`);
  if (method !== 'GET' && path.startsWith('/api/profiles')) publishProfiles();
  const language = (data as { uiLanguage?: string }).uiLanguage;
  if (language && language !== config.uiLanguage) {
    config.uiLanguage = language;
    setApplicationMenu(process.platform, t);
    for (const state of tabs.values()) {
      if (state.cachedUrl === HOME_URL || state.cachedUrl === `${API}/audit` || state.cachedUrl === `${API}/legacy/audit`) state.view.webContents.reload();
    }
    publish();
  }
  return data;
}

const profileRouter = new ProfileTabRouter<TabState>({
  quitting: () => presence.isQuitting,
  offerMirrorRetry: id => aux.notify('Waymark', t('连接已断开，请重新连接后核对页面。') + ' ' + t('重新加载 (Ctrl+R)'), id),
  config, apiBase: API, homeUrl: HOME_URL, tabs, sessionMgr,
  runtime: () => runtimeHandle?.runtime,
  focusFollowsAgent: () => currentUiConfig.focusPolicy === 'follow-agent',
  hasActiveTab: () => Boolean(activeId),
  isActive: id => activeId === id,
  createNativeTab: createTab, loadDirect, activate, closeTab: close,
  setOwner: (id, owner) => setOwner(id, owner), publish,
});
const { profileOfTarget, deviceIdentity, reapplyIdentity, workers } = shellTargets(tabs, sessionMgr);

app.whenReady().then(async () => {
  followShortcuts(ownStart);
  shareStartMenuIcon(ownStart, config.server.port, false);
  // Later, when nobody waits for the disk any more.
  setTimeout(() => { void removeEarlierVersions({ platform: process.platform, appRoot }).catch(() => undefined); }, 60_000).unref();
  await sessionMgr.resolveSystemProxy();
  if (sessionMgr.usesElectron(DEFAULT_PROFILE)) await sessionMgr.profileSession(DEFAULT_PROFILE).ready;
  setApplicationMenu(process.platform, t);
  nativeTheme.themeSource = config.taskSettings?.theme ?? 'system';
  if (process.platform === 'darwin') app.setAboutPanelOptions({ applicationName: 'Waymark', applicationVersion: app.getVersion() });
  const dark = nativeTheme.shouldUseDarkColors;
  serveIcons(uiSession(), function* () { for (const { icon } of tabs.values()) yield icon; });
  shell = new BrowserWindow({
    width: 1440, height: 920, minWidth: 900, minHeight: 600,
    title: 'Waymark', ...(process.platform === 'win32' ? { icon: join(__dirname, 'icon.ico') } : {}), backgroundColor: dark ? '#1b1c22' : '#e9ebf2', show: false,
    ...titleBar(process.platform, dark),
    webPreferences: { preload: join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, session: uiSession() }
  });
  const details = { ...ownStart, execPath: process.execPath, withOthers: standsWithOthers(ownStart, config.server.port) };
  applyWindowsTaskbarDetails(shell, details);
  if (OffDesktop.works && (MINIMISED_OWNER || process.argv.includes('--test-minimised-owner'))) {
    const main = shell;
    main.on('minimize', () => setImmediate(() => offDesktop.minimize(main, join(__dirname, 'icon.ico'),
      holder => applyWindowsTaskbarDetails(holder, details), () => presence.bringForward())));
  }
  nativeTheme.on('updated', () => {
    const overlay = titleBarOverlay(process.platform, nativeTheme.shouldUseDarkColors);
    if (overlay) shell.setTitleBarOverlay(overlay);
  });
  const onLayout = () => layout();
  // Background tabs born while minimized got no native size; size them once the window is back.
  const onReveal = () => {
    layout();
    void instances.look();
    for (const id of unsized) { const view = tabs.get(id)?.view; if (view && id !== activeId && !pageWindows.has(id)) { view.setVisible(true); view.setBounds(pageBounds(id)); view.setVisible(false); shellBounds.markStale(id); } }
    unsized.clear();
    safetySurface.revealed();
    if (windowShown()) void releaseRuntimeFittedViewports(runtimeHandle?.runtime).catch(() => undefined);
  };
  shell.on('resize', onLayout); shell.on('restore', onReveal); shell.on('show', onReveal);
  shell.on('maximize', onLayout); shell.on('unmaximize', onLayout);
  shell.on('focus', () => { flushPublish(); shell.webContents.send('window:focused', { concurrentTabs: tabs.size, ts: Date.now() }); });
  shell.on('closed', () => { instances.stop(); for (const id of pageWindows.ids()) closeByUser(id); });
  shell.on('close', event => { presence.close(event); });
  if (OffDesktop.works) sharedWindow.follow(shell);
  if (presence.start === 'none') presence.begin();
  shell.once('ready-to-show', () => {
    presence.begin(); layout();
    app.on('activate', () => presence.bringForward()); // macOS: its icon in the Dock was clicked
  });
  shell.loadFile(join(__dirname, 'shell', 'index.html'), { query: { 'agent-shell': '1', lang: config.uiLanguage || 'en', platform: process.platform } }).catch(startFailed);
  shell.webContents.on('did-finish-load', () => { publish(); publishProfiles(); aux.publishWorkList(); aux.publishHelpList(); void instances.look(true); });
  if (launchFlags.inProcess) {
    const shieldReady = safetySurface.mount();
    shell.once('closed', () => safetySurface.dispose());
    shell.webContents.once('did-finish-load', () => { shieldReady.then(startRuntime).catch(startFailed); });
  } else startOk();
  shell.webContents.on('before-input-event', (event, input) => { if (safetySurface.onEscapeKey(input) || aux.shortcut(input)) event.preventDefault(); });
}).catch(startFailed);

// Waymark was started once more on this data folder (claim.ts): the person looks for the window, so it comes forward.
app.on('second-instance', (_event, _argv, _cwd, wish) => {
  if ((wish as { close?: boolean } | undefined)?.close) { app.quit(); return; }
  presence.bringForward();
});
app.on('before-quit', () => {
  presence.quits();
  // Closing takes a moment; whoever quits sees it done at once.
  for (const window of BrowserWindow.getAllWindows()) window.hide();
});

registerShellIpcHandlers({
  apiBase: API, homeUrl: HOME_URL, appVersion: () => app.getVersion(), outlivesWindow: () => presence.outlivesWindow, quit: () => app.quit(),
  tabs, listTabs, activeId: () => activeId, visibleId: () => visibleId,
  setVisibleId: id => { visibleId = id; },
  hideView: id => { if (!pageWindows.has(id)) tabs.get(id)?.view.setVisible(false); },
  focusShell: () => { if (shell && !shell.isDestroyed()) shell.webContents.focus(); },
  setPageInsets: next => { pageInsets = next; layout(); },
  setOverlayOpen: open => { overlayOpen = open; },
  getPanel: () => panelOpen, setPanel,
  createUserTab: (_token, url, profile) => openUserTab(url, profile),
  listProfiles: () => profileRouter.listProfiles(),
  activate, selectByUser, closeByUser, navigate, history, historyByUser, zoom,
  tabMenu: id => showTabContextMenu(id, menuCallbacks),
  replaceTabOrder, publish, refreshInputShield, api,
  openWindow: kind => aux.openWindow(kind),
  notifyTest: () => aux.notify('Waymark', 'Test notification'),
  runtime: () => runtimeHandle?.runtime,
});

const setOwner = (id: number, owner: Owner) => { const state = tabs.get(id); if (state) { state.owner = owner; publish(); } };
const setAgent = (id: number, label: string) => { const state = tabs.get(id); if (state) { state.agent = String(label).slice(0, 24); publish(); } };

function publishGroup(id: number, group: NonNullable<TabState['group']>): void {
  const tab = tabs.get(id);
  if (!tab) return;
  const previous = tab.group?.groupId;
  tab.group = group;
  if (group.groupId && group.groupId !== previous) {
    const entries = [...tabs.entries()].filter(([other]) => other !== id);
    const last = entries.findLastIndex(([, state]) => state.group?.groupId === group.groupId);
    if (last >= 0) { entries.splice(last + 1, 0, [id, tab]); replaceTabOrder(entries); }
  }
  publish();
}

function publishApiEvent(event: { type: string; data: unknown }): void {
  if (event.type === 'ui-config' && event.data && typeof event.data === 'object') {
    const before = currentUiConfig.autoOpenPanel;
    currentUiConfig = event.data as UiConfig;
    // Only a change of this very setting speaks louder than what the user did with the panel.
    if (currentUiConfig.autoOpenPanel !== before) { panelManualOverride = undefined; syncPanelForTab(); }
  }
  if (event.type === 'help') {
    const item = event.data as HumanHelp & { tabId?: number };
    if (item.status === 'pending' || item.status === 'claimed') openHelps.set(item.id, item);
    else { openHelps.delete(item.id); dismissToastCard(item.id); }
  }
  if (shell && !shell.isDestroyed()) shell.webContents.send('api:event', event);
  if (event.type === 'help') aux.publishHelpList();
}

function settingsChanged(): void {
  nativeTheme.themeSource = config.taskSettings?.theme ?? 'system';
  setApplicationMenu(process.platform, t);
  if (!config.taskSettings?.showWorking || !config.taskSettings.lockInputWhileWorking) inputLocks.clear();
  refreshInputShield();
  aux.publishWorkList();
  publishProfiles();
}

const printPdf = (targetId: string, options: PdfOptions) => printTabPdf(targetId, options, id => tabs.has(id));

(globalThis as any).agentShell = {
  passwordCipher: () => safeStorage,
  createTab, createAgentTab, createMirrorTab, activate, close, navigate, openDirectExternal, setOwner, setAgent,
  openWindow: (kind: 'agents' | 'insights', query?: string) => aux.openWindow(kind, query),
  reconfigureProfile: async (name: string) => { const next = await sessionMgr.reconfigure(name); publishProfiles(); return next; },
  netFetch: sessionMgr.netFetch, netFetchFor: sessionMgr.netFetchFor, windowState, capture, captureOwned, printPdf,
  ...pageWindows.bridge(),
  profileCookies: sessionMgr.profileCookies, profileOfTarget,
  focusWindow: showWindow, onScreen: () => screenThere, windowShown, yieldWindow: (at: number, port: number) => presence.yields(at, port), windowReturns: () => presence.returns(), publishGroup,
  publishHelp: (req: { tabId?: number }) => aux.publishHelp(req),
  publishWork: (ev: WorkEvent, lock: boolean) => aux.publishWork(ev, lock),
  publishApiEvent, publishTakeover: () => aux.publishWorkList(), settingsChanged,
  notify: (title: string, body: string, tabId?: number, helpId?: string) => aux.notify(title, body, tabId, helpId),
  ownerOf: (id: number) => tabs.get(id)?.owner, openerOf: (id: number) => tabs.get(id)?.opener, openedBy: (id: number) => [...tabs.values()].filter(tab => tab.opener === id).length,
  pool: poolBridge(networkPool),
  appMetrics: () => app.getAppMetrics(),
  deviceIdentity, reapplyIdentity, workers, dialogs: safetySurface.dialogs, files: tabDownloads, showFile: showInFolder,
  runtimeReady: (runtime: import('../browser/BrowserRuntime.js').BrowserRuntime) => { runtimeHandle = { runtime }; },
  activeShellTab: () => activeId || undefined, strip, openOwn, arrange, isWindowed: (id: number) => pageWindows.has(id),
  resetNetworkSessions: (mode: 'resume' | 'network_change') => sessionMgr.resetNetworkSessions(mode),
};
let runtimeHandle: { shutdown?(): Promise<void>; runtime: import('../browser/BrowserRuntime.js').BrowserRuntime } | undefined;
async function startRuntime(): Promise<void> {
  try {
    const { startInProcess } = await import('./inprocess.js');
    runtimeHandle = await startInProcess(config, app.getPath('userData'), (globalThis as any).agentShell, () => app.quit(), listener);
    const graphics = electronGraphics(runtimeHandle.runtime.audit, () => app.getGPUInfo('complete'));
    app.on('child-process-gone', (_event, details) => { void graphics.gone(details); });
    app.once('before-quit', graphics.close);
    safetySurface.attachRuntime(runtimeHandle.runtime);
    publishApiEvent({ type: 'status', data: { paused: runtimeHandle.runtime.isPaused(), degraded: runtimeHandle.runtime.isDegraded(), busy: runtimeHandle.runtime.busyCount() } });
    publishApiEvent({ type: 'ui-config', data: runtimeHandle.runtime.getUiConfigStore().get() });
    startOk();
  } catch (error) { startFailed(error); }
}

installAppLifecycleMonitor({
  getRuntime: () => runtimeHandle?.runtime, started,
  shutdownRuntime: () => runtimeHandle?.shutdown?.(),
  closeNetworkPool: () => networkPool.close(),
  releaseLock: () => userDataLock.release(),
  endIfItHangs: () => endIfItHangs(userDataLock.info),
  onDisconnecting: () => publishApiEvent({ type: 'disconnected', data: {} }),
});
