import { app, BrowserWindow, WebContentsView, nativeTheme, webContents } from 'electron';
import { existsSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import v8 from 'node:v8';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, fromRoot, acquireUserDataLock } from '../config.js';
import { listenDuringStartup } from '../http/startupListener.js';
import { UiConfigStore, type UiConfig } from '../core/uiConfig.js';
import { createTranslator } from '../i18n.js';
import { ExternalNavigation, externalTarget } from './external-protocol.js';
import { uiSession } from './uiSession.js';
import { reportShellTabEnd, setShellTargetResolver } from '../browser/TabEvents.js';
import { occlusionFeatures, titleBar, titleBarOverlay } from './macos.js';
import { DEFAULT_PROFILE, profileSettings, usesProxy } from '../profiles.js';
import type { WorkEvent } from '../browser/BrowserRuntime.js';
import type { ShellBridge } from './boot.js';
import type { ConsoleHumanHelp as HumanHelp } from '../core/ports.js';
import { PageWindows } from './pageWindows.js';
import { chromiumUserAgent } from './userAgent.js';
import type { PdfOptions } from '../browser/media/Pdf.js';
import { dismissToastCard } from './toastCard.js';
import { captureTab, printTabPdf } from './tabCapture.js';
import { desktopLogin } from './login/DesktopLogin.js';
import { shellTargets } from './shellTargets.js';
import { SessionProxyManager } from './sessionProxy.js';
import { normalizeOmniboxInput, setApplicationMenu, showPageContextMenu, showTabContextMenu, type HistoryStep, type MenuCallbacks } from './menus.js';
import { installAppLifecycleMonitor } from './lifecycleMonitor.js';
import { ShellAuxController } from './shellNotifications.js';
import { registerShellIpcHandlers, type ShellInsets } from './shellIpc.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(__dirname, '..', '..');
if (!existsSync(resolve('config', 'default.json')) && existsSync(join(appRoot, 'config', 'default.json'))) {
  process.chdir(appRoot);
}
if (process.platform === 'win32') app.setAppUserModelId(process.execPath);
process.env.WAYMARK_CONFIG ??= process.env.AGENT_BROWSER_CONFIG ?? './config/electron.json';
const config = loadConfig('desktop');
app.userAgentFallback = chromiumUserAgent(app.userAgentFallback, process.versions.chrome);
// The runtime owns the settings once it runs (startRuntime); until then this is what the file says.
let currentUiConfig: UiConfig = new UiConfigStore(fromRoot(config.settingsFile)).get();
const t = (key: string, values?: unknown[]) => createTranslator(config.uiLanguage).t(key, values);

type Owner = 'agent' | 'user';
type TabMetadata = Parameters<NonNullable<ShellBridge['publishGroup']>>[1];
interface TabState {
  view: WebContentsView; external: ExternalNavigation; owner: Owner; favicon?: string; loading: boolean;
  agent?: string; profile: string; mirrorPageId?: number; opener?: number; group?: TabMetadata;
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
const tabs = new Map<number, TabState>();

const sessionMgr = new SessionProxyManager({
  config,
  externalOfTab: id => tabs.get(id)?.external,
});

app.setPath('userData', fromRoot(config.browser.userDataDir));
const userDataLock = (() => {
  try { return acquireUserDataLock(fromRoot(config.browser.userDataDir), { role: 'control', port: config.server.port }); }
  catch (error) { console.error(`Waymark cannot start: ${(error as Error).message}`); app.exit(1); return undefined; }
})();
if (userDataLock) sessionMgr.install();
app.commandLine.appendSwitch('disable-features', occlusionFeatures(process.platform));
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');
if (config.browser.memory?.networkServiceInProcess !== false) app.commandLine.appendSwitch('enable-features', 'NetworkServiceInProcess2');
const inProcess = process.env.WAYMARK_INPROCESS === '1';
const listener = inProcess && userDataLock ? listenDuringStartup(config.server, error => { console.error(error); app.exit(1); }) : undefined;
if (inProcess && userDataLock) {
  rmSync(join(app.getPath('userData'), 'DevToolsActivePort'), { force: true });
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
const inputLocks = new Map<number, Map<string, number>>();
const workById = new Map<string, WorkEvent>();
const openHelps = new Map<string, HumanHelp & { tabId?: number }>();
let inputShield: WebContentsView | undefined;
let shieldTimer: ReturnType<typeof setTimeout> | undefined;
let shieldTab: number | undefined;
setShellTargetResolver(targetId => webContents.fromDevToolsTargetId(targetId)?.id);

let contentSize = { width: 1440, height: 920 };
const windowShown = () => Boolean(shell && !shell.isDestroyed() && shell.isVisible() && !shell.isMinimized());
const pageSize = () => ({ width: Math.max(320, contentSize.width - (panelOpen ? PANEL_WIDTH : 0)), height: contentSize.height - TOP });

function pageBounds(id: number) {
  const { width, height } = pageSize();
  const i = id === activeId ? pageInsets : noInsets;
  return { x: i.left, y: TOP + i.top, width: Math.max(1, width - i.left - i.right), height: Math.max(1, height - i.top - i.bottom) };
}

function layout(): void {
  if (windowShown()) {
    const [width, height] = shell.getContentSize();
    // A minimized or transiently collapsed window must not shrink pages to zero; automation keeps the last real size.
    if (width >= 200 && height >= TOP + 100) contentSize = { width, height };
  }
  // Every docked view tracks the window: hidden tabs keep the viewport agents act and screenshot in (40 views ≈ 0.6 ms).
  for (const [id, { view }] of tabs) if (!pageWindows.has(id)) view.setBounds(pageBounds(id));
  inputShield?.setBounds(pageBounds(activeId));
}

function refreshInputShield(): void {
  clearTimeout(shieldTimer);
  if (!inputShield || !shell || shell.isDestroyed()) return;
  const locks = inputLocks.get(activeId);
  const now = Date.now();
  if (locks) for (const [workId, until] of locks) if (until <= now) locks.delete(workId);
  const remaining = Math.max(0, ...locks?.values() ?? []) - now;
  const hasHelp = [...openHelps.values()].some(h => h.tabId === activeId);
  if (!hasHelp && !overlayOpen && config.taskSettings?.showWorking !== false && config.taskSettings?.lockInputWhileWorking !== false && remaining > 0) {
    if (shieldTab === undefined || shieldTab !== activeId) {
      shell.contentView.addChildView(inputShield);
      if (tabs.get(activeId)?.view.webContents.isFocused()) inputShield.webContents.focus();
    }
    shieldTab = activeId;
    shieldTimer = setTimeout(() => { refreshInputShield(); aux.publishWorkList(); }, remaining).unref();
  } else if (shieldTab !== undefined) {
    shell.contentView.removeChildView(inputShield);
    const focused = inputShield.webContents.isFocused();
    shieldTab = undefined;
    if (focused && !overlayOpen) tabs.get(activeId)?.view.webContents.focus();
  }
}

const capture = (targetId: string, params: Record<string, unknown>) => captureTab(app.getPath('userData'), targetId, params);
const windowState = () => ({ shown: windowShown(), ...pageSize() });

function syncTabCache(state: TabState): void {
  const contents = state.view.webContents;
  if (contents.isDestroyed()) return;
  state.cachedUrl = contents.getURL();
  state.cachedTitle = contents.getTitle();
  state.canGoBack = contents.navigationHistory.canGoBack();
  state.canGoForward = contents.navigationHistory.canGoForward();
  state.zoom = Math.round(contents.getZoomFactor() * 100);
}

function summary(id: number, state: TabState) {
  syncTabCache(state);
  const url = state.cachedUrl;
  return {
    id, url, owner: state.owner, agent: state.agent, favicon: state.favicon, loading: state.loading, active: id === activeId, error: null, ...state.group,
    title: !url || url.startsWith('about:blank') ? t("新标签页") : state.cachedTitle || (url.startsWith(HOME_URL) ? t("新标签页") : url),
    canGoBack: state.canGoBack, canGoForward: state.canGoForward,
    isHome: url.startsWith(HOME_URL), zoom: state.zoom,
    ...(state.profile !== DEFAULT_PROFILE ? { profile: state.profile, profileLabel: profileSettings(config).profiles.get(state.profile)?.label ?? state.profile, profileColor: profileSettings(config).profiles.get(state.profile)?.color } : {})
  };
}

const listTabs = () => [...tabs.entries()].filter(([id]) => !pageWindows.has(id)).map(([id, state]) => summary(id, state));
function replaceTabOrder(entries: [number, TabState][]): void { tabs.clear(); for (const [id, state] of entries) tabs.set(id, state); }

let publishTimer: NodeJS.Timeout | undefined;
function flushPublish(): void {
  if (publishTimer) { clearTimeout(publishTimer); publishTimer = undefined; }
  if (!shell || shell.isDestroyed()) return;
  shell.webContents.send('tabs:changed', listTabs());
  const current = tabs.get(activeId);
  shell.setTitle(current ? `${summary(activeId, current).title} - Waymark` : 'Waymark');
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
  else state.view.setBounds(pageBounds(id));
  if (visibleId && visibleId !== id && !pageWindows.has(visibleId)) tabs.get(visibleId)?.view.setVisible(false);
  if (!overlayOpen) {
    state.view.setVisible(true);
    visibleId = id;
    state.view.webContents.focus();
  } else {
    state.view.setVisible(false);
    visibleId = 0;
  }
  refreshInputShield();
  publish();
}

function selectByUser(id: number): void {
  const tab = tabs.get(id);
  if (!tab) return;
  if (tab.mirrorPageId === undefined) runtimeHandle?.runtime.markUserTab(id, false, !pageWindows.has(id));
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
  shell: () => shell, activeId: () => activeId, panelOpen: () => panelOpen, overlayOpen: () => overlayOpen,
  tabs: () => tabs, runtime: () => runtimeHandle?.runtime,
  inputLocks, workById, openHelps,
  activate, selectByUser, closeByUser,
  createUserTab: (token, url) => createTab(token, url, 'user'),
  historyByUser, zoom, setPanel,
  toggleDevTools: () => tabs.get(activeId)?.view.webContents.toggleDevTools(),
  refreshInputShield, apiPost: (path, body) => api('POST', path, body ?? {}),
});

const menuCallbacks: MenuCallbacks = {
  shell: () => shell, homeUrl: HOME_URL, t,
  tabIds: () => [...tabs.keys()],
  tabProfile: id => tabs.get(id)?.profile,
  tabUrl: id => tabs.get(id)?.cachedUrl,
  createUserTab: (token, url, bg = false, profile = DEFAULT_PROFILE) => createTab(token, url, 'user', bg, profile),
  history: (id, action) => history(id, action),
  closeByUser,
};

function attachTabEvents(id: number, state: TabState, owner: Owner): void {
  const contents = state.view.webContents;
  contents.on('input-event', (_event, input) => state.external.input(input.type));
  contents.on('will-frame-navigate', event => state.external.navigation(event.url, false));
  contents.on('will-redirect', event => state.external.navigation(event.url, false));
  contents.on('page-title-updated', event => { event.preventDefault(); syncTabCache(state); publish(); });
  contents.on('page-favicon-updated', (_event, icons) => { state.favicon = icons[0]; publish(); });
  contents.on('did-start-loading', () => { state.loading = true; syncTabCache(state); publish(); });
  contents.on('did-stop-loading', () => { state.loading = false; syncTabCache(state); publish(); });
  contents.on('did-navigate', () => { state.favicon = undefined; syncTabCache(state); if (id === activeId) syncPanelForTab(); publish(); });
  contents.on('did-navigate-in-page', () => { syncTabCache(state); publish(); });
  contents.on('zoom-changed', (_event, direction) => zoom(id, direction === 'in' ? 1 : -1));
  contents.on('before-input-event', (event, input) => {
    if (!pageWindows.has(id)) { if (aux.shortcut(input)) event.preventDefault(); return; }
    if (input.type === 'keyDown' && (input.control || input.meta) && input.key.toLowerCase() === 'w') { event.preventDefault(); closeByUser(id); }
  });
  contents.on('context-menu', (_event, params) => showPageContextMenu(id, contents, params, menuCallbacks));
  contents.on('render-process-gone', (_event, details) => { if (details.reason !== 'clean-exit') reportShellTabEnd(id, 'crash'); });
  contents.on('destroyed', () => {
    if (!tabs.delete(id)) return;
      if (visibleId === id) visibleId = 0;
    pageWindows.detach(id, state.view);
    reportShellTabEnd(id, 'page');
    if (activeId === id) selectMainTab();
    else publish();
  });
  contents.setWindowOpenHandler(({ url: target, disposition }) => {
    if (externalTarget(target)) return { action: 'deny' };
    // A popup of a tab nobody looks at stays in the background; in the tab on screen a link opens where the click asked.
    const hidden = owner === 'agent' && id !== activeId && Boolean(activeId) && currentUiConfig.focusPolicy !== 'follow-agent';
    const bg = hidden || disposition === 'background-tab';
    tabs.get(createTab(randomUUID(), target, owner, bg, state.profile))!.opener = id;
    return { action: 'deny' };
  });
}

function createTab(token: string, url = 'about:blank', owner: Owner = 'agent', background = false, profile = DEFAULT_PROFILE): number {
  const store = sessionMgr.profileSession(profile);
  const view = new WebContentsView({ webPreferences: { session: store.session, sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false, backgroundThrottling: false, focusOnNavigation: owner !== 'agent' } });
  const contents = view.webContents;
  const id = contents.id;
  const state: TabState = {
    view, external: new ExternalNavigation(), owner, loading: true, profile,
    cachedUrl: url, cachedTitle: '', canGoBack: false, canGoForward: false, zoom: 100,
  };
  if (usesProxy(config, profile)) contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
  tabs.set(id, state);
  shell.contentView.addChildView(view);
  view.setVisible(false);
  const { width, height } = pageSize();
  view.setBounds({ x: 0, y: TOP, width: Math.max(1, width), height: Math.max(1, height) });
  // A never-shown native view ignores setBounds (0×0 viewport, clicks land nowhere); one show/hide tick sizes it without painting (#21).
  if (background && activeId) {
    view.setVisible(true); view.setVisible(false);
    if (!windowShown()) unsized.add(id);
  }
  attachTabEvents(id, state, owner);
  void store.ready
    .then(() => loadDirect(state, url === 'about:blank' ? `about:blank#${token}` : url))
    .catch(() => undefined);
  if (!background || !activeId) activate(id);
  else publish();
  return id;
}

async function createAgentTab(token: string, profile = DEFAULT_PROFILE): Promise<number> {
  await sessionMgr.profileSession(profile).ready;
  return createTab(token, 'about:blank', 'agent', Boolean(activeId && currentUiConfig.focusPolicy !== 'follow-agent'), profile);
}

async function createMirrorTab(pageId: number, profile = DEFAULT_PROFILE): Promise<number> {
  await sessionMgr.profileSession(DEFAULT_PROFILE).ready;
  const id = createTab(randomUUID(), `${API}/copilot/${pageId}?waymark-mirror=1`, 'agent', Boolean(activeId && currentUiConfig.focusPolicy !== 'follow-agent'), DEFAULT_PROFILE);
  const state = tabs.get(id);
  if (state) { state.profile = profile; state.mirrorPageId = pageId; publish(); }
  return id;
}

async function loadDirect(state: TabState, url: string): Promise<void> {
  state.external.navigation(url, true);
  state.cachedUrl = url;
  await state.view.webContents.loadURL(url);
  syncTabCache(state);
}

async function openDirectExternal(tab: number | string, url: string): Promise<void> {
  const id = typeof tab === 'number' ? tab : webContents.fromDevToolsTargetId(tab)?.id;
  const state = id && tabs.get(id);
  if (!state || !externalTarget(url)) throw new Error('Invalid external navigation');
  try { await loadDirect(state, url); } catch (error) {
    const code = (error as { code?: string }).code;
    if (code !== 'ERR_ABORTED' && code !== 'ERR_FAILED') throw error;
  }
}

function navigate(id: number, url: string): void {
  const state = tabs.get(id);
  if (state && url.trim()) void sessionMgr.profileSession(state.profile).ready.then(() => loadDirect(state, normalizeOmniboxInput(url))).catch(() => undefined);
}

function history(id: number, action: HistoryStep): void {
  const contents = tabs.get(id)?.view.webContents;
  if (!contents) return;
  if (action === 'back' && contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
  else if (action === 'forward' && contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
  else if (action === 'reload') contents.reload();
  else if (action === 'stop') contents.stop();
  else if (action === 'home') void contents.loadURL(HOME_URL).catch(() => undefined);
}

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

async function api(method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
  if (!path.startsWith('/api/')) throw new Error('Only local cockpit APIs are reachable from the shell');
  const response = await fetch(API + path, { method, headers: body === undefined ? undefined : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(8000) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error((data as { error?: string }).error || `HTTP ${response.status}`);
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

const { profileOfTarget, boundTab } = shellTargets(tabs, sessionMgr);

app.whenReady().then(async () => {
  await sessionMgr.resolveSystemProxy();
  await sessionMgr.profileSession(DEFAULT_PROFILE).ready;
  setApplicationMenu(process.platform, t);
  nativeTheme.themeSource = config.taskSettings?.theme ?? 'system';
  if (process.platform === 'darwin') app.setAboutPanelOptions({ applicationName: 'Waymark', applicationVersion: app.getVersion() });
  const dark = nativeTheme.shouldUseDarkColors;
  shell = new BrowserWindow({
    width: 1440, height: 920, minWidth: 900, minHeight: 600,
    title: 'Waymark', backgroundColor: dark ? '#1b1c22' : '#e9ebf2', show: false,
    ...titleBar(process.platform, dark),
    webPreferences: { preload: join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, session: uiSession() }
  });
  nativeTheme.on('updated', () => {
    const overlay = titleBarOverlay(process.platform, nativeTheme.shouldUseDarkColors);
    if (overlay) shell.setTitleBarOverlay(overlay);
  });
  const onLayout = () => layout();
  // Background tabs born while minimized got no native size; size them once the window is back.
  const onReveal = () => {
    layout();
    for (const id of unsized) { const view = tabs.get(id)?.view; if (view && id !== activeId && !pageWindows.has(id)) { view.setVisible(true); view.setVisible(false); } }
    unsized.clear();
  };
  shell.on('resize', onLayout); shell.on('restore', onReveal); shell.on('show', onReveal);
  shell.on('maximize', onLayout); shell.on('unmaximize', onLayout);
  shell.on('focus', () => { flushPublish(); shell.webContents.send('window:focused', { concurrentTabs: tabs.size, ts: Date.now() }); });
  shell.on('closed', () => { for (const id of pageWindows.ids()) closeByUser(id); });
  shell.once('ready-to-show', () => {
    if (process.env.WAYMARK_ROLLOUT_BACKGROUND === '1') shell.showInactive();
    else {
      if (shell.isMinimized()) shell.restore();
      shell.show();
      if (process.platform === 'darwin') app.focus({ steal: true });
      shell.focus();
    }
    layout();
  });
  void shell.loadFile(join(__dirname, 'shell', 'index.html'), { query: { 'agent-shell': '1', lang: config.uiLanguage || 'en', platform: process.platform } });
  shell.webContents.on('did-finish-load', () => { publish(); aux.publishWorkList(); aux.publishHelpList(); });
  if (inProcess) {
    inputShield = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, session: uiSession() } });
    inputShield.setBackgroundColor('#00000000');
    inputShield.webContents.on('before-input-event', (event, input) => {
      if ((input.control || input.meta) && input.shift && /^[ah]$/i.test(input.key)) aux.shortcut(input);
      event.preventDefault();
    });
    inputShield.webContents.on('before-mouse-event', event => event.preventDefault());
    const shieldReady = inputShield.webContents.loadURL('data:text/html,%3Ctitle%3EWaymark%20input%20shield%3C%2Ftitle%3E#waymark-input-shield=1').catch(() => undefined);
    shell.once('closed', () => { clearTimeout(shieldTimer); if (!inputShield?.webContents.isDestroyed()) inputShield?.webContents.close(); });
    shell.webContents.once('did-finish-load', () => { void shieldReady.then(startRuntime); });
  }
  shell.webContents.on('before-input-event', (event, input) => { if (aux.shortcut(input)) event.preventDefault(); });
});

registerShellIpcHandlers({
  apiBase: API, homeUrl: HOME_URL, appVersion: () => app.getVersion(),
  tabs, listTabs, activeId: () => activeId, visibleId: () => visibleId,
  setVisibleId: id => { visibleId = id; },
  hideView: id => { if (!pageWindows.has(id)) tabs.get(id)?.view.setVisible(false); },
  focusShell: () => { if (shell && !shell.isDestroyed()) shell.webContents.focus(); },
  setPageInsets: next => { pageInsets = next; layout(); },
  setOverlayOpen: open => { overlayOpen = open; },
  getPanel: () => panelOpen, setPanel,
  createUserTab: (token, url) => createTab(token, url, 'user'),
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
}

const printPdf = (targetId: string, options: PdfOptions) => printTabPdf(targetId, options, id => tabs.has(id));

(globalThis as any).agentShell = {
  ...(inProcess && userDataLock ? desktopLogin({
    config, shell: () => shell?.webContents, active: () => activeId,
    tab: id => boundTab(id, (page, shell) => runtimeHandle?.runtime.loginMirror(page, shell))
  }) : {}),
  createTab, createAgentTab, createMirrorTab, activate, close, navigate, openDirectExternal, setOwner, setAgent,
  openWindow: (kind: 'agents' | 'insights', query?: string) => aux.openWindow(kind, query),
  reconfigureProfile: (name: string) => sessionMgr.reconfigure(name),
  netFetch: sessionMgr.netFetch, netFetchFor: sessionMgr.netFetchFor, windowState, capture, printPdf,
  windowList: () => pageWindows.list(), windowAttach: (id: number, page: number) => pageWindows.attach(id, page),
  profileCookies: sessionMgr.profileCookies, profileOfTarget,
  focusWindow: () => aux.focusWindow(), publishGroup,
  publishHelp: (req: { tabId?: number }) => aux.publishHelp(req),
  publishWork: (ev: WorkEvent, lock: boolean) => aux.publishWork(ev, lock),
  publishApiEvent, publishTakeover: () => aux.publishWorkList(), settingsChanged,
  notify: (title: string, body: string, tabId?: number, helpId?: string) => aux.notify(title, body, tabId, helpId),
  ownerOf: (id: number) => tabs.get(id)?.owner, openerOf: (id: number) => tabs.get(id)?.opener,
  appMetrics: () => app.getAppMetrics(),
  activeShellTab: () => activeId || undefined, isWindowed: (id: number) => pageWindows.has(id),
  resetNetworkSessions: (mode: 'resume' | 'network_change') => sessionMgr.resetNetworkSessions(mode),
};
let runtimeHandle: { shutdown(): Promise<void>; runtime: import('../browser/BrowserRuntime.js').BrowserRuntime } | undefined;
async function startRuntime(): Promise<void> {
  try {
    const { startInProcess } = await import('./inprocess.js');
    runtimeHandle = await startInProcess(config, app.getPath('userData'), (globalThis as any).agentShell, () => app.quit(), listener);
    publishApiEvent({ type: 'status', data: { paused: runtimeHandle.runtime.isPaused(), degraded: runtimeHandle.runtime.isDegraded(), busy: runtimeHandle.runtime.busyCount() } });
    publishApiEvent({ type: 'ui-config', data: runtimeHandle.runtime.getUiConfigStore().get() });
  } catch (error) {
    console.error('Waymark runtime failed to start:', error);
    app.exit(1);
  }
}

installAppLifecycleMonitor({
  getRuntime: () => runtimeHandle?.runtime,
  shutdownRuntime: () => runtimeHandle?.shutdown(),
  releaseLock: () => userDataLock?.release(),
  onDisconnecting: () => publishApiEvent({ type: 'disconnected', data: {} }),
});
