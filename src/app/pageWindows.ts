import { BaseWindow, type BrowserWindow, type WebContentsView } from 'electron';
import type { BrowserWindowInfo, WindowPort } from '../browser/WindowPort.js';

export class PageWindows implements WindowPort {
  private readonly auxiliary = new Map<number, { window: BaseWindow; view: WebContentsView; page: number }>();

  constructor(private readonly shell: () => BrowserWindow, private readonly viewOf: (id: number) => WebContentsView | undefined,
    private readonly moved: (id: number) => void, private readonly userClose: (id: number) => void) {}

  has(id: number) { return this.auxiliary.has(id); }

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
      ...(!main.isDestroyed() ? [{ id: main.id, kind: 'main' as const, focused: main.isFocused() }] : []),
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

  private info(item: { window: BaseWindow; page: number }): BrowserWindowInfo {
    return { id: item.window.id, kind: 'page', page: item.page, focused: item.window.isFocused() };
  }
}
