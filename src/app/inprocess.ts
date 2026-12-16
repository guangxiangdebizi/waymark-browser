import { chromium } from 'playwright-core';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppConfig } from '../types.js';
import { startStealthCdpProxy } from '../browser/engine/StealthCdpProxy.js';
import type { StartupListener } from '../http/startupListener.js';
import { bootRuntime, type ShellBridge } from './boot.js';

/**
 * Production mode: the runtime runs inside Electron's main process and drives the tabs over the browser's own
 * DevTools endpoint (loopback only, random port), so Waymark is one application process instead of a Node process
 * plus Electron. Started by electron-main.ts when WAYMARK_INPROCESS=1.
 */
/** The app's own DevTools endpoint (loopback, random port), from the DevToolsActivePort file Chromium writes. */
export async function devToolsEndpoint(userData: string, timeoutMs = 30_000): Promise<string> {
  const portFile = join(userData, 'DevToolsActivePort');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const [port, path] = readFileSync(portFile, 'utf8').split(/\r?\n/);
      if (/^\d+$/.test(port) && path?.startsWith('/devtools/browser/')) {
        const endpoint = 'http://127.0.0.1:' + port;
        const response = await fetch(endpoint + '/json/version', {
          redirect: 'error', signal: AbortSignal.timeout(Math.min(1000, Math.max(1, deadline - Date.now())))
        });
        const { webSocketDebuggerUrl } = await response.json() as { webSocketDebuggerUrl?: string };
        if (response.ok && webSocketDebuggerUrl === 'ws://127.0.0.1:' + port + path) return endpoint;
      }
    } catch { /* missing, incomplete or still pointing at a dead process */ }
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error('DevTools endpoint did not come up');
}

export async function startInProcess(config: AppConfig, userData: string, shell: Record<string, (...args: any[]) => any>, quit: () => void, listener?: StartupListener) {
  let proxy = await startStealthCdpProxy(await devToolsEndpoint(userData), { stealthShell: true });
  const browser = await chromium.connectOverCDP(proxy.endpoint, { isLocal: true });
  const context = browser.contexts()[0];
  // Same process, same endpoint: after the connection drops (sleep/wake), connect again to the same tabs. The old
  // connection goes only once the new one stands, so an attempt that fails takes nothing away.
  const reconnect = async (signal: AbortSignal) => {
    const next = await startStealthCdpProxy(await devToolsEndpoint(userData, 2000), { stealthShell: true });
    try {
      const restored = (await chromium.connectOverCDP(next.endpoint, { isLocal: true, timeout: 30000 })).contexts()[0];
      if (!restored) throw new Error('the browser has no default context');
      signal.throwIfAborted();
      const previous = proxy;
      proxy = next;
      await previous.close().catch(() => undefined);
      return restored;
    } catch (error) {
      await next.close().catch(() => undefined);
      throw error;
    }
  };
  const call = async <T>(name: string, ...args: unknown[]) => await shell[name](...args) as T;
  const bridge: ShellBridge = {
    login: shell.loginDriver?.(),
    loginSettings: shell.loginSettings,
    createTab: (token, profile) => call('createAgentTab', token, profile),
    ...(shell.createMirrorTab ? { createMirrorTab: (pageId: number, profile?: string) => call<number>('createMirrorTab', pageId, profile) } : {}),
    openDirectExternal: (tab, url) => call('openDirectExternal', tab, url),
    activate: id => call('activate', id),
    close: id => call('close', id),
    setOwner: (id, owner) => call('setOwner', id, owner),
    ownerOf: id => call('ownerOf', id),
    openerOf: id => call('openerOf', id),
    setAgent: (id, label) => call('setAgent', id, label),
    openWindow: (kind, query) => call('openWindow', kind, query),
    focusWindow: () => shell.focusWindow(),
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
    ...(shell.windowList && shell.windowAttach ? { windows: { list: () => shell.windowList(), attach: (id, page) => shell.windowAttach(id, page) } } : {}),
    profileOf: targetId => call('profileOfTarget', targetId),
    profileCookies: (profile, op, arg) => call('profileCookies', profile, op, arg),
    ...(shell.netFetchFor ? { fetchFor: (profile: string) => shell.netFetchFor(profile) as typeof fetch } : {}),
    ...(shell.appMetrics ? { appMetrics: () => shell.appMetrics() } : {}),
    isWindowed: shell.isWindowed,
    reconfigureProfile: shell.reconfigureProfile,
    ...(shell.activeShellTab ? { activeShellTab: () => shell.activeShellTab() } : {}),
    ...(shell.resetNetworkSessions ? { resetNetworkSessions: (mode: 'resume' | 'network_change') => call('resetNetworkSessions', mode) } : {})
  };
  const booted = await bootRuntime(config, context, bridge, async () => { quit(); }, reconnect, listener);
  return {
    ...booted,
    async shutdown() {
      await booted.server.close().catch(() => undefined);
      await booted.runtime.close().catch(() => undefined);
      await booted.capabilities.close().catch(() => undefined);
      await proxy.close().catch(() => undefined);
    }
  };
}
