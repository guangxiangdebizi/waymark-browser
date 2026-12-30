import { chromium, type Browser, type BrowserContext } from 'playwright-core';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppConfig } from '../types.js';
import { startStealthCdpProxy, type StealthProxyHandle } from '../browser/engine/StealthCdpProxy.js';
import type { NetworkTap } from '../browser/engine/networkTap.js';
import type { AppCapture, WorkerPorts } from '../browser/engine/targetOwners.js';
import { networkTap } from '../browser/netlog/tap.js';
import { openRefWorld } from '../browser/perception/refWorld.js';
import { attachReconnectTransaction, recoveryRemainingMs } from '../browser/Recovery.js';
import type { StartupListener } from '../http/startupListener.js';
import { ownLoopbackPort } from '../core/auth/loopbackGuard.js';
import { bootRuntime, type ShellBridge } from './boot.js';

export interface InProcessConnectionState {
  proxy: StealthProxyHandle;
  browser?: Browser;
}

export interface InProcessReconnectDeps {
  resolveEndpoint?: (userData: string, timeoutMs: number, signal?: AbortSignal) => Promise<string>;
  startProxy?: typeof startStealthCdpProxy;
  connect?: (endpoint: string, timeout: number) => Promise<Browser>;
  capture?: AppCapture;
  workers?: WorkerPorts;
  tap?: NetworkTap;
}

/**
 * Production mode: the runtime runs inside Electron's main process and drives the tabs over the browser's own
 * DevTools endpoint (loopback only, random port), so Waymark is one application process instead of a Node process
 * plus Electron. Started by desktopMain.ts when WAYMARK_INPROCESS=1.
 */
/** The app's own DevTools endpoint (loopback, random port), from the DevToolsActivePort file Chromium writes. */
export async function devToolsEndpoint(userData: string, timeoutMs = 30_000, signal?: AbortSignal): Promise<string> {
  const portFile = join(userData, 'DevToolsActivePort');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    try {
      const [port, path] = readFileSync(portFile, 'utf8').split(/\r?\n/);
      if (/^\d+$/.test(port) && path?.startsWith('/devtools/browser/')) {
        const endpoint = 'http://127.0.0.1:' + port;
        const perFetch = AbortSignal.timeout(Math.min(1000, Math.max(1, deadline - Date.now())));
        const response = await fetch(endpoint + '/json/version', {
          redirect: 'error', signal: signal ? AbortSignal.any([signal, perFetch]) : perFetch
        });
        const { webSocketDebuggerUrl } = await response.json() as { webSocketDebuggerUrl?: string };
        if (response.ok && webSocketDebuggerUrl === 'ws://127.0.0.1:' + port + path) return endpoint;
      }
    } catch {
      signal?.throwIfAborted();
      /* missing, incomplete or still pointing at a dead process */
    }
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error('DevTools endpoint did not come up');
}

/**
 * Budget-aware in-process reconnect (#77): keeps the live proxy untouched until reattach commits,
 * and closes both the newly connected Browser and proxy on any abort or error so no zombie CDP
 * connections accumulate on the main process event loop.
 */
export function createInProcessReconnect(
  userData: string,
  state: InProcessConnectionState,
  deps: InProcessReconnectDeps = {}
): (signal: AbortSignal) => Promise<BrowserContext> {
  const resolveEndpoint = deps.resolveEndpoint ?? devToolsEndpoint;
  const startProxy = deps.startProxy ?? startStealthCdpProxy;
  const connect = deps.connect ?? ((endpoint: string, timeout: number) => chromium.connectOverCDP(endpoint, { isLocal: true, timeout }));
  return async (signal: AbortSignal) => {
    signal.throwIfAborted();
    const endpointBudget = Math.max(100, Math.min(2000, recoveryRemainingMs(signal, 2000)));
    const wsBase = await resolveEndpoint(userData, endpointBudget, signal);
    signal.throwIfAborted();
    const next = await startProxy(wsBase, { stealthShell: true, capture: deps.capture, workers: deps.workers, ...(deps.tap ? { tap: deps.tap } : {}) });
    let restoredBrowser: Browser | undefined;
    let settled = false;
    const dispose = async () => {
      if (settled) return;
      settled = true;
      await restoredBrowser?.close().catch(() => undefined);
      await next.close().catch(() => undefined);
    };
    const onAbort = () => { void dispose(); };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      const timeout = Math.max(500, Math.min(30_000, recoveryRemainingMs(signal, 30_000)));
      restoredBrowser = await connect(next.endpoint, timeout);
      if (settled || signal.aborted) {
        await restoredBrowser.close().catch(() => undefined);
        await next.close().catch(() => undefined);
        throw signal.reason ?? new Error('Reconnect aborted');
      }
      const restored = restoredBrowser.contexts()[0];
      if (!restored) throw new Error('the browser has no default context');
      await openRefWorld(restored);
      return attachReconnectTransaction(restored, {
        commit: async () => {
          if (settled) return;
          settled = true;
          const previousProxy = state.proxy;
          const previousBrowser = state.browser;
          state.proxy = next;
          state.browser = restoredBrowser;
          await previousBrowser?.close().catch(() => undefined);
          await previousProxy.close().catch(() => undefined);
        },
        dispose
      });
    } catch (error) {
      await dispose();
      throw error;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  };
}

export async function startInProcess(config: AppConfig, userData: string, shell: Record<string, (...args: any[]) => any> & Pick<ShellBridge, 'dialogs' | 'files'> & { workers?: WorkerPorts }, quit: () => void, listener?: StartupListener) {
  // stealthShell: window.chrome and window geometry only; each tab's identity is set by personaApplier.ts (issue #15).
  const endpoint = await devToolsEndpoint(userData);
  ownLoopbackPort(Number(new URL(endpoint).port));
  const capture: AppCapture | undefined = shell.captureOwned && ((targetId, params) => shell.captureOwned(targetId, params));
  const tap = networkTap(config, { engine: 'electron', profile: async target => await shell.profileOfTarget?.(target) as string | undefined });
  const proxy = await startStealthCdpProxy(endpoint, { stealthShell: true, capture, workers: shell.workers, tap });
  const browser = await chromium.connectOverCDP(proxy.endpoint, { isLocal: true });
  const context = browser.contexts()[0];
  await openRefWorld(context);
  const conn: InProcessConnectionState = { proxy, browser };
  const reconnect = createInProcessReconnect(userData, conn, { capture, workers: shell.workers, tap });
  const call = async <T>(name: string, ...args: unknown[]) => await shell[name](...args) as T;
  const bridge: ShellBridge = {
    passwordCipher: shell.passwordCipher?.(),
    dialogs: shell.dialogs,
    files: shell.files,
    ...(shell.runtimeReady ? { runtimeReady: runtime => { shell.runtimeReady(runtime); } } : {}),
    ...(shell.showFile ? { showFile: (path: string) => shell.showFile(path) } : {}),
    createTab: (token, profile) => call('createAgentTab', token, profile),
    ...(shell.createMirrorTab ? { createMirrorTab: (pageId: number, profile?: string) => call<number>('createMirrorTab', pageId, profile) } : {}),
    openDirectExternal: (tab, url) => call('openDirectExternal', tab, url),
    activate: id => call('activate', id),
    close: id => call('close', id),
    setOwner: (id, owner) => call('setOwner', id, owner),
    ownerOf: id => call('ownerOf', id),
    openerOf: id => call('openerOf', id),
    openedBy: id => call('openedBy', id),
    setAgent: (id, label) => call('setAgent', id, label),
    openWindow: (kind, query) => call('openWindow', kind, query),
    focusWindow: section => shell.focusWindow(section),
    ...(shell.onScreen ? { onScreen: () => shell.onScreen() } : {}),
    ...(shell.windowShown ? { windowShown: () => shell.windowShown() } : {}),
    ...(shell.yieldWindow ? { yieldWindow: (at: number, port: number) => shell.yieldWindow(at, port) } : {}),
    ...(shell.windowReturns ? { windowReturns: () => shell.windowReturns() } : {}),
    publishHelp: request => shell.publishHelp(request),
    publishWork: (event, lock) => shell.publishWork(event, lock),
    publishGroup: (id, group) => shell.publishGroup(id, group),
    notification: (title, body, tabId, helpId) => shell.notify(title, body, tabId, helpId),
    publishApiEvent: event => shell.publishApiEvent(event),
    publishTakeover: () => shell.publishTakeover(),
    settingsChanged: () => shell.settingsChanged(),
    ...(shell.netFetch ? { fetch: shell.netFetch as typeof fetch } : {}),
    ...(shell.windowState ? { windowState: () => call('windowState') } : {}),
    ...(shell.capture ? { capture: (targetId: string, params: Record<string, unknown>) => call('capture', targetId, params) } : {}),
    ...(shell.printPdf ? { printPdf: (targetId, options) => call('printPdf', targetId, options) } : {}),
    ...(shell.windowList && shell.windowAttach ? { windows: { list: () => shell.windowList(), attach: (id, page) => shell.windowAttach(id, page),
      ...(shell.windowAreas && shell.windowPlace ? { workAreas: () => shell.windowAreas(), place: (id: number, bounds: unknown) => shell.windowPlace(id, bounds) } : {}) } } : {}),
    profileOf: targetId => call('profileOfTarget', targetId),
    profileCookies: (profile, op, arg) => call('profileCookies', profile, op, arg),
    pool: shell.pool as unknown as ShellBridge['pool'],
    ...(shell.netFetchFor ? { fetchFor: (profile: string) => shell.netFetchFor(profile) as typeof fetch } : {}),
    ...(shell.appMetrics ? { appMetrics: () => shell.appMetrics() } : {}),
    ...(shell.deviceIdentity ? { deviceIdentity: async (targetId: string) => shell.deviceIdentity(targetId), reapplyIdentity: (targetId: string) => shell.reapplyIdentity(targetId) } : {}),
    isWindowed: shell.isWindowed,
    reconfigureProfile: shell.reconfigureProfile,
    ...(shell.activeShellTab ? { activeShellTab: () => shell.activeShellTab() } : {}),
    ...(shell.strip ? { strip: () => shell.strip(), openOwn: (path: string, profile?: string) => call<number | undefined>('openOwn', path, profile), arrange: (order: number[], front?: number) => call<void>('arrange', order, front) } : {}),
    ...(shell.resetNetworkSessions ? { resetNetworkSessions: (mode: 'resume' | 'network_change') => call('resetNetworkSessions', mode) } : {})
  };
  const booted = await bootRuntime(config, context, bridge, async () => { quit(); }, reconnect, listener);
  return {
    ...booted,
    async shutdown() {
      await booted.server.close().catch(() => undefined);
      await booted.runtime.close().catch(() => undefined);
      await booted.capabilities.close().catch(() => undefined);
      await conn.browser?.close().catch(() => undefined);
      await conn.proxy.close().catch(() => undefined);
    }
  };
}
