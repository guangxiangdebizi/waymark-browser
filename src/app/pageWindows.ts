import { BaseWindow, screen, type BrowserWindow, type WebContentsView } from 'electron';
import type { BrowserWindowInfo, WindowPort, WindowRect } from '../browser/WindowPort.js';

export class PageWindows implements WindowPort {
  private readonly auxiliary = new Map<number, { window: BaseWindow; view: WebContentsView; page: number }>();

  constructor(private readonly shell: () => BrowserWindow, private readonly viewOf: (id: number) => WebContentsView | undefined,
    private readonly moved: (id: number) => void, private readonly userClose: (id: number) => void) {}

  has(id: number) { return this.auxiliary.has(id); }
  windowOf(id: number): BaseWindow | undefined { return this.auxiliary.get(id)?.window; }

  focus(id: number) {
    const attached = this.auxiliary.get(id);
    if (!attached) return false;
    attached.window.focus();
    attached.view.webContents.focus();
    return true;
  }

  list(): BrowserWindowInfo[] {
    const main = this.shell();
    return [
      ...(!main.isDestroyed() ? [{ id: main.id, kind: 'main' as const, focused: main.isFocused(), ...(main.isVisible() ? {} : { hidden: true as const }) }] : []),
      ...[...this.auxiliary.values()].filter(item => !item.window.isDestroyed()).map(item => this.info(item))
    ];
  }

  attach(tabId: number, page: number): BrowserWindowInfo {
    const view = this.viewOf(tabId);
    if (!view || this.auxiliary.has(tabId)) throw new Error('The tab is not available to place in a new window.');
    const window = new BaseWindow({ width: 1060, height: 740, title: 'Waymark', show: false });
    try {
      this.shell().contentView.removeChildView(view);
      window.contentView.addChildView(view);
      const item = { window, view, page };
      this.auxiliary.set(tabId, item);
      const layout = () => {
        const [width, height] = window.getContentSize();
        view.setBounds({ x: 0, y: 0, width, height });
      };
      const title = () => window.setTitle(`${view.webContents.getTitle() || 'New tab'} - Waymark`);
      window.on('resize', layout);
      view.webContents.on('page-title-updated', title);
      window.on('close', event => { event.preventDefault(); this.userClose(tabId); });
      this.moved(tabId);
      layout();
      title();
      view.setVisible(true);
      window.show();
      return this.info(item);
    } catch (error) {
      this.detach(tabId, view);
      if (!window.isDestroyed()) window.destroy();
      if (!this.shell().isDestroyed()) this.shell().contentView.addChildView(view);
      throw error;
    }
  }

  detach(id: number, view: WebContentsView) {
    const attached = this.auxiliary.get(id);
    if (!attached) return false;
    this.auxiliary.delete(id);
    if (!attached.window.isDestroyed()) {
      attached.window.contentView.removeChildView(view);
      attached.window.destroy();
    }
    return true;
  }

  ids() { return [...this.auxiliary.keys()]; }

  bridge() {
    return { windowList:this.list.bind(this), windowAttach:this.attach.bind(this),
      windowAreas:this.workAreas.bind(this), windowPlace:this.place.bind(this) };
  }

  workAreas() {
    const primary = screen.getPrimaryDisplay().id;
    return screen.getAllDisplays().sort((a,b) => Number(b.id === primary) - Number(a.id === primary)).map(d => d.workArea);
  }

  async place(id: number, bounds: WindowRect) {
    const win = [this.shell(), ...[...this.auxiliary.values()].map(item => item.window)].find(w => !w.isDestroyed() && w.id === id);
    if (!win) throw new Error('Window closed');
    const suppress = win.isMinimized() && win.isFocusable();
    if (suppress) win.setFocusable(false);
    try {
      if (win.isFullScreen()) win.setFullScreen(false);
      if (win.isMinimized()) win.restore();
      for (let i = 0; i < 60 && (win.isFullScreen() || win.isMinimized() || win.isMaximized()); i++) {
        if (win.isMaximized() && !win.isFullScreen()) win.unmaximize();
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      if (win.isFullScreen() || win.isMinimized() || win.isMaximized()) throw new Error('Window did not restore');
      win.setBounds(bounds, false);
      return win.getBounds();
    } finally { if (suppress && !win.isDestroyed()) win.setFocusable(true); }
  }

  private info(item: { window: BaseWindow; page: number }): BrowserWindowInfo {
    return { id: item.window.id, kind: 'page', page: item.page, focused: item.window.isFocused() };
  }
}
