import type { BrowserContext, Page } from 'playwright-core';
import { externalTarget } from './external-protocol.js';
import { randomUUID } from 'node:crypto';
import type { AppConfig } from '../types.js';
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
import { runAs, SYSTEM_ACTOR } from '../audit/Actor.js';
import { shellTabs } from './shellTabs.js';
import type { WindowPort } from '../browser/WindowPort.js';
import type { PdfOptions } from '../browser/media/Pdf.js';

/** What the runtime needs from the desktop shell (electron-main.ts's agentShell), however it reaches it. */
export interface ShellBridge {
  login?: import('../browser/login/ProtectedClick.js').LoginDriver;
  loginSettings?: import('../core/login/Policy.js').LoginSettingsPort;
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
  setAgent(id: number, label: string): Promise<void>;
  openWindow(kind: 'agents' | 'insights', query: string): Promise<boolean>;
  focusWindow?(): void;
  publishHelp?(request: HelpRequest & { tabId?: number }): void;
  publishWork?(event: WorkEvent, lock: boolean): void;
  publishGroup?(tabId: number, group: { pageId: number; taskId?: string; groupId?: string; groupName?: string; color?: string; groupCollapsed?: boolean; ownerLabel?: string; client?: TaskClient; error: 'NAVIGATION_FAILED' | null }): void;
  notification?(title: string, body: string, tabId?: number, helpId?: string): boolean;
  publishApiEvent?(event: { type: string; data: unknown }): void;
  publishTakeover?(): void;
  settingsChanged?(): void;
  /** fetch() over the browser's network stack (src/app/netFetch.ts); without it Waymark's own requests use Node's fetch. */
  fetch?: typeof fetch;
  /** Whether the window shows its pages, and their size (src/app/electron-main.ts windowState). */
  windowState?(): Promise<{ shown: boolean; width: number; height: number }>;
  /** Page.captureScreenshot through the tab's own DevTools client; base64 data (electron-main.ts capture). */
  capture?(targetId: string, params: Record<string, unknown>): Promise<string>;
  printPdf?(targetId: string, options: PdfOptions): Promise<Buffer>;
  windows?: WindowPort;
  /** The native tab showing a DevTools target (webContents.fromDevToolsTargetId); see shellTabs.ts. */
  tabOf?(targetId: string): Promise<number | undefined>;
  /** The profile of the tab showing a DevTools target (electron-main.ts profileOfTarget). */
  profileOf?(targetId: string): Promise<string | undefined>;
  /** Cookies of a named profile (get, set, clear), in Playwright's shape (electron-main.ts profileCookies). */
  profileCookies?(profile: string, op: 'get' | 'set' | 'clear', arg?: unknown): Promise<unknown>;
  /** fetch() over a profile's own session (proxy, cookies, TLS); only when the runtime shares the shell's process. */
  fetchFor?(profile: string): typeof fetch;
  /** Electron's app.getAppMetrics(), for /api/health. */
  appMetrics?(): Array<{ type: string; pid?: number; memory?: { workingSetSize?: number; privateBytes?: number } }>;
  /** Currently visible native tab webContents.id in the desktop window. */
  reconfigureProfile?(name: string): Promise<void>;
  isWindowed?(shellId: number): boolean;
  activeShellTab?(): number | undefined;
  /** Re-apply profile proxies and flush stale socket pools on OS wake or Wi-Fi change (#16). */
  resetNetworkSessions?(mode: 'resume' | 'network_change'): Promise<void>;
}

/**
 * Wire the runtime, the challenge broker and the local server to the desktop shell. Used both when Playwright drives
 * Electron from a separate Node process (tests) and when the runtime lives inside Electron's own main process.
 */
async function openHome(runtime: BrowserRuntime, config: AppConfig, webContentsOf: ReturnType<typeof shellTabs>['of'], bridge: ShellBridge) {
  // Reuse the blank page created at launch for the home page, and hand it to the user rather than labelling it as an AI tab.
  const homeUrl = `http://${config.server.host}:${config.server.port}/home`;
  const startup = await runtime.tabs('list') as Array<{ id: number; url: string; openedBy?: unknown }>;
  const existingHome = startup.find(tab => tab.url.startsWith(homeUrl));
  if (existingHome) return;
  // The server is already up: an agent may have opened a tab of its own by now. The launch blank has no opener.
  const blank = startup.find(tab => tab.url.startsWith('about:blank') && !tab.openedBy);
  const home = blank
    ? (await runtime.navigateAction(blank.id, 'url', homeUrl), blank)
    : startup.length === 0
      ? await runtime.tabs('new', undefined, homeUrl) as { id: number }
      : undefined;
  if (!home) return;
  const homeWebContents = await webContentsOf(await runtime.getPage(home.id));
  if (homeWebContents) await bridge.setOwner(homeWebContents, 'user');
}

function attachShellHooks(
  runtime: BrowserRuntime,
  context: BrowserContext,
  bridge: ShellBridge,
  native: ReturnType<typeof shellTabs>,
  nativePages: Map<number, number>,
  sendGroup: (pageId: number, id: number) => void
): void {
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
    factory: async (_url, profile) => {
      const token = randomUUID();
      const id = await bridge.createTab(token, profile);
      const page = await runtime.findPageByUrl(token, id);
      const target = await runtime.targetIdOf(page);
      if (target) native.remember(target, id);
      return page;
    },
    navigate: async (page, url) => {
      if (!externalTarget(url)) return false;
      let tab: number | string | undefined = await webContentsOf(page);
      if (tab === undefined) {
        const cdp = await context.newCDPSession(page);
        try { tab = (await cdp.send('Target.getTargetInfo')).targetInfo.targetId; } finally { await cdp.detach(); }
      }
      await bridge.openDirectExternal(tab, url);
      return true;
    },
    activate: page => mirrorOf.has(page) ? bridge.activate(mirrorOf.get(page)!) : native.activate(page),
    canClaimPopup: bridge.ownerOf ? async (page, source) => {
      const [id, from] = await Promise.all([webContentsOf(page), webContentsOf(source)]);
      if (id === undefined || await bridge.ownerOf!(id) !== 'agent') return false;
      // Many agents act at once: a popup belongs to the act on the tab that opened it.
      return !bridge.openerOf || (from !== undefined && await bridge.openerOf(id) === from);
    } : undefined,
    close: page => native.close(page)
  });
  runtime.setTabOpenedHook(async (pageId, actor, page) => {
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
      if (actor && actor.agent !== 'unknown') await bridge.setAgent(id, agentLabel(actor.agent));
    }
  });
}

export async function bootRuntime(config: AppConfig, context: BrowserContext, bridge: ShellBridge, closeApp: () => Promise<void>, reconnect?: (signal: AbortSignal) => Promise<BrowserContext>, listener?: StartupListener) {
  const capabilities = await createCapabilities(config);
  const audit = new AuditLog(config.audit.directory);
  applyRetention(audit, config);
  const profiles = bridge.profileOf && bridge.profileCookies ? { profileOf: bridge.profileOf, cookies: bridge.profileCookies, ...(bridge.fetchFor ? { fetch: bridge.fetchFor } : {}) } : undefined;
  const runtime = new BrowserRuntime(config, audit, capabilities, { context, close: closeApp, ...(reconnect ? { reconnect } : {}), ...(bridge.fetch ? { fetch: bridge.fetch } : {}), ...(bridge.windowState ? { windowState: () => bridge.windowState!() } : {}), ...(bridge.capture ? { capture: (targetId, params) => bridge.capture!(targetId, params) } : {}), printPdf: bridge.printPdf, ...(bridge.appMetrics ? { appMetrics: () => bridge.appMetrics!() } : {}), ...(profiles ? { profiles } : {}),
    isWindowed: bridge.isWindowed,
    login: bridge.login,
    reconfigureProfile: bridge.reconfigureProfile,
    ...(bridge.activeShellTab ? { activeShellTab: () => bridge.activeShellTab!() } : {}),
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
  attachShellHooks(runtime, context, bridge, native, nativePages, sendGroup);
  const challenges = new ChallengeBroker(runtime, config, capabilities);
  // Startup steps (opening the start page) are Waymark's own, not an unknown agent's.
  return await runAs(SYSTEM_ACTOR, async () => {
  await runtime.launch();
  runtime.lifecycleState.markRunning('ready');
  const server = await startServer(config, runtime, challenges, {
    windows: bridge.windows,
    openWindow: async (kind, query) => await bridge.openWindow(kind, query ?? ''),
    focusWindow: bridge.focusWindow,
    humanHelp: request => bridge.publishHelp?.({ ...request, tabId: request.page === undefined ? undefined : nativePages.get(request.page) }),
    tabOfPage: page => nativePages.get(page),
    notification: (title, body, _focus, page, helpId) => bridge.notification?.(title, body, page === undefined ? undefined : nativePages.get(page), helpId) ?? false,
    event: bridge.publishApiEvent,
    settingsChanged: bridge.settingsChanged,
    loginSettings: bridge.loginSettings
  }, listener);
  runtime.tasks?.on('task', task => {
    for (const [pageId, id] of nativePages) if (runtime.tabOwnership.get(pageId)?.taskId === task.id) sendGroup(pageId, id);
  });
  try {
    if (config.browser.openHomeOnStartup !== false) {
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
  console.log('Waymark is running with native WebContentsView tabs.');
  // Warm the OCR model once the window is up and idle, so the first CAPTCHA is not a cold start.
  setTimeout(() => challenges.prepare('startup'), 3000).unref();
  return { runtime, server, challenges, capabilities };
  });
}
