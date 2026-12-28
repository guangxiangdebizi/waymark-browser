import { clipboard, ipcMain } from 'electron';
import { randomUUID } from 'node:crypto';
import { setTimeout as schedule } from 'node:timers';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { normalizeOmniboxInput, type HistoryStep } from './menus.js';
import { pageCatalog } from '../i18n.js';

export type ShellInsets = Record<'top' | 'right' | 'bottom' | 'left', number>;

export interface ShellIpcTabEntry {
  view: { webContents: { capturePage(): Promise<{ isEmpty(): boolean; toDataURL(): string }>; toggleDevTools(): void; once(event: string, fn: () => void): void } };
  cachedUrl: string;
  group?: { pageId: number; taskId?: string; groupId?: string };
}

export interface ShellIpcDeps<T extends ShellIpcTabEntry> {
  apiBase: string;
  homeUrl: string;
  appVersion: () => string;
  /** Closing the window leaves Waymark running (windowPresence.ts), so the window's menu has a way to end it. */
  outlivesWindow: () => boolean;
  quit: () => void;
  tabs: Map<number, T>;
  listTabs: () => Array<{ id: number; owner: 'agent' | 'user'; url: string }>;
  activeId: () => number;
  visibleId: () => number;
  setVisibleId: (id: number) => void;
  hideView: (id: number) => void;
  focusShell: () => void;
  setPageInsets: (insets: ShellInsets) => void;
  setOverlayOpen: (open: boolean) => void;
  getPanel: () => boolean;
  setPanel: (open: boolean, manual: boolean) => void;
  createUserTab: (token: string, url?: string, profile?: string) => number | Promise<number>;
  listProfiles?: () => unknown[];
  activate: (id: number) => void;
  selectByUser: (id: number) => void;
  closeByUser: (id: number) => void;
  navigate: (id: number, url: string) => void;
  history: (id: number, step: HistoryStep) => void;
  historyByUser: (id: number, step: HistoryStep) => void;
  zoom: (id: number, step: number) => void;
  tabMenu: (id: number) => void;
  replaceTabOrder: (entries: [number, T][]) => void;
  publish: () => void;
  refreshInputShield: () => void;
  api: (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown) => Promise<unknown>;
  openWindow: (kind: 'agents' | 'insights') => boolean;
  notifyTest: () => boolean;
  runtime: () => BrowserRuntime | undefined;
}

export function registerShellIpcHandlers<T extends ShellIpcTabEntry>(d: ShellIpcDeps<T>): void {
  let overlayVersion = 0;
  // Synchronous: the preload needs the catalog before the shell's first script runs.
  ipcMain.on('i18n:catalog', (event, locale: unknown) => { event.returnValue = pageCatalog(typeof locale === 'string' ? locale : undefined); });
  const consolePending = new Map<number, string>();

  ipcMain.handle('tabs:list', () => d.listTabs());
  ipcMain.handle('tabs:new', (_event, url?: string, profile?: string) => {
    const cleanProfile = typeof profile === 'string' && profile.trim() ? profile.trim() : undefined;
    const targetUrl = typeof url === 'string' && url.trim() ? normalizeOmniboxInput(url) : undefined;
    return d.createUserTab(randomUUID(), targetUrl, cleanProfile);
  });
  ipcMain.handle('profiles:list', () => d.listProfiles?.() ?? []);
  ipcMain.handle('tabs:active', (_event, id: number, fromInput: boolean) => { if (fromInput === true) d.selectByUser(id); else d.activate(id); });
  ipcMain.handle('tabs:close', (_event, id: number) => d.closeByUser(id));
  ipcMain.handle('tabs:closeMany', (_event, ids: number[]) => {
    for (const id of new Set(Array.isArray(ids) ? ids : [])) if (Number.isInteger(id)) d.closeByUser(id);
  });
  ipcMain.handle('tabs:navigate', (_event, id: number, url: string, fromInput: boolean) => {
    if (fromInput === true) d.runtime()?.markUserTab(id);
    return d.navigate(id, url);
  });
  ipcMain.handle('tabs:history', (_event, id: number, action: HistoryStep, fromInput: boolean) =>
    fromInput === true ? d.historyByUser(id, action) : d.history(id, action));
  ipcMain.handle('tabs:zoom', (_event, id: number, step: number) => d.zoom(id, step));
  ipcMain.handle('tabs:menu', (_event, id: number) => d.tabMenu(id));
  ipcMain.handle('tabs:move', (_event, id: number, beforeId: number | null, fromInput: boolean) => {
    const state = d.tabs.get(id);
    if (!state || id === beforeId) return;
    const entries = [...d.tabs.entries()].filter(([other]) => other !== id);
    const targetGroup = beforeId === null ? undefined : d.tabs.get(beforeId)?.group?.groupId;
    if (fromInput === true && state.group?.groupId && state.group.groupId !== targetGroup) d.runtime()?.markUserTab(id, true);
    const index = beforeId === null ? entries.length : entries.findIndex(([other, tab]) =>
      targetGroup && targetGroup !== state.group?.groupId ? tab.group?.groupId === targetGroup : other === beforeId);
    entries.splice(index < 0 ? entries.length : index, 0, [id, state]);
    d.replaceTabOrder(entries);
    d.publish();
  });
  ipcMain.handle('tabs:focusOrigin', (_event, origin: string) => {
    const match = [...d.tabs.entries()].find(([, state]) => { try { return new URL(state.cachedUrl).origin === origin; } catch { return false; } });
    if (match) d.activate(match[0]);
    return Boolean(match);
  });
  ipcMain.handle('tabs:devtools', () => d.tabs.get(d.activeId())?.view.webContents.toggleDevTools());
  ipcMain.handle('panel:get', () => d.getPanel());
  ipcMain.handle('panel:set', (_event, open: boolean) => d.setPanel(Boolean(open), true));
  ipcMain.handle('clipboard:write', (_event, text: string) => clipboard.writeText(String(text)));
  ipcMain.handle('api:get', (_event, path: string) => d.api('GET', path));
  ipcMain.handle('api:post', (event, path: string, body: unknown, fromInput: boolean) => {
    const route = /^\/api\/human-help\/([a-f0-9-]+)\/(resolve|cancel)$/.exec(path);
    const help = route && d.runtime()?.humanHelp;
    if (route && help?.hostLogin?.(route[1])) {
      const shell = new URL('./shell/index.html', import.meta.url);
      const frame = event.senderFrame;
      if (!fromInput || !frame || frame !== event.sender.mainFrame || frame.url.split('?')[0] !== shell.href) {
        throw new Error('A native handback action is required.');
      }
      return help.finish(route[1], route[2] === 'resolve' ? 'resolved' : 'cancelled');
    }
    return d.api('POST', path, body ?? {});
  });
  ipcMain.handle('api:patch', (_event, path: string, body?: unknown) => d.api('PATCH', path, body ?? {}));
  ipcMain.handle('api:delete', (_event, path: string) => d.api('DELETE', path));
  ipcMain.handle('api:request', (_event, method: string, path: string, body?: unknown) => {
    const upper = String(method || 'GET').toUpperCase();
    if (upper !== 'GET' && upper !== 'POST' && upper !== 'PATCH' && upper !== 'DELETE') {
      throw new Error(`Unsupported HTTP method: ${upper}`);
    }
    return d.api(upper, path, upper === 'GET' || upper === 'DELETE' ? undefined : (body ?? {}));
  });
  ipcMain.handle('app:info', () => ({ api: d.apiBase, home: d.homeUrl, mcp: `${d.apiBase}/mcp`, platform: process.platform, version: d.appVersion(), outlivesWindow: d.outlivesWindow() }));
  ipcMain.handle('app:quit', () => d.quit());

  registerOverlayAndConsoleIpc(d, () => ++overlayVersion, () => overlayVersion, consolePending);
}

function registerOverlayAndConsoleIpc<T extends ShellIpcTabEntry>(
  d: ShellIpcDeps<T>,
  nextVersion: () => number,
  currentVersion: () => number,
  consolePending: Map<number, string>
): void {
  ipcMain.handle('page:insets', (_event, next: ShellInsets) => {
    const clamp = (value: number) => Number.isFinite(value) ? Math.max(0, Math.min(100, Math.round(value))) : 0;
    d.setPageInsets({ top: clamp(next?.top), right: clamp(next?.right), bottom: clamp(next?.bottom), left: clamp(next?.left) });
  });
  ipcMain.handle('page:overlay', async (_event, open: boolean) => {
    const version = nextVersion();
    const current = d.tabs.get(d.activeId())?.view;
    if (!open) {
      d.setOverlayOpen(false);
      if (current) d.activate(d.activeId());
      return null;
    }
    let still: string | null = null;
    let timer: NodeJS.Timeout | undefined;
    try {
      if (current) still = await Promise.race([
        current.webContents.capturePage().then(image => image.isEmpty() ? null : image.toDataURL()),
        new Promise<null>(resolve => { timer = schedule(resolve, 1000, null); }),
      ]);
    } catch { /* a tab can close during capture */ }
    finally { clearTimeout(timer); }
    if (version !== currentVersion()) return null;
    d.setOverlayOpen(true);
    const vis = d.visibleId();
    if (vis) d.hideView(vis);
    d.setVisibleId(0);
    d.refreshInputShield();
    d.focusShell();
    return still;
  });
  ipcMain.handle('window:open', (_event, kind: string) => d.openWindow(kind === 'insights' ? 'insights' : 'agents'));
  ipcMain.handle('console:open', async (_event, section?: string) => {
    const route = section === 'clients' ? 'agents' : section === 'home' ? '' : section;
    const url = d.homeUrl + '#/' + (route && /^(?:network|names|proxies|rules|sign-ins|tabs|downloads(?:\?open=[\w-]+)?|schedules|capabilities|automations|insights|history(?:\/[a-f0-9]{8})?|skills|agents|settings(?:\?section=[a-z-]+)?)$/.test(route) ? route : '');
    const found = d.listTabs().find(tab => tab.owner === 'user' && (tab.url.split('#')[0] === d.homeUrl || consolePending.has(tab.id)));
    if (found && consolePending.has(found.id)) { consolePending.set(found.id, url); d.activate(found.id); return found.id; }
    if (found) { if (found.url !== url) void d.navigate(found.id, url); d.activate(found.id); return found.id; }
    const id = await d.createUserTab(randomUUID(), url);
    const entry = d.tabs.get(id);
    if (!entry) return id;
    const contents = entry.view.webContents;
    consolePending.set(id, url);
    contents.once('did-stop-loading', () => {
      const destination = consolePending.get(id);
      consolePending.delete(id);
      if (destination && destination !== url) d.navigate(id, destination);
    });
    contents.once('destroyed', () => consolePending.delete(id));
    return id;
  });
  ipcMain.handle('task:takeover', (_event, tabOrTask: number | string, held: boolean) => {
    const runtime = d.runtime();
    if (!runtime || typeof held !== 'boolean') return false;
    if (typeof tabOrTask === 'string') return runtime.setTaskTakeover(tabOrTask, held);
    const pageId = d.tabs.get(tabOrTask)?.group?.pageId;
    return pageId !== undefined && runtime.setTabTakeover(pageId, held);
  });
  ipcMain.handle('task:detachTab', (_event, id: number, fromInput: boolean) => { if (fromInput === true) d.runtime()?.markUserTab(id, true); });
  ipcMain.handle('notification:test', () => d.notifyTest());
}
