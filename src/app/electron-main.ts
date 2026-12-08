import { app, BrowserWindow, WebContentsView, ipcMain, Menu, Notification, clipboard, nativeTheme, session, webContents, type WebContents, type Input, type MenuItemConstructorOptions, type Session, type Cookie } from 'electron';
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { setTimeout as schedule } from 'node:timers';
import v8 from 'node:v8';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, fromRoot } from '../config.js';
import { createTranslator } from '../i18n.js';
import { ExternalNavigation, externalTarget } from './external-protocol.js';
import { cookieUrl, noteCookieRestore, restorable, toPlaywright, type CookieRecord, type SessionCookieFile } from '../browser/Cookies.js';
import { reportShellTabEnd, setShellTargetResolver } from '../browser/TabEvents.js';
import { sessionFetch } from './netFetch.js';
import { applicationMenu, historyShortcut, occlusionFeatures, titleBar, titleBarOverlay } from './macos.js';
import { DEFAULT_PROFILE, needsProxyLogin, pacUrl, profileDir, profileSettings, proxyCredentials, proxyPlan, usesProxy } from '../profiles.js';
import type { WorkEvent } from '../browser/BrowserRuntime.js';
import type { ShellBridge } from './boot.js';
import type { HumanHelp } from '../web/consoleApi.js';
import { PageWindows } from './pageWindows.js';
import type { PdfOptions } from '../browser/media/Pdf.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

process.env.WAYMARK_CONFIG ??= process.env.AGENT_BROWSER_CONFIG ?? './config/electron.json';
const config = loadConfig('desktop');
const t = (key: string, values?: unknown[]) => createTranslator(config.uiLanguage).t(key, values);
app.setPath('userData', fromRoot(config.browser.userDataDir));
// An occluded, covered or locked window must not demote its pages to hidden: a hidden page reports
// visibilityState=hidden, pauses requestAnimationFrame and withholds rAF-aligned mousemove events while clicks and keys
// still arrive. Agents keep working while the user is in other windows, so pages stay rendered as visible.
app.commandLine.appendSwitch('disable-features', occlusionFeatures(process.platform));
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
// Once a DevTools client drives the pages Chromium reports navigator.webdriver=true, which sites read as a bot:
// Google sign-in answers "This browser or app may not be secure" (issue #2). Pages here are shared with people and
// keep the value a normal browser reports.
app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');
// The network service runs as a thread of the browser process instead of a process of its own (about 13-20 MB less,
// no effect on page loads). browser.memory.networkServiceInProcess: false restores the separate process.
if (config.browser.memory?.networkServiceInProcess !== false) app.commandLine.appendSwitch('enable-features', 'NetworkServiceInProcess2');
// Production runs the agent runtime in this process (see inprocess.ts), reaching the tabs over a loopback DevTools
// endpoint on a random port. Tests start Electron through Playwright instead and leave this off.
const inProcess = process.env.WAYMARK_INPROCESS === '1';
if (inProcess) {
  // This process now holds the agent runtime. V8 sizes its young generation for throughput servers (tens of MB of
  // semi-space); our heap churn is small request/response objects, so a 2 MB semi-space only means more, still
  // sub-millisecond, scavenges. Web pages run in renderer processes and keep their defaults.
  v8.setFlagsFromString(`--max-semi-space-size=${Number(process.env.WAYMARK_SEMI_SPACE_MB ?? 2)}`);
  app.commandLine.appendSwitch('remote-debugging-port', '0');
  app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1');
}

const API = `http://${config.server.host}:${config.server.port}`;
const HOME_URL = `${API}/home`;
const TOP = 84;
const PANEL_WIDTH = 380;

type Owner = 'agent' | 'user';
type TabMetadata = Parameters<NonNullable<ShellBridge['publishGroup']>>[1];
interface TabState { view: WebContentsView; external: ExternalNavigation; owner: Owner; favicon?: string; loading: boolean; agent?: string; profile: string; group?: TabMetadata }
type Insets = Record<'top' | 'right' | 'bottom' | 'left', number>;
const noInsets: Insets = { top: 0, right: 0, bottom: 0, left: 0 };
let pageInsets = noInsets;
let overlayOpen = false;
let overlayVersion = 0;

let shell: BrowserWindow;
let activeId = 0;
let panelOpen = true;
const tabs = new Map<number, TabState>();
const pageWindows = new PageWindows(() => shell, id => tabs.get(id)?.view, id => {
  if (activeId === id) selectMainTab();
  else publish();
}, id => closeByUser(id));
const inputLocks = new Map<number, Map<string, number>>();
const workById = new Map<string, WorkEvent>();
const openHelps = new Map<string, HumanHelp & { tabId?: number }>();
let inputShield: WebContentsView | undefined;
let shieldTimer: ReturnType<typeof setTimeout> | undefined;
let shieldTab: number | undefined;
const notices = new Set<Notification>();
// The runtime (same process, see inprocess.ts) maps its tabs to ours by DevTools target id, so it can tell an agent
// whether the user, the page or a crash ended a tab (browser/TabEvents.ts).
setShellTargetResolver(targetId => webContents.fromDevToolsTargetId(targetId)?.id);

// The page area of the last real window size; until the window has had one (it may start minimized, or stay minimized
// on a locked machine), the size the window opens with.
let contentSize = { width: 1440, height: 920 };

function windowShown(): boolean {
  return !!shell && !shell.isDestroyed() && shell.isVisible() && !shell.isMinimized();
}

function pageSize(): { width: number; height: number } {
  return { width: Math.max(320, contentSize.width - (panelOpen ? PANEL_WIDTH : 0)), height: contentSize.height - TOP };
}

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
  for (const [id, { view }] of tabs) if (!pageWindows.has(id)) view.setBounds(pageBounds(id));
  inputShield?.setBounds(pageBounds(activeId));
}

// CDP input also reaches Electron's before-input/before-mouse events. A transparent sibling
// receives physical input while CDP keeps addressing the underlying tab directly.
function refreshInputShield(): void {
  clearTimeout(shieldTimer);
  if (!inputShield || !shell || shell.isDestroyed()) return;
  const locks = inputLocks.get(activeId);
  const now = Date.now();
  if (locks) for (const [workId, until] of locks) if (until <= now) locks.delete(workId);
  const remaining = Math.max(0, ...locks?.values() ?? []) - now;
  if (!overlayOpen && config.taskSettings?.showWorking !== false && config.taskSettings?.lockInputWhileWorking !== false && remaining > 0) {
    if (shieldTab === undefined || shieldTab !== activeId) {
      shell.contentView.addChildView(inputShield);
      inputShield.webContents.focus();
    }
    shieldTab = activeId;
    shieldTimer = setTimeout(() => { refreshInputShield(); publishWorkList(); }, remaining).unref();
  } else if (shieldTab !== undefined) {
    shell.contentView.removeChildView(inputShield);
    const focused = inputShield.webContents.isFocused();
    shieldTab = undefined;
    if (focused && !overlayOpen) tabs.get(activeId)?.view.webContents.focus();
  }
}

/**
 * A screenshot of a tab while the window is out of sight, over a WebSocket of its own to the tab's DevTools endpoint.
 * Chromium draws no frames for a minimized window, and a capture made from inside this process waits for one (made from
 * another process it is answered); when none comes the agent is told to use snapshot or read, which need no frames.
 */
async function capture(targetId: string, params: Record<string, unknown>): Promise<string> {
  const [port] = readFileSync(join(app.getPath('userData'), 'DevToolsActivePort'), 'utf8').split(/\r?\n/);
  const socket = new WebSocket(`ws://127.0.0.1:${port}/devtools/page/${targetId}`);
  try {
    await new Promise<void>((resolve, reject) => { socket.onopen = () => resolve(); socket.onerror = () => reject(new Error('The tab\'s DevTools endpoint did not answer')); });
    return await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Screenshots need the Waymark window on screen; it is minimized or the screen is locked. snapshot and read work without it.')), 8000);
      socket.onmessage = event => {
        const message = JSON.parse(String(event.data)) as { id?: number; result?: { data: string }; error?: { message: string } };
        if (message.id !== 1) return;
        clearTimeout(timer);
        if (message.result) resolve(message.result.data); else reject(new Error(message.error?.message ?? 'The screenshot failed'));
      };
      socket.send(JSON.stringify({ id: 1, method: 'Page.captureScreenshot', params }));
    });
  } finally { socket.close(); }
}

/** Whether pages are on screen, and their size when they are (the runtime sizes pages that load while they are not). */
function windowState(): { shown: boolean; width: number; height: number } {
  return { shown: windowShown(), ...pageSize() };
}

function summary(id: number, state: TabState) {
  const contents = state.view.webContents;
  const url = contents.getURL();
  return {
    id, url, owner: state.owner, agent: state.agent, favicon: state.favicon, loading: state.loading, active: id === activeId, error: null, ...state.group,
    title: !url || url.startsWith('about:blank') ? t("新标签页") : contents.getTitle() || (url.startsWith(HOME_URL) ? t("新标签页") : url),
    canGoBack: contents.navigationHistory.canGoBack(), canGoForward: contents.navigationHistory.canGoForward(),
    isHome: url.startsWith(HOME_URL), zoom: Math.round(contents.getZoomFactor() * 100),
    // The tab strip marks tabs of a named profile; default tabs look as they always did.
    ...(state.profile !== DEFAULT_PROFILE ? { profile: state.profile, profileLabel: profileSettings(config).profiles.get(state.profile)?.label ?? state.profile, profileColor: profileSettings(config).profiles.get(state.profile)?.color } : {})
  };
}

function listTabs() { return [...tabs.entries()].filter(([id]) => !pageWindows.has(id)).map(([id, state]) => summary(id, state)); }

function replaceTabOrder(entries: [number, TabState][]): void {
  tabs.clear();
  for (const [id, state] of entries) tabs.set(id, state);
}

let publishTimer: NodeJS.Timeout | undefined;
function publish(): void {
  if (publishTimer) return;
  publishTimer = setTimeout(() => {
    publishTimer = undefined;
    if (!shell || shell.isDestroyed()) return;
    shell.webContents.send('tabs:changed', listTabs());
    const current = tabs.get(activeId);
    shell.setTitle(current ? `${summary(activeId, current).title} - Waymark` : 'Waymark');
  }, 30);
}

function activate(id: number): void {
  const state = tabs.get(id);
  if (!state) return;
  if (pageWindows.focus(id)) return;
  activeId = id;
  layout();
  for (const [otherId, other] of tabs) if (!pageWindows.has(otherId)) other.view.setVisible(otherId === id && !overlayOpen);
  if (!overlayOpen) state.view.webContents.focus();
  refreshInputShield();
  publish();
}

function selectMainTab(preferred?: number) {
  if (shell.isDestroyed()) return;
  const id = preferred !== undefined && tabs.has(preferred) && !pageWindows.has(preferred)
    ? preferred : [...tabs.keys()].filter(id => !pageWindows.has(id)).at(-1);
  if (id) activate(id);
  else { activeId = 0; pageInsets = noInsets; refreshInputShield(); publish(); }
}

function close(id: number): void {
  const state = tabs.get(id);
  if (!state) return;
  const order = [...tabs.keys()].filter(id => !pageWindows.has(id));
  const index = order.indexOf(id);
  tabs.delete(id);
  inputLocks.delete(id);
  for (const [key, work] of workById) if (work.tabId === id) workById.delete(key);
  if (!pageWindows.detach(id, state.view) && !shell.isDestroyed()) shell.contentView.removeChildView(state.view);
  state.view.webContents.close();
  const next = activeId === id ? order[index + 1] ?? order[index - 1] ?? 0 : activeId;
  selectMainTab(next);
  publishWorkList();
}

/** A close the user asked for (tab strip, Ctrl+W, tab menu): said before the tab goes, so the runtime can pass it on. */
function closeByUser(id: number): void {
  if (tabs.has(id)) reportShellTabEnd(id, 'user');
  close(id);
}

function normalize(input: string): string {
  const value = input.trim();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) return value;
  if (/^(localhost|\d{1,3}(\.\d{1,3}){3})(:\d+)?(\/|$)/.test(value)) return `http://${value}`;
  if (!/\s/.test(value) && /^[^\s/]+\.[a-z]{2,}(:\d+)?(\/.*)?$/i.test(value)) return `https://${value}`;
  return `https://www.bing.com/search?q=${encodeURIComponent(value)}`;
}

function createTab(token: string, url = 'about:blank', owner: Owner = 'agent', background = false, profile = DEFAULT_PROFILE): number {
  // The tab lives in its profile's session for good: cookies, storage, cache and proxy are that profile's.
  const store = profileSession(profile);
  const view = new WebContentsView({ webPreferences: { session: store.session, sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false, backgroundThrottling: false } });
  const contents = view.webContents;
  const id = contents.id;
  const state: TabState = { view, external: new ExternalNavigation(), owner, loading: true, profile };
  // Behind a proxy, WebRTC would still reach peers over UDP from the machine's own address, giving it away; keep it
  // to the proxied path (no UDP unless a proxy supports it).
  if (usesProxy(config, profile)) contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
  tabs.set(id, state);
  shell.contentView.addChildView(view);
  view.setVisible(false);
  layout();
  contents.on('input-event', (_event, input) => state.external.input(input.type));
  contents.on('will-frame-navigate', event => state.external.navigation(event.url, false));
  contents.on('will-redirect', event => state.external.navigation(event.url, false));
  contents.on('page-title-updated', event => { event.preventDefault(); publish(); });
  contents.on('page-favicon-updated', (_event, icons) => { state.favicon = icons[0]; publish(); });
  contents.on('did-start-loading', () => { state.loading = true; publish(); });
  contents.on('did-stop-loading', () => { state.loading = false; publish(); });
  contents.on('did-navigate', () => { state.favicon = undefined; publish(); });
  contents.on('did-navigate-in-page', publish);
  contents.on('zoom-changed', (_event, direction) => zoom(id, direction === 'in' ? 1 : -1));
  contents.on('before-input-event', (event, input) => {
    if (!pageWindows.has(id)) { if (shortcut(input)) event.preventDefault(); return; }
    if (input.type === 'keyDown' && (input.control || input.meta) && input.key.toLowerCase() === 'w') {
      event.preventDefault();
      closeByUser(id);
    }
  });
  contents.on('context-menu', (_event, params) => pageMenu(id, contents, params));
  contents.on('render-process-gone', (_event, details) => { if (details.reason !== 'clean-exit') reportShellTabEnd(id, 'crash'); });
  // A tab that ends without close() was closed by its own page (window.close) or torn down by Electron.
  contents.on('destroyed', () => {
    if (!tabs.delete(id)) return;
    pageWindows.detach(id, view);
    reportShellTabEnd(id, 'page');
    if (activeId === id) selectMainTab();
    else publish();
  });
  contents.setWindowOpenHandler(({ url: target, disposition }) => {
    if (externalTarget(target)) return { action: 'deny' };
    // A link or window.open of a profile's tab opens in the same profile: elsewhere it would be another account.
    createTab(randomUUID(), target, owner, disposition === 'background-tab', state.profile);
    return { action: 'deny' };
  });
  // The session is ready (proxy set, session cookies restored) before the tab's first request.
  void store.ready.then(() => loadDirect(state, url === 'about:blank' ? `about:blank#${token}` : url)).catch(() => undefined);
  if (!background || !activeId) activate(id); else publish();
  return id;
}

async function loadDirect(state: TabState, url: string): Promise<void> {
  state.external.navigation(url, true);
  await state.view.webContents.loadURL(url);
}

async function openDirectExternal(tab: number | string, url: string): Promise<void> {
  const id = typeof tab === 'number' ? tab : webContents.fromDevToolsTargetId(tab)?.id;
  const state = id && tabs.get(id);
  if (!state || !externalTarget(url)) throw new Error('Invalid external navigation');
  try { await loadDirect(state, url); } catch (error) {
    // An external handoff has no document to commit, including when permission is denied.
    const code = (error as { code?: string }).code;
    if (code !== 'ERR_ABORTED' && code !== 'ERR_FAILED') throw error;
  }
}

function navigate(id: number, url: string): void {
  const state = tabs.get(id);
  if (state && url.trim()) void loadDirect(state, normalize(url)).catch(() => undefined);
}

function history(id: number, action: 'back' | 'forward' | 'reload' | 'stop' | 'home'): void {
  const contents = tabs.get(id)?.view.webContents;
  if (!contents) return;
  if (action === 'back' && contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
  else if (action === 'forward' && contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
  else if (action === 'reload') contents.reload();
  else if (action === 'stop') contents.stop();
  else if (action === 'home') void contents.loadURL(HOME_URL).catch(() => undefined);
}

function zoom(id: number, step: number): void {
  const contents = tabs.get(id)?.view.webContents;
  if (!contents) return;
  const levels = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];
  const current = contents.getZoomFactor();
  const index = levels.findIndex(level => level >= current - 0.001);
  contents.setZoomFactor(step === 0 ? 1 : levels[Math.min(levels.length - 1, Math.max(0, (index < 0 ? 5 : index) + step))]);
  publish();
}

function setPanel(open: boolean): void {
  panelOpen = open;
  layout();
  if (shell && !shell.isDestroyed()) shell.webContents.send('panel:changed', panelOpen);
}

function shellCommand(command: string): void { if (shell && !shell.isDestroyed()) shell.webContents.send('shell:command', command); }

function shortcut(input: Input): boolean {
  if (input.type !== 'keyDown') return false;
  const ctrl = input.control || input.meta;
  const key = input.key.toLowerCase();
  const order = [...tabs.keys()];
  if (ctrl && input.shift && key === 'a') { shellCommand('all-tabs'); return true; }
  if (ctrl && input.shift && key === 'h') { shellCommand('open-console'); return true; }
  if (ctrl && key === 't') { createTab(randomUUID(), HOME_URL, 'user'); shellCommand('focus-address'); return true; }
  if (ctrl && key === 'w') { if (activeId) closeByUser(activeId); return true; }
  if (ctrl && key === 'l' || input.key === 'F6') { shellCommand('focus-address'); return true; }
  if (ctrl && key === 'r' || input.key === 'F5') { history(activeId, 'reload'); return true; }
  const step = historyShortcut(input, process.platform);
  if (step) { history(activeId, step); return true; }
  if (ctrl && input.key === 'Tab') {
    const index = order.indexOf(activeId);
    if (order.length) activate(order[(index + (input.shift ? -1 : 1) + order.length) % order.length]);
    return true;
  }
  if (ctrl && /^[1-9]$/.test(key)) { const target = key === '9' ? order.at(-1) : order[Number(key) - 1]; if (target) activate(target); return true; }
  if (ctrl && (key === '=' || key === '+')) { zoom(activeId, 1); return true; }
  if (ctrl && key === '-') { zoom(activeId, -1); return true; }
  if (ctrl && key === '0') { zoom(activeId, 0); return true; }
  if (ctrl && input.shift && key === 'b' || input.key === 'F1') { setPanel(!panelOpen); return true; }
  if (ctrl && input.shift && key === 'm') { openWindow('agents'); return true; }
  if (ctrl && input.shift && key === 'd') { openWindow('insights'); return true; }
  if (input.key === 'F12' || ctrl && input.shift && key === 'i') { tabs.get(activeId)?.view.webContents.toggleDevTools(); return true; }
  return false;
}

function pageMenu(id: number, contents: WebContents, params: Electron.ContextMenuParams): void {
  const items: MenuItemConstructorOptions[] = [];
  if (params.linkURL) {
    items.push(
      { label: t("在新标签页中打开链接"), click: () => createTab(randomUUID(), params.linkURL, 'user', true, tabs.get(id)?.profile) },
      { label: t("复制链接地址"), click: () => clipboard.writeText(params.linkURL) },
      { type: 'separator' }
    );
  }
  if (params.mediaType === 'image' && params.srcURL) {
    items.push(
      { label: t("在新标签页中打开图片"), click: () => createTab(randomUUID(), params.srcURL, 'user', true, tabs.get(id)?.profile) },
      { label: t("复制图片地址"), click: () => clipboard.writeText(params.srcURL) },
      { type: 'separator' }
    );
  }
  if (params.isEditable) {
    items.push({ label: t("剪切"), role: 'cut', enabled: params.editFlags.canCut }, { label: t("复制"), role: 'copy', enabled: params.editFlags.canCopy },
      { label: t("粘贴"), role: 'paste', enabled: params.editFlags.canPaste }, { label: t("全选"), role: 'selectAll' }, { type: 'separator' });
  } else if (params.selectionText) {
    const text = params.selectionText.trim().slice(0, 40);
    items.push({ label: t("复制"), role: 'copy' },
      { label: t("用必应搜索“{0}{1}”", [text, params.selectionText.length > 40 ? '…' : '']), click: () => createTab(randomUUID(), normalize(params.selectionText.replace(/\s+/g, ' ').trim()), 'user', false, tabs.get(id)?.profile) },
      { type: 'separator' });
  }
  items.push(
    { label: t("后退"), enabled: contents.navigationHistory.canGoBack(), click: () => history(id, 'back') },
    { label: t("前进"), enabled: contents.navigationHistory.canGoForward(), click: () => history(id, 'forward') },
    { label: t("重新加载"), click: () => history(id, 'reload') },
    { type: 'separator' },
    { label: t("检查元素"), click: () => contents.inspectElement(params.x, params.y) }
  );
  Menu.buildFromTemplate(items).popup({ window: shell });
}

function tabMenu(id: number): void {
  const state = tabs.get(id);
  if (!state) return;
  Menu.buildFromTemplate([
    { label: t("新标签页"), click: () => createTab(randomUUID(), HOME_URL, 'user') },
    { label: t("重新加载"), click: () => history(id, 'reload') },
    { label: t("复制网址"), click: () => clipboard.writeText(state.view.webContents.getURL()) },
    { label: t("复制此标签页"), click: () => createTab(randomUUID(), state.view.webContents.getURL(), 'user', false, state.profile) },
    { type: 'separator' },
    { label: t("关闭标签页"), click: () => closeByUser(id) },
    { label: t("关闭其他标签页"), enabled: tabs.size > 1, click: () => [...tabs.keys()].filter(other => other !== id).forEach(closeByUser) }
  ]).popup({ window: shell });
}

async function api(method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
  if (!path.startsWith('/api/')) throw new Error('Only local cockpit APIs are reachable from the shell');
  const response = await fetch(API + path, { method, headers: body === undefined ? undefined : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(8000) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error((data as { error?: string }).error || `HTTP ${response.status}`);
  const language = (data as { uiLanguage?: string }).uiLanguage;
  if (language && language !== config.uiLanguage) {
    config.uiLanguage = language;
    setMenu();
    for (const { view } of tabs.values()) {
      const url = view.webContents.getURL();
      if (url === HOME_URL || url === `${API}/audit` || url === `${API}/legacy/audit`) view.webContents.reload();
    }
    publish();
  }
  return data;
}


// Session cookies (no expiry) live only in memory in Chromium, so a restart would log every site out. Like a normal
// browser's "continue where you left off", Waymark snapshots them on every change and restores them on startup.
// Persistent cookies are flushed to disk promptly as well, so a killed process loses nothing. Each profile keeps its
// own snapshot in its own folder; the default profile's stays where it always was.
const SESSION_COOKIE_NAME = 'waymark-session-cookies.json';
const sessionCookieFile = (profile: string) => join(profile === DEFAULT_PROFILE ? app.getPath('userData') : profileDir(config, profile, app.getPath('userData')), SESSION_COOKIE_NAME);

async function restoreSessionCookies(store: Electron.Cookies, profile: string): Promise<void> {
  let file: SessionCookieFile | undefined;
  // auth_status reports what happened here once (cookieRestore), so an agent knows whether sessions came back.
  try { file = JSON.parse(readFileSync(sessionCookieFile(profile), 'utf8')) as SessionCookieFile; } catch { noteCookieRestore({ restored: 0, snapshot: 'none' }, undefined, profile); return; }
  const existing = new Set((await store.get({})).map(c => `${c.domain}|${c.path}|${c.name}`));
  const usable = restorable(file);
  let restored = 0;
  for (const cookie of usable) {
    if (existing.has(`${cookie.domain}|${cookie.path ?? '/'}|${cookie.name}`)) continue;
    await store.set({
      url: cookieUrl(cookie), name: cookie.name, value: cookie.value, path: cookie.path ?? '/',
      domain: cookie.hostOnly ? undefined : cookie.domain, secure: cookie.secure, httpOnly: cookie.httpOnly,
      sameSite: (cookie.sameSite as 'unspecified' | 'no_restriction' | 'lax' | 'strict' | undefined) ?? 'lax'
    }).then(() => { restored++; }, () => undefined);
  }
  const stale = !usable.length && Array.isArray(file?.cookies) && file.cookies.length > 0;
  noteCookieRestore({ savedAt: typeof file?.savedAt === 'number' ? file.savedAt : undefined, restored, snapshot: stale ? 'stale' : 'restored' }, undefined, profile);
}

function keepCookies(store: Electron.Cookies, profile: string): void {
  let timer: NodeJS.Timeout | undefined;
  const save = async (): Promise<void> => {
    timer = undefined;
    const sessionCookies: CookieRecord[] = (await store.get({})).filter(c => c.session).map(c => ({
      name: c.name, value: c.value, domain: c.domain ?? '', path: c.path, secure: c.secure, httpOnly: c.httpOnly,
      sameSite: c.sameSite, hostOnly: c.hostOnly, session: true
    }));
    const target = sessionCookieFile(profile);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(`${target}.tmp`, JSON.stringify({ savedAt: Date.now(), cookies: sessionCookies } satisfies SessionCookieFile));
    renameSync(`${target}.tmp`, target);
    await store.flushStore().catch(() => undefined);
  };
  store.on('changed', () => { timer ??= setTimeout(() => { void save().catch(() => undefined); }, 1500); });
  app.on('before-quit', () => { if (timer) { clearTimeout(timer); void save().catch(() => undefined); } });
}

/**
 * The browser session of each profile, made on first use (an unused profile costs nothing). Every session gets the
 * same treatment the default one always had: the permission gate (external protocols need the user's own click), the
 * session-cookie copy, and its proxy. `ready` settles before any tab of the profile loads an address.
 */
interface ProfileSession { session: Session; ready: Promise<void> }
const profileSessions = new Map<string, ProfileSession>();
/** What the system proxy answered when Waymark started ("PROXY host:port" or "DIRECT"): rules fall back to it. */
let systemProxyAnswer: string | undefined;

function profileSession(profile: string): ProfileSession {
  const known = profileSessions.get(profile);
  if (known) return known;
  if (!profileSettings(config).profiles.has(profile)) throw new Error(`Unknown profile ${profile}`);
  const store = profile === DEFAULT_PROFILE ? session.defaultSession : session.fromPath(profileDir(config, profile, app.getPath('userData')));
  const entry: ProfileSession = { session: store, ready: prepareSession(store, profile) };
  profileSessions.set(profile, entry);
  return entry;
}

async function prepareSession(store: Session, profile: string): Promise<void> {
  store.setPermissionRequestHandler((contents, permission, callback, details) => {
    if (permission !== 'openExternal') { callback(true); return; }
    const url = 'externalURL' in details ? details.externalURL : undefined;
    callback(Boolean(contents && url && tabs.get(contents.id)?.external.consume(url, u => app.getApplicationNameForProtocol(u))));
  });
  await applyProxy(store, profile);
  if (config.browser.persistSessionCookies !== false) {
    await restoreSessionCookies(store.cookies, profile).catch(() => undefined);
    keepCookies(store.cookies, profile);
  } else noteCookieRestore({ restored: 0, snapshot: 'disabled' }, undefined, profile);
}

/** The profile's proxy settings (docs/proxy.md) on a session; nothing at all when they leave the system proxy. */
async function applyProxy(store: Session, profile: string): Promise<void> {
  const plan = proxyPlan(config, profile, systemProxyAnswer);
  if (plan.mode === 'direct') await store.setProxy({ mode: 'direct' });
  else if (plan.mode === 'fixed') await store.setProxy({ mode: 'fixed_servers', proxyRules: `${plan.server.scheme}://${plan.server.host.includes(':') ? `[${plan.server.host}]` : plan.server.host}:${plan.server.port}` });
  else if (plan.mode === 'pac') await store.setProxy({ mode: 'pac_script', pacScript: pacUrl(plan.script) });
}

/**
 * Proxies that need a user name are answered from the settings, by host and port. A proxy that keeps refusing them
 * is not answered again within 30 s, so a wrong password fails the request instead of asking forever.
 */
const credentials = proxyCredentials(config);
const proxyAsks = new Map<string, number[]>();
function proxyLogin(authInfo: { isProxy: boolean; host: string; port: number }): { username: string; password: string } | undefined {
  if (!authInfo.isProxy) return undefined;
  const key = `${authInfo.host.toLowerCase().replace(/^\[|\]$/g, '')}:${authInfo.port}`;
  const found = credentials.get(key);
  if (!found) return undefined;
  const now = Date.now();
  const recent = (proxyAsks.get(key) ?? []).filter(at => now - at < 30000);
  recent.push(now);
  proxyAsks.set(key, recent);
  return recent.length > 3 ? undefined : found;
}
app.on('login', (event, _contents, _details, authInfo, callback) => {
  const answer = proxyLogin(authInfo);
  if (!answer) return;
  event.preventDefault();
  callback(answer.username, answer.password);
});

/** Cookies of a named profile for the runtime (default uses the DevTools context), in Playwright's shape. */
async function profileCookies(profile: string, op: 'get' | 'set' | 'clear', arg?: unknown): Promise<unknown> {
  const store = profileSession(profile);
  await store.ready;
  const jar = store.session.cookies;
  const shape = (c: Cookie) => ({
    name: c.name, value: c.value, domain: c.domain ?? '', path: c.path ?? '/', expires: c.session || !c.expirationDate ? -1 : c.expirationDate,
    httpOnly: Boolean(c.httpOnly), secure: Boolean(c.secure), sameSite: c.sameSite === 'strict' ? 'Strict' : c.sameSite === 'no_restriction' ? 'None' : 'Lax'
  });
  if (op === 'get') {
    const urls = Array.isArray(arg) ? arg.map(String) : typeof arg === 'string' ? [arg] : [];
    if (!urls.length) return (await jar.get({})).map(shape);
    const seen = new Map<string, ReturnType<typeof shape>>();
    for (const url of urls) for (const c of await jar.get({ url })) seen.set(`${c.domain}|${c.path}|${c.name}`, shape(c));
    return [...seen.values()];
  }
  if (op === 'set') {
    for (const raw of (Array.isArray(arg) ? arg : []) as CookieRecord[]) {
      const c = toPlaywright(raw);
      // Playwright's convention: a leading dot makes a domain cookie, none a host-only one.
      await jar.set({
        url: cookieUrl(c), name: c.name, value: c.value, path: c.path, domain: c.domain.startsWith('.') ? c.domain : undefined, secure: c.secure, httpOnly: c.httpOnly,
        ...(c.expires > 0 ? { expirationDate: c.expires } : {}), sameSite: c.sameSite === 'Strict' ? 'strict' : c.sameSite === 'None' ? 'no_restriction' : 'lax'
      });
    }
    await jar.flushStore().catch(() => undefined);
    return null;
  }
  const filter = (arg ?? {}) as { name?: string; domain?: string; path?: string };
  for (const c of await jar.get({})) {
    if (filter.name !== undefined && c.name !== filter.name) continue;
    if (filter.domain !== undefined && c.domain !== filter.domain) continue;
    if (filter.path !== undefined && c.path !== filter.path) continue;
    await jar.remove(cookieUrl({ ...c, domain: c.domain ?? '' }), c.name).catch(() => undefined);
  }
  return null;
}

/** The profile of the tab showing a DevTools target. */
function profileOfTarget(targetId: string): string | undefined {
  const id = webContents.fromDevToolsTargetId(targetId)?.id;
  return id === undefined ? undefined : tabs.get(id)?.profile;
}

/** macOS's menu bar (Edit and Window menus, Cmd+Q), labelled in the UI language; none on Windows and Linux. */
function setMenu(): void {
  const template = applicationMenu(process.platform, key => t(key));
  Menu.setApplicationMenu(template ? Menu.buildFromTemplate(template) : null);
}

app.whenReady().then(async () => {
  // Rules that fall back to the system proxy need its answer written into their PAC script; read it before any session
  // is changed (the default session still follows the system settings here).
  if (profileSettings(config).rules.length && profileSettings(config).fallback.kind === 'system') {
    systemProxyAnswer = await session.defaultSession.resolveProxy('https://www.example.com/').catch(() => 'DIRECT');
  }
  await profileSession(DEFAULT_PROFILE).ready;
  setMenu();
  nativeTheme.themeSource = config.taskSettings?.theme ?? 'system';
  if (process.platform === 'darwin') app.setAboutPanelOptions({ applicationName: 'Waymark', applicationVersion: app.getVersion() });
  const dark = nativeTheme.shouldUseDarkColors;
  shell = new BrowserWindow({
    width: 1440, height: 920, minWidth: 900, minHeight: 600,
    title: 'Waymark', backgroundColor: dark ? '#1b1c22' : '#e9ebf2', show: false,
    ...titleBar(process.platform, dark),
    webPreferences: { preload: join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  nativeTheme.on('updated', () => {
    // Windows and Linux only: macOS draws its own traffic lights, and its windows have no setTitleBarOverlay.
    const overlay = titleBarOverlay(process.platform, nativeTheme.shouldUseDarkColors);
    if (overlay) shell.setTitleBarOverlay(overlay);
  });
  shell.on('resize', layout);
  shell.on('restore', layout);
  shell.on('show', layout);
  shell.on('maximize', layout);
  shell.on('unmaximize', layout);
  shell.on('closed', () => { for (const id of pageWindows.ids()) closeByUser(id); });
  shell.once('ready-to-show', () => {
    if (shell.isMinimized()) shell.restore();
    shell.show();
    // `waymark start` launches the app from a terminal in the background; macOS would leave its window behind the terminal.
    if (process.platform === 'darwin') app.focus({ steal: true });
    shell.focus();
    layout();
  });
  void shell.loadFile(join(__dirname, 'shell', 'index.html'), { query: { 'agent-shell': '1', lang: config.uiLanguage || 'en', platform: process.platform } });
  shell.webContents.on('did-finish-load', () => { publish(); publishWorkList(); publishHelpList(); });
  if (inProcess) {
    inputShield = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
    inputShield.setBackgroundColor('#00000000');
    inputShield.webContents.on('before-input-event', (event, input) => {
      if ((input.control || input.meta) && input.shift && /^[ah]$/i.test(input.key)) shortcut(input);
      event.preventDefault();
    });
    inputShield.webContents.on('before-mouse-event', event => event.preventDefault());
    const shieldReady = inputShield.webContents.loadURL('data:text/html,%3Ctitle%3EWaymark%20input%20shield%3C%2Ftitle%3E#waymark-input-shield=1').catch(() => undefined);
    shell.once('closed', () => { clearTimeout(shieldTimer); if (!inputShield?.webContents.isDestroyed()) inputShield?.webContents.close(); });
    shell.webContents.once('did-finish-load', () => { void shieldReady.then(startRuntime); });
  }
  shell.webContents.on('before-input-event', (event, input) => { if (shortcut(input)) event.preventDefault(); });
});

ipcMain.handle('tabs:list', () => listTabs());
ipcMain.handle('tabs:new', (_event, url?: string) => createTab(randomUUID(), url ? normalize(url) : HOME_URL, 'user'));
ipcMain.handle('tabs:active', (_event, id: number) => { runtimeHandle?.runtime.markUserTab(id); activate(id); });
ipcMain.handle('tabs:close', (_event, id: number) => closeByUser(id));
ipcMain.handle('tabs:closeMany', (_event, ids: number[]) => {
  for (const id of new Set(Array.isArray(ids) ? ids : [])) if (Number.isInteger(id)) closeByUser(id);
});
ipcMain.handle('tabs:navigate', (_event, id: number, url: string) => { runtimeHandle?.runtime.markUserTab(id); return navigate(id, url); });
ipcMain.handle('tabs:history', (_event, id: number, action: 'back' | 'forward' | 'reload' | 'stop' | 'home') => { runtimeHandle?.runtime.markUserTab(id); return history(id, action); });
ipcMain.handle('tabs:zoom', (_event, id: number, step: number) => zoom(id, step));
ipcMain.handle('tabs:menu', (_event, id: number) => tabMenu(id));
ipcMain.handle('tabs:move', (_event, id: number, beforeId: number | null) => {
  const state = tabs.get(id);
  if (!state || id === beforeId) return;
  const entries = [...tabs.entries()].filter(([other]) => other !== id);
  const targetGroup = beforeId === null ? undefined : tabs.get(beforeId)?.group?.groupId;
  if (state.group?.groupId && state.group.groupId !== targetGroup) runtimeHandle?.runtime.markUserTab(id, true);
  const index = beforeId === null ? entries.length : entries.findIndex(([other, tab]) =>
    targetGroup && targetGroup !== state.group?.groupId ? tab.group?.groupId === targetGroup : other === beforeId);
  entries.splice(index < 0 ? entries.length : index, 0, [id, state]);
  replaceTabOrder(entries);
  publish();
});
ipcMain.handle('tabs:focusOrigin', (_event, origin: string) => {
  const match = [...tabs.entries()].find(([, state]) => { try { return new URL(state.view.webContents.getURL()).origin === origin; } catch { return false; } });
  if (match) activate(match[0]);
  return Boolean(match);
});
ipcMain.handle('tabs:devtools', () => tabs.get(activeId)?.view.webContents.toggleDevTools());
ipcMain.handle('panel:get', () => panelOpen);
ipcMain.handle('panel:set', (_event, open: boolean) => setPanel(Boolean(open)));
ipcMain.handle('clipboard:write', (_event, text: string) => clipboard.writeText(String(text)));
ipcMain.handle('api:get', (_event, path: string) => api('GET', path));
ipcMain.handle('api:post', (_event, path: string, body?: unknown) => api('POST', path, body ?? {}));
ipcMain.handle('app:info', () => ({ api: API, home: HOME_URL, mcp: `${API}/mcp`, platform: process.platform, version: app.getVersion() }));
ipcMain.handle('page:insets', (_event, next: Insets) => {
  const clamp = (value: number) => Number.isFinite(value) ? Math.max(0, Math.min(100, Math.round(value))) : 0;
  pageInsets = { top: clamp(next?.top), right: clamp(next?.right), bottom: clamp(next?.bottom), left: clamp(next?.left) };
  layout();
});
ipcMain.handle('page:overlay', async (_event, open: boolean) => {
  const version = ++overlayVersion;
  const current = tabs.get(activeId)?.view;
  if (!open) {
    overlayOpen = false;
    if (current) activate(activeId);
    return null;
  }
  let still: string | null = null;
  let timer: NodeJS.Timeout | undefined;
  try {
    if (current) still = await Promise.race([
      current.webContents.capturePage().then(image => image.isEmpty() ? null : image.toDataURL()),
      new Promise<null>(resolve => { timer = schedule(resolve, 1000, null); })
    ]);
  } catch { /* a tab can close during capture */ }
  finally { clearTimeout(timer); }
  if (version !== overlayVersion) return null;
  overlayOpen = true;
  for (const [id, { view }] of tabs) if (!pageWindows.has(id)) view.setVisible(false);
  refreshInputShield();
  shell.webContents.focus();
  return still;
});

function setOwner(id: number, owner: Owner): void {
  const state = tabs.get(id);
  if (state) { state.owner = owner; publish(); }
}

/** Name the agent that opened a tab, so the tab strip says "Codex" or "Claude Code" instead of just "AI". */
function setAgent(id: number, label: string): void {
  const state = tabs.get(id);
  if (state) { state.agent = String(label).slice(0, 24); publish(); }
}

/** The agent manager and the statistics dashboard open in their own windows, outside the tab strip and away from agents. */
const windows = new Map<string, BrowserWindow>();
function openWindow(kind: 'agents' | 'insights', query = ''): boolean {
  const existing = windows.get(kind);
  if (existing && !existing.isDestroyed()) { if (existing.isMinimized()) existing.restore(); existing.focus(); return true; }
  const dark = nativeTheme.shouldUseDarkColors;
  const win = new BrowserWindow({
    width: kind === 'agents' ? 1360 : 1280, height: 880, minWidth: 760, minHeight: 520, show: false,
    title: kind === 'agents' ? t("管理中心") : t("数据面板"), backgroundColor: dark ? '#1b1c22' : '#f5f6fa', autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  windows.set(kind, win);
  win.on('closed', () => windows.delete(kind));
  win.once('ready-to-show', () => win.show());
  // waymark-window=1 keeps these windows out of the agent-controllable page list.
  void win.loadURL(`${API}/legacy/${kind}?waymark-window=1${query ? '&' + query.replace(/^[?&]/, '') : ''}`).catch(() => undefined);
  win.webContents.setWindowOpenHandler(({ url }) => { if (url.startsWith(API)) createTab(randomUUID(), url, 'user'); return { action: 'deny' }; });
  return true;
}

ipcMain.handle('window:open', (_event, kind: string) => openWindow(kind === 'insights' ? 'insights' : 'agents'));
ipcMain.handle('console:open', (_event, section?: string) => {
  const route = section === 'clients' ? 'agents' : section === 'home' ? '' : section;
  const url = HOME_URL + '#/' + (route && /^(?:history(?:\/[a-f0-9]{8})?|skills|agents|settings)$/.test(route) ? route : '');
  const found = listTabs().find(tab => tab.owner === 'user' && (tab.url.split('#')[0] === HOME_URL || consolePending.has(tab.id)));
  if (found && consolePending.has(found.id)) {
    consolePending.set(found.id, url);
    activate(found.id);
    return found.id;
  }
  if (found) { if (found.url !== url) void navigate(found.id, url); activate(found.id); return found.id; }
  const id = createTab(randomUUID(), url, 'user');
  const contents = tabs.get(id)!.view.webContents;
  consolePending.set(id, url);
  contents.once('did-stop-loading', () => {
    const destination = consolePending.get(id);
    consolePending.delete(id);
    if (destination && destination !== url) navigate(id, destination);
  });
  contents.once('destroyed', () => consolePending.delete(id));
  return id;
});
const consolePending = new Map<number, string>();
ipcMain.handle('task:takeover', (_event, tabOrTask: number | string, held: boolean) => {
  const runtime = runtimeHandle?.runtime;
  if (!runtime || typeof held !== 'boolean') return false;
  if (typeof tabOrTask === 'string') return runtime.setTaskTakeover(tabOrTask, held);
  const pageId = tabs.get(tabOrTask)?.group?.pageId;
  return pageId !== undefined && runtime.setTabTakeover(pageId, held);
});
ipcMain.handle('task:detachTab', (_event, id: number) => runtimeHandle?.runtime.markUserTab(id, true));
ipcMain.handle('notification:test', () => notify('Waymark', 'Test notification'));

function focusWindow(): void {
  if (!shell || shell.isDestroyed()) return;
  if (shell.isMinimized()) shell.restore();
  shell.show();
  shell.focus();
}

function notify(title: string, body: string, tabId?: number, helpId?: string): boolean {
  if (!Notification.isSupported()) return false;
  const notification = new Notification({ title, body });
  notices.add(notification);
  const forget = () => notices.delete(notification);
  notification.once('close', forget);
  notification.once('failed', forget);
  notification.once('click', () => { if (tabId !== undefined) activate(tabId); focusWindow(); if (helpId) shellCommand('focus-help:' + helpId); forget(); });
  notification.show();
  return true;
}

function publishGroup(id: number, group: NonNullable<TabState['group']>): void {
  const tab = tabs.get(id);
  if (!tab) return;
  const previous = tab.group?.groupId;
  tab.group = group;
  if (group.groupId && group.groupId !== previous) {
    const entries = [...tabs.entries()].filter(([other]) => other !== id);
    const last = entries.findLastIndex(([, state]) => state.group?.groupId === group.groupId);
    if (last >= 0) {
      entries.splice(last + 1, 0, [id, tab]);
      replaceTabOrder(entries);
    }
  }
  publish();
}

function publishHelp(request: { tabId?: number }): void {
  if (request.tabId !== undefined) inputLocks.delete(request.tabId);
  refreshInputShield();
  if (shell && !shell.isDestroyed()) shell.webContents.send('human-help:changed', request);
}

function publishHelpList(): void {
  if (shell && !shell.isDestroyed()) shell.webContents.send('shell:human-help', [...openHelps.values()].reverse());
}

function publishApiEvent(event: { type: string; data: unknown }): void {
  if (event.type === 'help') {
    const item = event.data as HumanHelp & { tabId?: number };
    if (item.status === 'pending' || item.status === 'claimed') openHelps.set(item.id, item);
    else openHelps.delete(item.id);
  }
  if (shell && !shell.isDestroyed()) shell.webContents.send('api:event', event);
  if (event.type === 'help') publishHelpList();
}

function publishWorkList(): void {
  if (!shell || shell.isDestroyed()) return;
  const runtime = runtimeHandle?.runtime;
  const working = new Map([...workById.values()].map(event => [event.tabId, event]));
  const now = Date.now();
  const list = [...tabs].flatMap(([tabId, tab]) => {
    const work = working.get(tabId);
    const taskId = work?.taskId ?? tab.group?.taskId;
    if (!taskId) return [];
    const pageId = tab.group?.pageId;
    const takenOver = Boolean(runtime?.isTaskTakenOver(taskId) || pageId !== undefined && runtime?.isTabTakenOver(pageId));
    if (!work && !takenOver) return [];
    return [{ tabId, taskId, acting: Boolean(work), takenOver, step: runtime?.tasks?.get(taskId)?.currentStep,
      locked: !takenOver && !overlayOpen && config.taskSettings?.showWorking !== false &&
        config.taskSettings?.lockInputWhileWorking !== false && [...inputLocks.get(tabId)?.values() ?? []].some(until => until > now) }];
  });
  shell.webContents.send('shell:work', list);
}

function settingsChanged(): void {
  nativeTheme.themeSource = config.taskSettings?.theme ?? 'system';
  setMenu();
  if (!config.taskSettings?.showWorking || !config.taskSettings.lockInputWhileWorking) inputLocks.clear();
  refreshInputShield();
  publishWorkList();
}

function publishWork(event: WorkEvent, lock: boolean): void {
  if (event.type === 'work:start') workById.set(event.workId, event);
  else workById.delete(event.workId);
  const locks = inputLocks.get(event.tabId) ?? new Map<string, number>();
  if (event.type === 'work:start' && lock) locks.set(event.workId, Date.now() + 1500);
  else locks.delete(event.workId);
  if (locks.size) inputLocks.set(event.tabId, locks); else inputLocks.delete(event.tabId);
  refreshInputShield();
  publishWorkList();
  if (shell && !shell.isDestroyed()) {
    shell.webContents.send(event.type, event);
    shell.webContents.send('work:changed', event);
  }
}

// Requests Waymark makes outside the tabs (auth_status, downloads) go through the tabs' own session: same proxy, cookies, TLS.
// (Sessions only exist once the app is ready, so they are looked up per request.) netFetchFor: a profile's session.
//
// A request that must not carry the session's cookies is sent with credentials "omit", and Electron then answers no
// sign-in request at all, a proxy's included. Behind a proxy that wants a user name such requests go through a twin
// session instead: in memory, same proxy, and its cookie jar kept empty (Set-Cookie is dropped on the way in), so
// credentials can be "include" for the proxy while no cookie of the profile is sent.
const netFetchFor = (profile: string) => (async (input: string | URL | Request, init?: RequestInit) => {
  const store = profileSession(profile);
  await store.ready;
  const login = needsProxyLogin(config, profile);
  if (init?.credentials !== 'include' && login) return await sessionFetch(await anonymousSession(profile), { proxyLogin, cookieless: true, dropReferer: true })(input, init);
  return await sessionFetch(store.session, { proxyLogin, dropReferer: login })(input, init);
}) as typeof fetch;
const anonymousSessions = new Map<string, Promise<Session>>();
function anonymousSession(profile: string): Promise<Session> {
  let pending = anonymousSessions.get(profile);
  if (!pending) {
    pending = (async () => {
      const twin = session.fromPartition(`waymark-anonymous-${profile}`);
      twin.webRequest.onHeadersReceived((details, callback) => {
        const headers = Object.fromEntries(Object.entries(details.responseHeaders ?? {}).filter(([name]) => name.toLowerCase() !== 'set-cookie'));
        callback({ responseHeaders: headers });
      });
      await applyProxy(twin, profile);
      return twin;
    })();
    anonymousSessions.set(profile, pending);
  }
  return pending;
}
const netFetch = netFetchFor(DEFAULT_PROFILE);
async function printPdf(targetId: string, options: PdfOptions) {
  const contents = webContents.fromDevToolsTargetId(targetId);
  if (!contents || !tabs.has(contents.id)) throw new Error('This target is not a browser tab.');
  return await contents.printToPDF({ pageSize: options.pageSize ?? 'A4', landscape: options.landscape, printBackground: options.printBackground ?? true });
}

(globalThis as any).agentShell = { createTab, activate, close, navigate, openDirectExternal, setOwner, setAgent, openWindow, netFetch, netFetchFor, windowState, capture, printPdf, windowList: () => pageWindows.list(), windowAttach: (id: number, page: number) => pageWindows.attach(id, page), profileCookies, profileOfTarget, focusWindow, publishGroup, publishHelp, publishWork, publishApiEvent, publishTakeover: publishWorkList, settingsChanged, notify, ownerOf: (id: number) => tabs.get(id)?.owner };

let runtimeHandle: { shutdown(): Promise<void>; runtime: import('../browser/BrowserRuntime.js').BrowserRuntime } | undefined;
async function startRuntime(): Promise<void> {
  try {
    const { startInProcess } = await import('./inprocess.js');
    runtimeHandle = await startInProcess(config, app.getPath('userData'), (globalThis as any).agentShell, () => app.quit());
    publishApiEvent({ type: 'status', data: { paused: runtimeHandle.runtime.isPaused(), degraded: runtimeHandle.runtime.isDegraded(), busy: runtimeHandle.runtime.busyCount() } });
  } catch (error) {
    console.error('Waymark runtime failed to start:', error);
    app.exit(1);
  }
}
let shuttingDown = false;
app.on('before-quit', event => {
  if (!runtimeHandle || shuttingDown) return;
  shuttingDown = true;
  publishApiEvent({ type: 'disconnected', data: {} });
  event.preventDefault();
  void runtimeHandle.shutdown().finally(() => app.quit());
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => app.quit());

app.on('window-all-closed', () => app.quit());
