import { WebContentsView, type BrowserWindow, type Input, type Session } from 'electron';

export interface InputShieldDeps {
  getShell: () => BrowserWindow | undefined;
  getActiveId: () => number;
  getActiveTabContents: () => Electron.WebContents | undefined;
  pageBounds: (id: number) => { x: number; y: number; width: number; height: number };
  inputLocks: Map<number, Map<string, number>>;
  hasOpenHelp: (tabId: number) => boolean;
  hasActiveConfirm: () => boolean;
  isOverlayOpen: () => boolean;
  isLockEnabled: () => boolean;
  onShortcut: (input: Input) => void;
  onEscapeKey: (input: Input) => boolean;
  onWorkListChange: () => void;
}

/**
 * Transparent input shield over the active tab while an agent is mid-action.
 * Automatically drops when a Help request or Confirm Pill opens, and forwards Escape for double-Esc emergency stop.
 */
export class InputShieldController {
  private view?: WebContentsView;
  private timer?: ReturnType<typeof setTimeout>;
  private activeTab?: number;

  constructor(private readonly deps: InputShieldDeps) {}

  mount(uiSession: Session): Promise<void> {
    this.view = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, session: uiSession } });
    this.view.setBackgroundColor('#00000000');
    this.view.webContents.on('before-input-event', (event, input) => {
      if (this.deps.onEscapeKey(input)) { event.preventDefault(); return; }
      if ((input.control || input.meta) && input.shift && /^[ah]$/i.test(input.key)) this.deps.onShortcut(input);
      event.preventDefault();
    });
    this.view.webContents.on('before-mouse-event', event => event.preventDefault());
    return this.view.webContents.loadURL('data:text/html,%3Ctitle%3EWaymark%20input%20shield%3C%2Ftitle%3E#waymark-input-shield=1').then(() => undefined, () => undefined);
  }

  layout(): void {
    this.view?.setBounds(this.deps.pageBounds(this.deps.getActiveId()));
  }

  refresh(): void {
    clearTimeout(this.timer);
    const shell = this.deps.getShell();
    if (!this.view || !shell || shell.isDestroyed()) return;
    const activeId = this.deps.getActiveId();
    const locks = this.deps.inputLocks.get(activeId);
    const now = Date.now();
    if (locks) for (const [workId, until] of locks) if (until <= now) locks.delete(workId);
    const remaining = Math.max(0, ...(locks?.values() ?? [])) - now;
    const blocked = this.deps.hasOpenHelp(activeId) || this.deps.hasActiveConfirm() || this.deps.isOverlayOpen();
    if (!blocked && this.deps.isLockEnabled() && remaining > 0) {
      if (this.activeTab === undefined || this.activeTab !== activeId) {
        shell.contentView.addChildView(this.view);
        if (this.deps.getActiveTabContents()?.isFocused()) this.view.webContents.focus();
      }
      this.activeTab = activeId;
      this.timer = setTimeout(() => { this.refresh(); this.deps.onWorkListChange(); }, remaining).unref();
    } else if (this.activeTab !== undefined) {
      shell.contentView.removeChildView(this.view);
      const focused = this.view.webContents.isFocused();
      this.activeTab = undefined;
      if (focused && !this.deps.isOverlayOpen()) this.deps.getActiveTabContents()?.focus();
    }
  }

  dispose(): void {
    clearTimeout(this.timer);
    if (this.view && !this.view.webContents.isDestroyed()) this.view.webContents.close();
  }
}
