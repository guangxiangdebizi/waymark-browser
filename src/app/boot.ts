import type { BrowserContext, Page } from 'playwright-core';
import { externalTarget } from './external-protocol.js';
import { randomUUID } from 'node:crypto';
import type { AppConfig } from '../types.js';
import { AuditLog } from '../audit/AuditLog.js';
import { BrowserRuntime, type WorkEvent } from '../browser/BrowserRuntime.js';
import { ChallengeBroker } from '../challenge/ChallengeBroker.js';
import { createCapabilities } from '../capabilities/local.js';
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
  /** A new tab in a profile (default when left out); docs/profiles.md. */
  createTab(token: string, profile?: string): Promise<number>;
  openDirectExternal(tab: number | string, url: string): Promise<void>;
  activate(id: number): Promise<void>;
  close(id: number): Promise<void>;
  setOwner(id: number, owner: 'agent' | 'user'): Promise<void>;
  ownerOf?(id: number): Promise<'agent' | 'user' | undefined>;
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
}

/**
 * Wire the runtime, the challenge broker and the local server to the desktop shell. Used both when Playwright drives
 * Electron from a separate Node process (tests) and when the runtime lives inside Electron's own main process.
 */
async function openHome(runtime: BrowserRuntime, config: AppConfig, webContentsOf: ReturnType<typeof shellTabs>['of'], bridge: ShellBridge) {
  // Reuse the blank page created at launch for the home page, and hand it to the user rather than labelling it as an AI tab.
  const homeUrl = `http://${config.server.host}:${config.server.port}/home`;
  const startup = await runtime.tabs('list') as Array<{ id: number; url: string }>;
  const blank = startup.length === 1 && startup[0].url.startsWith('about:blank') ? startup[0] : undefined;
  const home = blank ? (await runtime.navigateAction(blank.id, 'url', homeUrl), blank) : await runtime.tabs('new', undefined, homeUrl) as { id: number };
  const homeWebContents = await webContentsOf(await runtime.getPage(home.id));
  if (homeWebContents) await bridge.setOwner(homeWebContents, 'user');
}

export async function bootRuntime(config: AppConfig, context: BrowserContext, bridge: ShellBridge, closeApp: () => Promise<void>, reconnect?: () => Promise<BrowserContext>) {
  const capabilities = await createCapabilities(config);
  const audit = new AuditLog(config.audit.directory);
  applyRetention(audit, config);
  const profiles = bridge.profileOf && bridge.profileCookies ? { profileOf: bridge.profileOf, cookies: bridge.profileCookies, ...(bridge.fetchFor ? { fetch: bridge.fetchFor } : {}) } : undefined;
  const runtime = new BrowserRuntime(config, audit, capabilities, { context, close: closeApp, ...(reconnect ? { reconnect } : {}), ...(bridge.fetch ? { fetch: bridge.fetch } : {}), ...(bridge.windowState ? { windowState: () => bridge.windowState!() } : {}), ...(bridge.capture ? { capture: (targetId, params) => bridge.capture!(targetId, params) } : {}), printPdf: bridge.printPdf, ...(profiles ? { profiles } : {}) });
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
  runtime.onTaskTabChange = (pageId, action, targetId) => {
    const id = nativePages.get(pageId);
    if (action === 'closed') {
      nativePages.delete(pageId);
      if (targetId) native.forget(targetId);
    }
    else if (id !== undefined) sendGroup(pageId, id);
  };
  runtime.onWork = (event, page) => {
    const id = nativePages.get(event.tabId);
    const lock = runtime.taskSettings.showWorking && runtime.taskSettings.lockInputWhileWorking;
    if (id !== undefined) bridge.publishWork?.({ ...event, tabId: id }, lock);
    else void webContentsOf(page).then(tabId => {
      if (tabId !== undefined) bridge.publishWork?.({ ...event, tabId }, lock);
    }).catch(() => undefined);
  };
  runtime.onTakeover = () => bridge.publishTakeover?.();
  runtime.setPageHooks({
    filter: page => !page.url().includes('agent-shell=1') && !page.url().includes('waymark-window=1') &&
      !page.url().includes('waymark-input-shield=1') && !page.url().startsWith('devtools://'),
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
        // Tabs opened in the address bar were not created by the runtime factory.
        const cdp = await context.newCDPSession(page);
        try { tab = (await cdp.send('Target.getTargetInfo')).targetInfo.targetId; }
        finally { await cdp.detach(); }
      }
      await bridge.openDirectExternal(tab, url);
      return true;
    },
    activate: page => native.activate(page),
    canClaimPopup: bridge.ownerOf ? async page => {
      const id = await webContentsOf(page);
      return id !== undefined && await bridge.ownerOf!(id) === 'agent';
    } : undefined,
    close: page => native.close(page)
  });
  runtime.setTabOpenedHook(async (pageId, actor, page) => {
    const id = await webContentsOf(page);
    if (id !== undefined) {
      nativePages.set(pageId, id);
      sendGroup(pageId, id);
      if (actor && actor.agent !== 'unknown') await bridge.setAgent(id, agentLabel(actor.agent));
    }
  });
  const challenges = new ChallengeBroker(runtime, config, capabilities);
  // Startup steps (opening the start page) are Waymark's own, not an unknown agent's.
  return await runAs(SYSTEM_ACTOR, async () => {
  await runtime.launch();
  const server = await startServer(config, runtime, challenges, {
    windows: bridge.windows,
    openWindow: async (kind, query) => await bridge.openWindow(kind, query ?? ''),
    focusWindow: bridge.focusWindow,
    humanHelp: request => bridge.publishHelp?.({ ...request, tabId: request.page === undefined ? undefined : nativePages.get(request.page) }),
    tabOfPage: page => nativePages.get(page),
    notification: (title, body, _focus, page, helpId) => bridge.notification?.(title, body, page === undefined ? undefined : nativePages.get(page), helpId) ?? false,
    event: bridge.publishApiEvent,
    settingsChanged: bridge.settingsChanged
  });
  runtime.tasks?.on('task', task => {
    for (const [pageId, id] of nativePages) if (runtime.tabOwnership.get(pageId)?.taskId === task.id) sendGroup(pageId, id);
  });
  await openHome(runtime, config, webContentsOf, bridge);
  console.log('Waymark is running with native WebContentsView tabs.');
  // Warm the OCR model once the window is up and idle, so the first CAPTCHA is not a cold start.
  setTimeout(() => challenges.prepare('startup'), 3000).unref();
  return { runtime, server, challenges, capabilities };
  });
}
