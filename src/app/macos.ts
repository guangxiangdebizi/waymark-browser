import type { Input, MenuItemConstructorOptions } from 'electron';

// Where the desktop shell differs on macOS. Each helper takes the platform, so tests can check every platform's answer;
// on Windows and Linux they return what desktopMain.ts did before macOS was supported.

/**
 * Chromium features switched off. Two so that a covered window keeps drawing its pages (desktopMain.ts explains why):
 * CalculateNativeWinOcclusion is Windows' occlusion tracking; MacWebContentsOcclusion is macOS's, which marks a
 * window's pages hidden while another window covers it.
 *
 * AsyncDns: only on macOS does Electron ask the name server by itself. That is mostly the router, so macOS took it for
 * a search of the local network and asked the person to allow it, seconds after the first start (seen on macOS 15 and
 * 26). The system's own resolver, which Electron uses on Windows and Linux, may ask.
 */
export function disabledFeatures(platform: NodeJS.Platform): string {
  return platform === 'darwin' ? 'CalculateNativeWinOcclusion,MacWebContentsOcclusion,AsyncDns' : 'CalculateNativeWinOcclusion';
}

/**
 * The application menu. Windows and Linux have none: the tab strip is the window's chrome. macOS needs one, since
 * without it Cmd+C/V/X/A/Z do nothing in page fields and Cmd+Q, Cmd+H and Cmd+M do nothing at all. Only standard
 * roles: the tab shortcuts (Cmd+T, Cmd+W, Cmd+R...) stay in desktopMain.ts shortcut(), which sees keys first.
 */
export function applicationMenu(platform: NodeJS.Platform, t: (key: string) => string): MenuItemConstructorOptions[] | null {
  if (platform !== 'darwin') return null;
  return [
    { label: 'Waymark', submenu: [
      { label: t("关于 Waymark"), role: 'about' }, { type: 'separator' },
      { label: t("服务"), role: 'services' }, { type: 'separator' },
      { label: t("隐藏 Waymark"), role: 'hide' }, { label: t("隐藏其他"), role: 'hideOthers' }, { label: t("全部显示"), role: 'unhide' }, { type: 'separator' },
      { label: t("退出 Waymark"), role: 'quit' }
    ] },
    { label: t("编辑"), submenu: [
      { label: t("撤销"), role: 'undo' }, { label: t("重做"), role: 'redo' }, { type: 'separator' },
      { label: t("剪切"), role: 'cut' }, { label: t("复制"), role: 'copy' }, { label: t("粘贴"), role: 'paste' }, { label: t("全选"), role: 'selectAll' }
    ] },
    // No Close item: Cmd+W closes the active tab (shortcut()), never the whole window.
    { label: t("窗口"), role: 'window', submenu: [
      { label: t("最小化"), role: 'minimize' }, { label: t("缩放"), role: 'zoom' }, { type: 'separator' }, { label: t("前置全部窗口"), role: 'front' }
    ] }
  ];
}

/** Colours of the window controls Windows and Linux draw over the tab strip; macOS has no such overlay (and no setTitleBarOverlay). */
export function titleBarOverlay(platform: NodeJS.Platform, dark: boolean): { color: string; symbolColor: string; height: number } | undefined {
  if (platform === 'darwin') return undefined;
  return { color: dark ? '#1b1c22' : '#e9ebf2', symbolColor: dark ? '#e6e7ee' : '#3b3d4a', height: 40 };
}

/**
 * The main window's title bar: hidden, with the system's window controls over the 40 px tab strip. On macOS the
 * traffic lights are placed in the middle of the strip, whose left padding (shell.css, html.mac) keeps tabs from under them.
 */
export function titleBar(platform: NodeJS.Platform, dark: boolean) {
  if (platform === 'darwin') return { titleBarStyle: 'hidden' as const, trafficLightPosition: { x: 14, y: 13 } };
  return { titleBarStyle: 'hidden' as const, titleBarOverlay: titleBarOverlay(platform, dark) };
}

/**
 * Back and forward from the keyboard: Alt+Left/Right on Windows and Linux; Cmd+[ and Cmd+] on macOS, where
 * Option+Left/Right moves the caret by a word in text fields and has to reach the page.
 */
export function historyShortcut(input: Pick<Input, 'key' | 'alt' | 'meta'>, platform: NodeJS.Platform): 'back' | 'forward' | undefined {
  if (platform === 'darwin') return !input.meta ? undefined : input.key === '[' ? 'back' : input.key === ']' ? 'forward' : undefined;
  if (input.alt && input.key === 'ArrowLeft') return 'back';
  if (input.alt && input.key === 'ArrowRight') return 'forward';
  return undefined;
}
