import { BrowserWindow, ipcMain, nativeTheme, screen, type IpcMainEvent, type Session } from 'electron';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ConfirmDecision, ConfirmPort, ConfirmRequest } from '../core/safetyTypes.js';
import { computePillPlacement } from './pillLayout.js';
import { ConfirmPillQueue } from './pillQueue.js';
import { pillText } from './windowText.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

export interface DesktopConfirmDeps {
  getShell: () => BrowserWindow | undefined;
  isWindowShown: () => boolean;
  pageBounds: (tabId: number) => { x: number; y: number; width: number; height: number };
  shellTabOfPage: (pageId: number) => number | undefined;
  getActiveTabId: () => number;
  getUiSession: () => Session;
  getLanguage: () => string;
  onStateChange: (active: ConfirmRequest | undefined, count: number) => void;
  onTakeoverPage: (pageId: number) => void;
}

/**
 * Out-of-DOM sandboxed Electron Confirm Pill implementing ConfirmPort.
 * - sandbox: true, contextIsolation: true, nodeIntegration: false, setContentProtection(true)
 * - Strict IPC sender/mainFrame + requestId verification
 * - 4-way target avoidance + narrow viewport dock via pillLayout
 */
export class DesktopConfirmPill implements ConfirmPort {
  private readonly queue: ConfirmPillQueue;
  private win?: BrowserWindow;
  private ready?: Promise<BrowserWindow | undefined>;
  /** Request id the page last rendered, so a queue-count refresh keeps the height the page reported. */
  private shown?: string;
  private active?: ConfirmRequest;
  private pendingCount = 0;

  constructor(private readonly deps: DesktopConfirmDeps) {
    this.queue = new ConfirmPillQueue((req, count) => {
      this.active = req;
      this.pendingCount = count;
      this.deps.onStateChange(req, count);
      if (req) void this.show(req, count);
      else this.hide();
    });
    this.registerIpc();
  }

  isAvailable(): boolean {
    return this.deps.isWindowShown();
  }

  hasActive(): boolean {
    return Boolean(this.active);
  }

  requestConfirm(req: ConfirmRequest, signal?: AbortSignal): Promise<ConfirmDecision> {
    if (!this.isAvailable()) {
      return Promise.resolve({ requestId: req.requestId, decision: 'unavailable', decidedBy: 'system', reason: 'Desktop shell window is not visible.' });
    }
    return this.queue.enqueue(req, signal);
  }

  cancelConfirm(requestId: string, reason = 'Cancelled'): void {
    this.queue.resolve(requestId, 'cancelled', 'system', reason);
  }

  cancelAll(decidedBy: ConfirmDecision['decidedBy'], reason: string): number {
    return this.queue.cancelAll(decidedBy, reason);
  }

  /** The window has another size, came or went, and the question goes along. It stays open elsewhere all the time. */
  reposition(): void {
    const { active, win } = this;
    if (!active || !win || win.isDestroyed()) return;
    if (!this.deps.isWindowShown()) { win.hide(); return; }
    this.placeWindow(active, win.getBounds().height);
    if (this.shown === active.requestId && !win.isVisible()) win.showInactive();
  }

  dispose(): void {
    this.queue.cancelAll('system', 'Window closed.');
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = undefined;
    this.ready = undefined;
  }

  private registerIpc(): void {
    const trusted = (event: IpcMainEvent) =>
      Boolean(this.win && !this.win.isDestroyed() && event.sender === this.win.webContents && event.senderFrame === this.win.webContents.mainFrame);

    ipcMain.on('waymark-confirm:decide', (event, body: { requestId?: string; decision?: string }) => {
      if (!trusted(event) || !this.active || body?.requestId !== this.active.requestId) return;
      const decision = body.decision === 'allow' ? 'allow'
        : body.decision === 'deny-takeover' ? 'deny-takeover'
        : body.decision === 'timeout' ? 'timeout' : 'deny';
      const pageId = this.active.pageId;
      this.queue.resolve(this.active.requestId, decision, decision === 'timeout' ? 'timeout' : 'pill');
      if (decision === 'deny-takeover') this.deps.onTakeoverPage(pageId);
    });

    ipcMain.on('waymark-confirm:resize', (event, body: { height?: number }) => {
      if (!trusted(event) || !this.active || typeof body?.height !== 'number') return;
      const h = Math.max(120, Math.min(460, Math.round(body.height)));
      this.placeWindow(this.active, h);
    });
  }

  /** The person can no longer see the pill: end the shown request now instead of leaving the action waiting. */
  private abandon(requestId: string, reason: string): void {
    this.queue.resolve(requestId, 'unavailable', 'system', reason);
  }

  /** One window and one load for every caller: concurrent show() calls all wait on the same page being ready. */
  private ensureWindow(shell: BrowserWindow): Promise<BrowserWindow | undefined> {
    if (this.win && !this.win.isDestroyed() && this.ready) return this.ready;
    const win = new BrowserWindow({
      parent: shell, width: 376, height: 192, frame: false, transparent: true,
      resizable: false, movable: false, minimizable: false, maximizable: false,
      skipTaskbar: true, show: false, hasShadow: false,
      webPreferences: {
        preload: join(__dirname, 'confirm-pill-preload.cjs'),
        sandbox: true, contextIsolation: true, nodeIntegration: false,
        devTools: false, spellcheck: false, session: this.deps.getUiSession()
      }
    });
    this.win = win;
    win.setContentProtection(true);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', e => e.preventDefault());
    // A closed or crashed window is dropped, so the next request builds a fresh one instead of reusing a dead page.
    const drop = (reason: string) => {
      if (this.win !== win) return; // an older window: its request was already ended when it was dropped
      this.win = undefined;
      this.ready = undefined;
      this.shown = undefined;
      if (!win.isDestroyed()) win.destroy();
      if (this.active) this.abandon(this.active.requestId, reason);
    };
    win.on('closed', () => drop('Confirmation window closed.'));
    win.webContents.on('render-process-gone', () => drop('Confirmation window crashed.'));
    this.ready = win.loadFile(join(__dirname, 'shell', 'confirm-pill.html')).then(
      () => (win.isDestroyed() ? undefined : win),
      () => { drop('Confirmation window failed to load.'); return undefined; }
    );
    return this.ready;
  }

  private async show(req: ConfirmRequest, count: number): Promise<void> {
    const shell = this.deps.getShell();
    if (!shell || shell.isDestroyed() || !this.deps.isWindowShown()) { this.abandon(req.requestId, 'Desktop shell window is not visible.'); return; }
    const win = await this.ensureWindow(shell);
    // The request may have been decided, cancelled or replaced while the page loaded; the newest show() delivers it.
    if (this.active?.requestId !== req.requestId || !win || win.isDestroyed() || this.win !== win) return;
    // A queue-count update for the request already on screen keeps the height the page reported.
    const sameRequest = this.shown === req.requestId && win.isVisible();
    this.placeWindow(req, sameRequest ? win.getBounds().height : 192);
    this.shown = req.requestId;
    win.webContents.send('waymark-confirm:show', {
      ...req,
      pendingCount: count,
      lang: this.deps.getLanguage(),
      text: pillText(this.deps.getLanguage()),
      theme: nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
    });
    win.showInactive();
  }

  private placeWindow(req: ConfirmRequest, pillHeight: number): void {
    const shell = this.deps.getShell();
    if (!this.win || this.win.isDestroyed() || !shell || shell.isDestroyed()) return;
    const content = shell.getContentBounds();
    const tabId = this.deps.shellTabOfPage(req.pageId) ?? this.deps.getActiveTabId();
    const localBounds = this.deps.pageBounds(tabId);
    const viewport = {
      x: content.x + localBounds.x,
      y: content.y + localBounds.y,
      width: localBounds.width,
      height: localBounds.height
    };
    const display = screen.getDisplayMatching(content);
    const placement = computePillPlacement({
      viewport,
      targetLocal: req.targetBox,
      pill: { width: 376, height: pillHeight },
      workArea: display.workArea
    });
    this.win.setBounds({ x: placement.x, y: placement.y, width: placement.width, height: placement.height });
  }

  private hide(): void {
    this.shown = undefined;
    if (this.win && !this.win.isDestroyed()) this.win.hide();
  }
}
