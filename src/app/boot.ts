import type { BrowserContext, Page } from 'playwright-core';
import { appAddress } from '../core/appAddress.js';
import { createTranslator } from '../i18n.js';
import { randomUUID } from 'node:crypto';
import type { AppConfig } from '../types.js';
import { isWaymarkLocalUiUrl } from '../core/engineState.js';
import { AuditLog } from '../audit/AuditLog.js';
import { BrowserRuntime, type WorkEvent } from '../browser/BrowserRuntime.js';
import { ChallengeBroker } from '../challenge/ChallengeBroker.js';
import { createCapabilities } from '../capabilities/local.js';
import type { StartupListener } from '../http/startupListener.js';
import { startServer } from '../server.js';
import { agentLabel } from '../audit/Actor.js';
import { groupStyle } from '../tasks/groups.js';
import type { HelpRequest } from '../tasks/HumanHelp.js';
import type { TaskClient } from '../tasks/TaskStore.js';
import { applyRetention } from '../audit/retention.js';
import { keepLogInLimits } from '../core/logRotation.js';
import { LOCAL_UI_ACTOR, runAs, SYSTEM_ACTOR, type Actor } from '../audit/Actor.js';
import { shellTabs } from './shellTabs.js';
import type { WindowPort } from '../browser/WindowPort.js';
import type { PdfOptions } from '../browser/media/Pdf.js';
import type { PoolBridge } from '../browser/network/runtime.js';
import type { DeviceIdentityMetrics, RuntimeDriver, RuntimeState } from '../browser/session/RuntimeState.js';
import { runtimeStateOf } from '../browser/session/profileCookieJar.js';
import { adoptedTabs } from '../browser/engine/attachedBrowser.js';
import type { StripTab } from '../core/state/handoverRecord.js';
import { resumeRuntime, takeInstanceRecord } from '../http/handover.js';
import { layStrip } from './strip.js';

/** What the runtime needs from the desktop shell (desktopMain.ts's agentShell), however it reaches it. */
export interface ShellBridge {
  passwordCipher?: import('../core/login/vaultStorage.js').Cipher;
  /** The runtime runs, and nobody can call it yet: from here on the window has it, for a page that asks something at once (#315). */
  runtimeReady?(runtime: BrowserRuntime): void;
  /** Where a tab is and how a person is asked on it, for page dialogs (pageDialogs.ts, issue #161). */
  dialogs?: import('../browser/dialogs/dialogTypes.js').DialogSurface;
  /** Shows a file in its folder, in the system's own file manager. */
  showFile?(path: string): void;
  /** Files the window's own tabs receive (tabDownloads.ts). */
  files?: import('../core/arrivingFile.js').FileSurface;
  /** A new tab in a profile (default when left out); docs/profiles.md. */
  createTab(token: string, profile?: string): Promise<number>;
  createMirrorTab?(pageId: number, profile?: string): Promise<number>;
  openDirectExternal(tab: number | string, url: string): Promise<void>;
  activate(id: number): Promise<void>;
  close(id: number): Promise<void>;
  setOwner(id: number, owner: 'agent' | 'user'): Promise<void>;
  ownerOf?(id: number): Promise<'agent' | 'user' | undefined>;
  /** The tab whose link or script opened this one; the shell opens popups itself, so the page has no opener. */
  openerOf?(id: number): Promise<number | undefined>;
  /** How many tabs this one has opened that are still there. */
  openedBy?(id: number): Promise<number>;
  setAgent(id: number, label: string): Promise<void>;
  openWindow(kind: 'agents' | 'insights', query: string): Promise<boolean>;
  /** `section`: of the console, which then opens there. */
  focusWindow?(section?: string): void;
  /** Whether anybody can see the windows of this process (offDesktop.ts). */
  onScreen?(): Promise<boolean>;
  windowShown?(): boolean;
  /** Another Waymark of this computer has the window now (sharedWindow.ts). */
  yieldWindow?(at: number, port: number): { back?: number };
  /** The next start shows the window if it is there now (windowPresence.ts). */
  windowReturns?(): void;
  publishHelp?(request: HelpRequest & { tabId?: number }): void;
  publishWork?(event: WorkEvent, lock: boolean): void;
  publishGroup?(tabId: number, group: { pageId: number; taskId?: string; groupId?: string; groupName?: string; color?: string; groupCollapsed?: boolean; ownerLabel?: string; client?: TaskClient; error: 'NAVIGATION_FAILED' | null }): void;
  notification?(title: string, body: string, tabId?: number, helpId?: string): boolean;
  publishApiEvent?(event: { type: string; data: unknown }): void;
  publishTakeover?(): void;
  settingsChanged?(): void;
  /** fetch() over the browser's network stack (src/app/netFetch.ts); without it Waymark's own requests use Node's fetch. */
  fetch?: typeof fetch;
  /** Whether a person sees the window, whether its pages have their size, and that size (src/app/desktopMain.ts windowState). */
  windowState?(): Promise<{ shown: boolean; laidOut?: boolean; width: number; height: number }>;
  /** Page.captureScreenshot through the tab's own DevTools client; base64 data (desktopMain.ts capture). */
  capture?(targetId: string, params: Record<string, unknown>): Promise<string>;
  printPdf?(targetId: string, options: PdfOptions): Promise<Buffer>;
  windows?: WindowPort;
  /** The native tab showing a DevTools target (webContents.fromDevToolsTargetId); see shellTabs.ts. */
  tabOf?(targetId: string): Promise<number | undefined>;
  /** The profile of the tab showing a DevTools target (desktopMain.ts profileOfTarget). */
  profileOf?(targetId: string): Promise<string | undefined>;
  /** Cookies of a named profile (get, set, clear), in Playwright's shape (desktopMain.ts profileCookies). */
  profileCookies?(profile: string, op: 'get' | 'set' | 'clear', arg?: unknown): Promise<unknown>;
  /** fetch() over a profile's own session (proxy, cookies, TLS); only when the runtime shares the shell's process. */
  fetchFor?(profile: string): typeof fetch;
  /** The managed proxy pool of the shell's process (network/runtime.ts poolBridge). */
  pool?: PoolBridge;
  /** Electron's app.getAppMetrics(), for /api/health (issue #11). */
  appMetrics?(): Array<{ type: string; pid?: number; memory?: { workingSetSize?: number; privateBytes?: number } }>;
  /** A tab's persona DPR and screen, and putting them back after the runtime's viewport fit (personaApplier.ts, issue #15). */
  deviceIdentity?(targetId: string): Promise<DeviceIdentityMetrics | undefined>;
  reapplyIdentity?(targetId: string): Promise<void>;
  /** Currently visible native tab webContents.id in the desktop window (#20, #21). */
  reconfigureProfile?(name: string): Promise<string | undefined>;
  isWindowed?(shellId: number): boolean;
  activeShellTab?(): number | undefined;
  /** The tabs of the window as they are, and what puts them back after an update that left their browsers open (#496). */
  strip?: RuntimeDriver['strip'];
  openOwn?(path: string, profile?: string): Promise<number | undefined>;
  arrange?(order: number[], front?: number): Promise<void>;
  /** Re-apply profile proxies and flush stale socket pools on OS wake or Wi-Fi change (#16). */
  resetNetworkSessions?(mode: 'resume' | 'network_change'): Promise<void>;
}

/**
 * Wire the runtime, the challenge broker and the local server to the desktop shell. Used both when Playwright drives
 * Electron from a separate Node process (tests) and when the runtime lives inside Electron's own main process.
 */
export async function openHome(runtime: Pick<BrowserRuntime, 'tabs' | 'navigateAction' | 'getPage' | 'pageCount'>, config: Pick<AppConfig, 'server'>, webContentsOf: ReturnType<typeof shellTabs>['of'], bridge: Pick<ShellBridge, 'setOwner'>) {
  // Reuse the blank page created at launch for the home page, and hand it to the user rather than labelling it as an AI tab.
  const homeUrl = `http://${config.server.host}:${config.server.port}/home`;
  const startup = await runtime.tabs('list') as Array<{ id: number; url: string; openedBy?: unknown }>;
  const existingHome = startup.find(tab => tab.url.startsWith(homeUrl));
  if (existingHome) return;
  // The server is already up: an agent may have opened a tab of its own by now. The launch blank has no opener.
  const blank = startup.find(tab => tab.url.startsWith('about:blank') && !tab.openedBy);
  const home = blank
    ? (await runtime.navigateAction(blank.id, 'url', homeUrl), blank)
    // Tabs kept from the last run are listed too, but wait for their next use: with nothing else, the window is empty.
    : runtime.pageCount() === 0
      ? await runtime.tabs('new', undefined, homeUrl) as { id: number }
      : undefined;
  if (!home) return;
  const homeWebContents = await webContentsOf(await runtime.getPage(home.id));
  if (homeWebContents) await bridge.setOwner(homeWebContents, 'user');
}

/**
 * Desktop popup claim decision (#90 dark pit 4):
 * External Chrome/Edge popups (Google OAuth / 2FA / target="_blank") have no Electron WebContents,
 * so they are claimed via Playwright's native `page.opener() === source` check instead of `webContentsOf`.
 */
export async function canClaimDesktopPopup(
  page: Page,
  source: Page,
  deps: {
    externalEngine: (target: Page) => unknown;
    webContentsOf: (target: Page) => Promise<number | undefined>;
    ownerOf?: (id: number) => Promise<'agent' | 'user' | undefined>;
    openerOf?: (id: number) => Promise<number | undefined>;
  }
): Promise<boolean> {
  if (deps.externalEngine(page)) {
    return (await page.opener().catch(() => null)) === source;
  }
  if (!deps.ownerOf) return true;
  const [id, from] = await Promise.all([deps.webContentsOf(page), deps.webContentsOf(source)]);
  if (id === undefined || await deps.ownerOf(id) !== 'agent') return false;
  // Many agents act at once: a popup belongs to the act on the tab that opened it.
  return !deps.openerOf || (from !== undefined && await deps.openerOf(id) === from);
}

function attachShellHooks(
  runtime: BrowserRuntime,
  config: AppConfig,
  context: BrowserContext,
  bridge: ShellBridge,
  native: ReturnType<typeof shellTabs>,
  nativePages: Map<number, number>,
  sendGroup: (pageId: number, id: number) => void,
  /** Settled when the window has the tabs again that an update left open. */
  laid: () => Promise<unknown>
): (pageId: number, actor: Actor | undefined, page: Page) => Promise<void> {
  const webContentsOf = native.of;
  const mirrors = new Set<number>();
  const mirrorOf = new WeakMap<Page, number>();
  runtime.onTaskTabChange = (pageId, action, targetId) => {
    const id = nativePages.get(pageId);
    if (action === 'closed') {
      nativePages.delete(pageId);
      if (targetId) native.forget(targetId);
      if (mirrors.delete(pageId) && id !== undefined) void bridge.close(id).catch(() => undefined);
    } else if (id !== undefined) sendGroup(pageId, id);
  };
  runtime.onWork = (event, page) => {
    const id = nativePages.get(event.tabId);
    const lock = runtime.taskSettings.showWorking && runtime.taskSettings.lockInputWhileWorking;
    if (id !== undefined) bridge.publishWork?.({ ...event, tabId: id }, lock);
    else void webContentsOf(page).then(tabId => { if (tabId !== undefined) bridge.publishWork?.({ ...event, tabId }, lock); }).catch(() => undefined);
  };
  runtime.onTakeover = () => bridge.publishTakeover?.();
  runtime.setPageHooks({
    filter: page => !page.url().includes('agent-shell=1') && !page.url().includes('waymark-window=1') &&
      !page.url().includes('waymark-input-shield=1') && !page.url().includes('waymark-mirror=1') && !page.url().startsWith('devtools://'),
    factory: async (url, profile) => {
      const uiPrefix = isWaymarkLocalUiUrl(url, config.server) ? 'waymark-ui-' : '';
      const token = `${uiPrefix}${randomUUID()}`;
      const id = await bridge.createTab(token, profile);
      const page = await runtime.findPageByUrl(token, id);
      const target = await runtime.targetIdOf(page);
      if (target) native.remember(target, id);
      return page;
    },
    navigate: async (page, url) => {
      if (!appAddress(url)) return false;
      let tab: number | string | undefined = await webContentsOf(page);
      if (tab === undefined) {
        const cdp = await context.newCDPSession(page);
        try { tab = (await cdp.send('Target.getTargetInfo')).targetInfo.targetId; } finally { await cdp.detach(); }
      }
      await bridge.openDirectExternal(tab, url);
      return true;
    },
    activate: async page => { await laid(); await (mirrorOf.has(page) ? bridge.activate(mirrorOf.get(page)!) : native.activate(page)); },
    canClaimPopup: bridge.ownerOf ? (page, source) => canClaimDesktopPopup(page, source, {
      externalEngine: target => runtime.externalEngine(target),
      webContentsOf,
      ownerOf: bridge.ownerOf,
      openerOf: bridge.openerOf,
    }) : undefined,
    windowTabs: bridge.openedBy && bridge.openerOf ? {
      childrenOf: async page => { const id = await webContentsOf(page); return id === undefined ? undefined : await bridge.openedBy!(id); },
      isChild: async (tab, of) => { const [id, from] = await Promise.all([webContentsOf(tab), webContentsOf(of)]); return id !== undefined && from !== undefined && await bridge.openerOf!(id) === from; }
    } : undefined,
    close: page => native.close(page)
  });
  const opened = async (pageId: number, actor: Actor | undefined, page: Page) => {
    let id = await webContentsOf(page);
    if (id === undefined && bridge.createMirrorTab && runtime.externalEngine(page)) {
      id = await bridge.createMirrorTab(pageId, await runtime.profileOf(pageId));
      if (page.isClosed()) { await bridge.close(id); return; }
      runtime.bindMirror(pageId, id);
      mirrors.add(pageId);
      mirrorOf.set(page, id);
    }
    if (id !== undefined) {
      nativePages.set(pageId, id);
      sendGroup(pageId, id);
      if (actor?.agent === 'human') await bridge.setOwner(id, 'user');
      else if (actor && actor.agent !== 'unknown') await bridge.setAgent(id, agentLabel(actor.agent));
    }
  };
  runtime.setTabOpenedHook(opened);
  return opened;
}

/** The window gets the tabs back whose browsers came through an update (#496). False: there are none. */
async function tabsBack(runtime: BrowserRuntime, bridge: ShellBridge, strip: StripTab[] | undefined, nativePages: Map<number, number>, opened: ReturnType<typeof attachShellHooks>): Promise<boolean> {
  const pages = runtimeStateOf<RuntimeState>(runtime)?.pages, { arrange, openOwn } = bridge;
  if (!pages || !arrange || !openOwn) return false;
  // As for a tab that a person opens behind another one: none of them comes to the front while they are put back.
  return await runAs(LOCAL_UI_ACTOR, () => layStrip(strip, {
    unseen: () => [...pages].filter(([id, page]) => !nativePages.has(id) && !page.isClosed() && adoptedTabs(page.context())).map(([id]) => id),
    shellOf: page => nativePages.get(page),
    mirror: async page => { const there = pages.get(page); if (there && !there.isClosed()) await opened(page, runtime.openerOf(page), there); },
    own: (path, profile) => openOwn(path, profile), arrange: (order, front) => arrange(order, front)
  }));
}

function notifyDeferredTabs(runtime: BrowserRuntime, bridge: ShellBridge, language: AppConfig['uiLanguage']): void {
  const deferred = runtimeStateOf<RuntimeState>(runtime)?.workspace.deferredTabs() ?? [];
  if (!deferred.length) return;
  const { t } = createTranslator(language);
  for (const reason of new Set(deferred.map(tab => tab.reason))) {
    const names = deferred.filter(tab => tab.reason === reason).map(({ id, profile }) => `#${id} (${profile})`).join(', ');
    const body = reason === 'missing_profile'
      ? t('找不到账号，未恢复标签页 {0}。地址保存在 {1}，恢复账号后请重启。', [names, deferred[0].file])
      : t('未恢复标签页 {0}。地址保存在 {1}，重启时会再试。', [names, deferred[0].file]);
    try { if (bridge.notification?.('Waymark', body)) continue; } catch { /* No desktop notifications. */ }
    console.warn('[waymark]', body);
  }
}

export async function bootRuntime(config: AppConfig, context: BrowserContext, bridge: ShellBridge, closeApp: () => Promise<void>, reconnect?: (signal: AbortSignal) => Promise<BrowserContext>, listener?: StartupListener) {
  const capabilities = await createCapabilities(config);
  const audit = new AuditLog(config.audit.directory);
  void applyRetention(audit, config);
  keepLogInLimits();
  const profiles = bridge.profileOf && bridge.profileCookies ? { profileOf: bridge.profileOf, cookies: bridge.profileCookies, ...(bridge.fetchFor ? { fetch: bridge.fetchFor } : {}) } : undefined;
  const runtime = new BrowserRuntime(config, audit, capabilities, { context, close: closeApp, ...(reconnect ? { reconnect } : {}), ...(bridge.fetch ? { fetch: bridge.fetch } : {}), ...(bridge.windowState ? { windowState: () => bridge.windowState!() } : {}), ...(bridge.capture ? { capture: (targetId, params) => bridge.capture!(targetId, params) } : {}), printPdf: bridge.printPdf, ...bridge.pool, ...(bridge.appMetrics ? { appMetrics: () => bridge.appMetrics!() } : {}), ...(profiles ? { profiles } : {}),
    ...(bridge.deviceIdentity ? { deviceIdentity: (targetId: string) => bridge.deviceIdentity!(targetId) } : {}), ...(bridge.reapplyIdentity ? { reapplyIdentity: (targetId: string) => bridge.reapplyIdentity!(targetId) } : {}),
    isWindowed: bridge.isWindowed,
    passwordCipher: bridge.passwordCipher,
    dialogs: bridge.dialogs, files: bridge.files,
    reconfigureProfile: bridge.reconfigureProfile,
    ...(bridge.activeShellTab ? { activeShellTab: () => bridge.activeShellTab!() } : {}), strip: bridge.strip,
    ...(bridge.resetNetworkSessions ? { resetNetworkSessions: mode => bridge.resetNetworkSessions!(mode) } : {}) });
  // Native tab id by DevTools target id, for every tab of the window, not only those the factory made (shellTabs.ts).
  const native = shellTabs(page => runtime.targetIdOf(page), bridge);
  const webContentsOf = native.of;
  const nativePages = new Map<number, number>();
  const sendGroup = (pageId: number, id: number) => {
    const tab = runtime.tabOwnership.get(pageId);
    const task = tab?.taskId ? runtime.tasks?.get(tab.taskId) : undefined;
    bridge.publishGroup?.(id, { pageId, error: tab?.error ?? null, ...(task ? {
      taskId: task.id, groupId: tab?.groupId, ...(tab?.groupId ? groupStyle(task) : {}),
      ownerLabel: task.client.label, client: task.client
    } : {}) });
  };
  let laid = Promise.resolve(false);
  const opened = attachShellHooks(runtime, config, context, bridge, native, nativePages, sendGroup, () => laid);
  const challenges = new ChallengeBroker(runtime, config, capabilities);
  // A planned restart left browsers open (#142): their tabs, tasks and sessions go on here.
  const resumed = takeInstanceRecord(config);
  resumeRuntime(runtime, resumed);
  // Startup steps (opening the start page) are Waymark's own, not an unknown agent's.
  return await runAs(SYSTEM_ACTOR, async () => {
  await runtime.launch();
  runtime.lifecycleState.markRunning('ready');
  bridge.runtimeReady?.(runtime);
  notifyDeferredTabs(runtime, bridge, config.uiLanguage);
  const server = await startServer(config, runtime, challenges, {
    windows: bridge.windows,
    openWindow: async (kind, query) => await bridge.openWindow(kind, query ?? ''),
    focusWindow: bridge.focusWindow,
    onScreen: bridge.onScreen,
    windowShown: bridge.windowShown,
    yieldWindow: bridge.yieldWindow,
    windowReturns: bridge.windowReturns,
    humanHelp: request => bridge.publishHelp?.({ ...request, tabId: request.page === undefined ? undefined : nativePages.get(request.page) }),
    tabOfPage: page => nativePages.get(page),
    notification: (title, body, _focus, page, helpId) => bridge.notification?.(title, body, page === undefined ? undefined : nativePages.get(page), helpId) ?? false,
    event: bridge.publishApiEvent,
    settingsChanged: bridge.settingsChanged,
    showFile: bridge.showFile,
    chooseFolder: async () => await (await import('./folderDialog.js')).chooseFolder(),
    quit: () => { void closeApp(); }, resumed
  }, listener);
  laid = tabsBack(runtime, bridge, resumed?.runtime.strip, nativePages, opened).catch(error => { console.warn('Waymark: the tabs could not be put back into the window:', error); return false; });
  runtime.tasks?.on('task', task => {
    for (const [pageId, id] of nativePages) if (runtime.tabOwnership.get(pageId)?.taskId === task.id) sendGroup(pageId, id);
  });
  try {
    if (!await laid && config.browser.openHomeOnStartup !== false) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        openHome(runtime, config, webContentsOf, bridge),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('openHome timed out after 8s')), 8000);
          timer.unref?.();
        }),
      ]).finally(() => { if (timer) clearTimeout(timer); });
    }
  } catch (error) {
    console.warn(`[waymark] non-fatal startup /home warning: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (resumed) { runtime.humanHelp?.tellAgain?.(); bridge.publishTakeover?.(); }
  console.log('Waymark is running with native WebContentsView tabs.');
  // Warm the OCR model once the window is up and idle, so the first CAPTCHA is not a cold start.
  setTimeout(() => challenges.prepare('startup'), 3000).unref();
  return { runtime, server, challenges, capabilities };
  });
}
