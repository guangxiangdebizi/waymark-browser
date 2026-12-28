import { BrowserWindow, nativeTheme, Notification, type Input } from 'electron';
import { randomUUID } from 'node:crypto';
import type { BrowserRuntime, WorkEvent } from '../browser/BrowserRuntime.js';
import type { ConsoleHumanHelp as HumanHelp } from '../core/ports.js';
import type { AppConfig } from '../types.js';
import { historyShortcut } from './macos.js';
import type { HistoryStep } from './menus.js';
import { uiSession } from './personaApplier.js';
import { dismissToastCard, showToastCard } from './toastCard.js';

export interface AuxTabView {
  profile: string;
  mirrorPageId?: number;
  group?: { pageId: number; taskId?: string };
}

export interface ShellAuxDeps {
  config: AppConfig;
  apiBase: string;
  homeUrl: string;
  t: (key: string, values?: unknown[]) => string;
  shell: () => BrowserWindow | undefined;
  /** Shows the window, in front (windowPresence.ts). */
  bringForward: () => void;
  activeId: () => number;
  panelOpen: () => boolean;
  overlayOpen: () => boolean;
  /** What the system wants in place before it shows a notification (windowsShortcuts.ts). */
  beforeNotice?: () => void;
  tabs: () => ReadonlyMap<number, AuxTabView>;
  runtime: () => BrowserRuntime | undefined;
  inputLocks: Map<number, Map<string, number>>;
  workById: Map<string, WorkEvent>;
  openHelps: Map<string, HumanHelp & { tabId?: number }>;
  activate: (id: number) => void;
  selectByUser: (id: number) => void;
  closeByUser: (id: number) => void;
  createUserTab: (token: string, url: string) => number;
  historyByUser: (id: number, step: HistoryStep) => void;
  zoom: (id: number, step: number) => void;
  setPanel: (open: boolean, manual: boolean) => void;
  toggleDevTools: () => void;
  refreshInputShield: () => void;
  apiPost: (path: string, body?: unknown) => Promise<unknown>;
}

/**
 * Auxiliary shell windows (`/legacy/agents`, `/legacy/insights`), desktop notifications/toasts, keyboard shortcuts,
 * and IPC work/help state broadcasters split from `desktopMain.ts` to keep every module focused and under 600 lines.
 */
export class ShellAuxController {
  private readonly windows = new Map<string, BrowserWindow>();
  private readonly notices = new Set<Notification>();

  constructor(private readonly d: ShellAuxDeps) {}

  openWindow(kind: 'agents' | 'insights', query = ''): boolean {
    const existing = this.windows.get(kind);
    if (existing && !existing.isDestroyed()) {
      if (existing.isMinimized()) existing.restore();
      existing.focus();
      return true;
    }
    const dark = nativeTheme.shouldUseDarkColors;
    const win = new BrowserWindow({
      width: kind === 'agents' ? 1360 : 1280, height: 880, minWidth: 760, minHeight: 520, show: false,
      title: kind === 'agents' ? this.d.t("管理中心") : this.d.t("数据面板"),
      backgroundColor: dark ? '#1b1c22' : '#f5f6fa', autoHideMenuBar: true,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, session: uiSession() },
    });
    this.windows.set(kind, win);
    win.on('closed', () => this.windows.delete(kind));
    win.once('ready-to-show', () => win.show());
    void win.loadURL(`${this.d.apiBase}/legacy/${kind}?waymark-window=1${query ? '&' + query.replace(/^[?&]/, '') : ''}`).catch(() => undefined);
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (url.startsWith(this.d.apiBase)) this.d.createUserTab(randomUUID(), url);
      return { action: 'deny' };
    });
    return true;
  }

  notify(title: string, body: string, tabId?: number, helpId?: string): boolean {
    const openTarget = () => {
      if (tabId !== undefined) {
        if (helpId) this.d.activate(tabId);
        else this.d.selectByUser(tabId);
      }
      this.d.bringForward();
    };
    if (tabId !== undefined || helpId !== undefined) {
      const tab = tabId !== undefined ? this.d.tabs().get(tabId) : undefined;
      const finish = (id: string, action: 'resolve' | 'cancel') => {
        const help = this.d.runtime()?.humanHelp;
        if (help?.hostLogin?.(id)) { help.finish(id, action === 'resolve' ? 'resolved' : 'cancelled'); return; }
        void this.d.apiPost(`/api/human-help/${encodeURIComponent(id)}/${action}`, {}).catch(() => undefined);
      };
      const onResolve = helpId ? () => finish(helpId, 'resolve') : undefined;
      const onCancel = helpId ? () => finish(helpId, 'cancel') : undefined;
      showToastCard({ title, body, t: this.d.t, onOpen: openTarget, helpId, onResolve, onCancel, profile: tab?.profile, engine: tab?.mirrorPageId !== undefined ? 'external' : undefined });
    }
    this.d.beforeNotice?.();
    if (!Notification.isSupported()) return Boolean(tabId !== undefined || helpId !== undefined);
    const notification = new Notification({ title, body });
    this.notices.add(notification);
    const forget = () => this.notices.delete(notification);
    notification.once('close', forget);
    notification.once('failed', forget);
    notification.once('click', () => { dismissToastCard(helpId); openTarget(); forget(); });
    notification.show();
    return true;
  }

  shellCommand(command: string): void {
    const win = this.d.shell();
    if (win && !win.isDestroyed()) win.webContents.send('shell:command', command);
  }

  shortcut(input: Input): boolean {
    if (input.type !== 'keyDown') return false;
    const ctrl = input.control || input.meta;
    const key = input.key.toLowerCase();
    const active = this.d.activeId();
    const order = [...this.d.tabs().keys()];
    if (ctrl && input.shift && key === 'a') { this.shellCommand('all-tabs'); return true; }
    if (ctrl && input.shift && key === 'h') { this.shellCommand('open-console'); return true; }
    if (ctrl && key === 't') { this.d.createUserTab(randomUUID(), this.d.homeUrl); this.shellCommand('focus-address'); return true; }
    if (ctrl && key === 'w') { if (active) this.d.closeByUser(active); return true; }
    if (ctrl && key === 'l' || input.key === 'F6') { this.shellCommand('focus-address'); return true; }
    if (ctrl && key === 'r' || input.key === 'F5') { this.d.historyByUser(active, 'reload'); return true; }
    const step = historyShortcut(input, process.platform);
    if (step) { this.d.historyByUser(active, step); return true; }
    if (ctrl && input.key === 'Tab') {
      const index = order.indexOf(active);
      if (order.length) this.d.selectByUser(order[(index + (input.shift ? -1 : 1) + order.length) % order.length]);
      return true;
    }
    if (ctrl && /^[1-9]$/.test(key)) { const target = key === '9' ? order.at(-1) : order[Number(key) - 1]; if (target) this.d.selectByUser(target); return true; }
    if (ctrl && (key === '=' || key === '+')) { this.d.zoom(active, 1); return true; }
    if (ctrl && key === '-') { this.d.zoom(active, -1); return true; }
    if (ctrl && key === '0') { this.d.zoom(active, 0); return true; }
    if (ctrl && input.shift && key === 'b' || input.key === 'F1') { this.d.setPanel(!this.d.panelOpen(), true); return true; }
    if (ctrl && input.shift && key === 'm') { this.openWindow('agents'); return true; }
    if (ctrl && input.shift && key === 'd') { this.openWindow('insights'); return true; }
    if (input.key === 'F12' || ctrl && input.shift && key === 'i') { this.d.toggleDevTools(); return true; }
    return false;
  }

  publishHelp(request: { tabId?: number }): void {
    if (request.tabId !== undefined) this.d.inputLocks.delete(request.tabId);
    this.d.refreshInputShield();
    const win = this.d.shell();
    if (win && !win.isDestroyed()) win.webContents.send('human-help:changed', request);
  }

  publishHelpList(): void {
    const win = this.d.shell();
    if (win && !win.isDestroyed()) win.webContents.send('shell:human-help', [...this.d.openHelps.values()].reverse());
  }

  publishWorkList(): void {
    const win = this.d.shell();
    if (!win || win.isDestroyed()) return;
    const runtime = this.d.runtime();
    const working = new Map([...this.d.workById.values()].map(event => [event.tabId, event]));
    const now = Date.now();
    const list = [...this.d.tabs()].flatMap(([tabId, tab]) => {
      const work = working.get(tabId);
      const taskId = work?.taskId ?? tab.group?.taskId;
      if (!taskId) return [];
      const pageId = tab.group?.pageId;
      const takenOver = Boolean(runtime?.isTaskTakenOver(taskId) || pageId !== undefined && runtime?.isTabTakenOver(pageId));
      if (!work && !takenOver) return [];
      return [{
        tabId, taskId, acting: Boolean(work), takenOver, step: runtime?.tasks?.get(taskId)?.currentStep,
        locked: !takenOver && !this.d.overlayOpen() && this.d.config.taskSettings?.showWorking !== false &&
          this.d.config.taskSettings?.lockInputWhileWorking !== false &&
          [...this.d.inputLocks.get(tabId)?.values() ?? []].some(until => until > now),
      }];
    });
    win.webContents.send('shell:work', list);
  }

  publishWork(event: WorkEvent, lock: boolean): void {
    if (event.type === 'work:start') this.d.workById.set(event.workId, event);
    else this.d.workById.delete(event.workId);
    const locks = this.d.inputLocks.get(event.tabId) ?? new Map<string, number>();
    if (event.type === 'work:start' && lock) locks.set(event.workId, Date.now() + 1500);
    else locks.delete(event.workId);
    if (locks.size) this.d.inputLocks.set(event.tabId, locks); else this.d.inputLocks.delete(event.tabId);
    if (event.tabId === this.d.activeId()) this.d.refreshInputShield();
    this.publishWorkList();
    const win = this.d.shell();
    if (win && !win.isDestroyed()) {
      win.webContents.send(event.type, event);
      win.webContents.send('work:changed', event);
    }
  }
}
