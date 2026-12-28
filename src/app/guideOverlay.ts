import { BrowserWindow, type Session } from 'electron';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GuideAnnotation, GuideOverlayPort } from '../core/guideTypes.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

export interface DesktopGuideDeps {
  getShell: () => BrowserWindow | undefined;
  isWindowShown: () => boolean;
  pageBounds: (tabId: number) => { x: number; y: number; width: number; height: number };
  shellTabOfPage: (pageId: number) => number | undefined;
  getActiveTabId: () => number;
  getUiSession: () => Session;
}

/**
 * Click-through transparent Electron overlay window for non-mutating Guide annotations.
 * Lives completely outside target page DOM and is excluded from screenshots via setContentProtection(true).
 */
export class DesktopGuideOverlay implements GuideOverlayPort {
  private win?: BrowserWindow;
  private boards = new Map<number, GuideAnnotation[]>();

  constructor(private readonly deps: DesktopGuideDeps) {}

  async render(pageId: number, annotations: GuideAnnotation[]): Promise<boolean> {
    this.boards.set(pageId, annotations);
    if (!this.deps.isWindowShown()) return false;
    const activeTab = this.deps.getActiveTabId();
    const tabId = this.deps.shellTabOfPage(pageId);
    if (tabId !== undefined && tabId !== activeTab) return true;
    await this.syncActive(annotations);
    return true;
  }

  clear(pageId: number): void {
    this.boards.delete(pageId);
    const tabId = this.deps.shellTabOfPage(pageId);
    if (tabId === undefined || tabId === this.deps.getActiveTabId()) {
      this.hide();
    }
  }

  onTabOrLayoutChange(): void {
    // The overlay is a window of its own: without the one below it, it would stand on the bare desktop.
    if (!this.deps.isWindowShown()) { this.hide(); return; }
    const activeTab = this.deps.getActiveTabId();
    for (const [pageId, items] of this.boards) {
      if (this.deps.shellTabOfPage(pageId) === activeTab && items.length) {
        void this.syncActive(items);
        return;
      }
    }
    this.hide();
  }

  dispose(): void {
    this.boards.clear();
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = undefined;
  }

  private async syncActive(annotations: GuideAnnotation[]): Promise<void> {
    const shell = this.deps.getShell();
    if (!shell || shell.isDestroyed()) return;
    if (!annotations.length) { this.hide(); return; }
    if (!this.win || this.win.isDestroyed()) {
      this.win = new BrowserWindow({
        parent: shell, frame: false, transparent: true, focusable: false,
        resizable: false, movable: false, skipTaskbar: true, show: false, hasShadow: false,
        webPreferences: {
          sandbox: true, contextIsolation: true, nodeIntegration: false,
          devTools: false, spellcheck: false, session: this.deps.getUiSession()
        }
      });
      this.win.setIgnoreMouseEvents(true);
      this.win.setContentProtection(true);
      this.win.on('closed', () => { this.win = undefined; });
      await this.win.loadFile(join(__dirname, 'shell', 'guide-overlay.html'));
    }
    const content = shell.getContentBounds();
    const b = this.deps.pageBounds(this.deps.getActiveTabId());
    this.win.setBounds({ x: content.x + b.x, y: content.y + b.y, width: b.width, height: b.height });
    await this.win.webContents.executeJavaScript(`window.__renderGuide?.(${JSON.stringify(annotations)})`).catch(() => undefined);
    if (!this.win.isVisible()) this.win.showInactive();
  }

  private hide(): void {
    if (this.win && !this.win.isDestroyed() && this.win.isVisible()) this.win.hide();
  }
}
