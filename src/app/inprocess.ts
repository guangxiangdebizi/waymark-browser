import { chromium } from 'playwright-core';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppConfig } from '../types.js';
import { bootRuntime, type ShellBridge } from './boot.js';

/**
 * Production mode: the runtime runs inside Electron's main process and drives the tabs over the browser's own
 * DevTools endpoint (loopback only, random port), so Waymark is one application process instead of a Node process
 * plus Electron. Started by electron-main.ts when WAYMARK_INPROCESS=1.
 */
/** The app's own DevTools endpoint (loopback, random port), from the DevToolsActivePort file Chromium writes. */
async function devToolsEndpoint(userData: string, attempts = 300): Promise<string> {
  const portFile = join(userData, 'DevToolsActivePort');
  for (let i = 0; i < attempts; i++) {
    if (existsSync(portFile)) {
      const [port] = readFileSync(portFile, 'utf8').split(/\r?\n/);
      if (/^\d+$/.test(port)) return `http://127.0.0.1:${port}`;
    }
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error('DevTools endpoint did not come up');
}

export async function startInProcess(config: AppConfig, userData: string, shell: Record<string, (...args: any[]) => any>, quit: () => void) {
  const browser = await chromium.connectOverCDP(await devToolsEndpoint(userData));
  const context = browser.contexts()[0];
  // Same process, same endpoint: after the connection drops (sleep/wake), connect again to the same tabs.
  const reconnect = async () => {
    const again = await chromium.connectOverCDP(await devToolsEndpoint(userData, 40), { timeout: 10000 });
    const restored = again.contexts()[0];
    if (!restored) throw new Error('the browser has no default context');
    return restored;
  };
  const call = async <T>(name: string, ...args: unknown[]) => await shell[name](...args) as T;
  const bridge: ShellBridge = {
    createTab: (token, profile) => call('createTab', token, 'about:blank', 'agent', false, profile),
    openDirectExternal: (tab, url) => call('openDirectExternal', tab, url),
    activate: id => call('activate', id),
    close: id => call('close', id),
    setOwner: (id, owner) => call('setOwner', id, owner),
    ownerOf: id => call('ownerOf', id),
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
    ...(shell.netFetchFor ? { fetchFor: (profile: string) => shell.netFetchFor(profile) as typeof fetch } : {})
  };
  const booted = await bootRuntime(config, context, bridge, async () => { quit(); }, reconnect);
  return {
    ...booted,
    async shutdown() {
      await booted.server.close().catch(() => undefined);
      await booted.capabilities.close().catch(() => undefined);
    }
  };
}
