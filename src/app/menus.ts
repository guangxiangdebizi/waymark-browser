import { clipboard, Menu, type BrowserWindow, type MenuItemConstructorOptions, type WebContents } from 'electron';
import { randomUUID } from 'node:crypto';
import { applicationMenu } from './macos.js';

export type HistoryStep = 'back' | 'forward' | 'reload' | 'stop' | 'home';

export function normalizeOmniboxInput(input: string): string {
  const value = input.trim();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) return value;
  if (/^(localhost|\d{1,3}(\.\d{1,3}){3})(:\d+)?(\/|$)/.test(value)) return `http://${value}`;
  if (!/\s/.test(value) && /^[^\s/]+\.[a-z]{2,}(:\d+)?(\/.*)?$/i.test(value)) return `https://${value}`;
  return `https://www.bing.com/search?q=${encodeURIComponent(value)}`;
}

export function setApplicationMenu(platform: NodeJS.Platform, t: (key: string, values?: unknown[]) => string): void {
  const template = applicationMenu(platform, key => t(key));
  Menu.setApplicationMenu(template ? Menu.buildFromTemplate(template) : null);
}

export interface MenuCallbacks {
  shell: () => BrowserWindow | undefined;
  homeUrl: string;
  t: (key: string, values?: unknown[]) => string;
  tabIds: () => number[];
  tabProfile: (id: number) => string | undefined;
  tabUrl: (id: number) => string | undefined;
  createUserTab: (token: string, url: string, background?: boolean, profile?: string) => number;
  history: (id: number, action: HistoryStep) => void;
  closeByUser: (id: number) => void;
}

export function showPageContextMenu(
  id: number,
  contents: WebContents,
  params: Electron.ContextMenuParams,
  cb: MenuCallbacks
): void {
  const { t } = cb;
  const win = cb.shell();
  if (!win || win.isDestroyed()) return;
  const items: MenuItemConstructorOptions[] = [];
  if (params.linkURL) {
    items.push(
      { label: t("在新标签页中打开链接"), click: () => cb.createUserTab(randomUUID(), params.linkURL, true, cb.tabProfile(id)) },
      { label: t("复制链接地址"), click: () => clipboard.writeText(params.linkURL) },
      { type: 'separator' }
    );
  }
  if (params.mediaType === 'image' && params.srcURL) {
    items.push(
      { label: t("在新标签页中打开图片"), click: () => cb.createUserTab(randomUUID(), params.srcURL, true, cb.tabProfile(id)) },
      { label: t("复制图片地址"), click: () => clipboard.writeText(params.srcURL) },
      { type: 'separator' }
    );
  }
  if (params.isEditable) {
    items.push(
      { label: t("剪切"), role: 'cut', enabled: params.editFlags.canCut },
      { label: t("复制"), role: 'copy', enabled: params.editFlags.canCopy },
      { label: t("粘贴"), role: 'paste', enabled: params.editFlags.canPaste },
      { label: t("全选"), role: 'selectAll' },
      { type: 'separator' }
    );
  } else if (params.selectionText) {
    const text = params.selectionText.trim().slice(0, 40);
    items.push(
      { label: t("复制"), role: 'copy' },
      {
        label: t("用必应搜索“{0}{1}”", [text, params.selectionText.length > 40 ? '…' : '']),
        click: () => cb.createUserTab(randomUUID(), normalizeOmniboxInput(params.selectionText.replace(/\s+/g, ' ').trim()), false, cb.tabProfile(id)),
      },
      { type: 'separator' }
    );
  }
  items.push(
    { label: t("后退"), enabled: contents.navigationHistory.canGoBack(), click: () => cb.history(id, 'back') },
    { label: t("前进"), enabled: contents.navigationHistory.canGoForward(), click: () => cb.history(id, 'forward') },
    { label: t("重新加载"), click: () => cb.history(id, 'reload') },
    { type: 'separator' },
    { label: t("检查元素"), click: () => contents.inspectElement(params.x, params.y) }
  );
  Menu.buildFromTemplate(items).popup({ window: win });
}

export function showTabContextMenu(id: number, cb: MenuCallbacks): void {
  const { t } = cb;
  const win = cb.shell();
  const url = cb.tabUrl(id);
  if (!win || win.isDestroyed() || url === undefined) return;
  const all = cb.tabIds();
  Menu.buildFromTemplate([
    { label: t("新标签页"), click: () => cb.createUserTab(randomUUID(), cb.homeUrl) },
    { label: t("重新加载"), click: () => cb.history(id, 'reload') },
    { label: t("复制网址"), click: () => clipboard.writeText(url) },
    { label: t("复制此标签页"), click: () => cb.createUserTab(randomUUID(), url, false, cb.tabProfile(id)) },
    { type: 'separator' },
    { label: t("关闭标签页"), click: () => cb.closeByUser(id) },
    { label: t("关闭其他标签页"), enabled: all.length > 1, click: () => all.filter(other => other !== id).forEach(cb.closeByUser) },
  ]).popup({ window: win });
}
