import { BrowserWindow, ipcMain, screen } from 'electron';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { uiSession } from './personaApplier.js';
import { clearActivePill, getActiveToastState, renderHandoffPillHtml, setActivePill, triggerToastAction, type HandoffPillOptions } from './handoffPill.js';

export { getActiveToastState, triggerToastAction, type HandoffPillOptions };

const __dirname = dirname(fileURLToPath(import.meta.url));
let activeCard: BrowserWindow | undefined;
let activeTimer: ReturnType<typeof setTimeout> | undefined;
let ipcBound = false;

function closeCardWindow(): void {
  clearTimeout(activeTimer);
  activeTimer = undefined;
  if (activeCard && !activeCard.isDestroyed()) activeCard.close();
  activeCard = undefined;
}

function ensureToastIpc(): void {
  if (ipcBound) return;
  ipcBound = true;
  for (const [channel, action] of [
    ['waymark-toast:open', 'open'],
    ['waymark-toast:resolve', 'resolve'],
    ['waymark-toast:cancel', 'cancel'],
    ['waymark-toast:close', 'close']
  ] as const) {
    ipcMain.on(channel, event => {
      if (!activeCard || activeCard.isDestroyed() || event.sender !== activeCard.webContents) return;
      closeCardWindow();
      triggerToastAction(action);
    });
  }
}

export function dismissToastCard(onlyHelpId?: string): void {
  if (!clearActivePill(onlyHelpId)) return;
  closeCardWindow();
}

export function showToastCard(
  titleOrOptions: string | HandoffPillOptions,
  body?: string,
  onOpen?: () => void,
  helpId?: string
): void {
  const opts: HandoffPillOptions = typeof titleOrOptions === 'string'
    ? { title: titleOrOptions, body: body ?? '', onOpen: onOpen ?? (() => undefined), helpId }
    : titleOrOptions;
  ensureToastIpc();
  dismissToastCard();
  setActivePill(opts);
  const area = screen.getPrimaryDisplay().workArea;
  const width = 420, height = 136;
  const win = new BrowserWindow({
    width, height,
    x: Math.max(area.x + 12, area.x + area.width - width - 16),
    y: Math.max(area.y + 12, area.y + area.height - height - 16),
    frame: false, resizable: false, movable: false, minimizable: false, maximizable: false,
    alwaysOnTop: true, skipTaskbar: true, focusable: true, show: false,
    backgroundColor: '#161922',
    webPreferences: { preload: join(__dirname, 'toast-preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false, session: uiSession() }
  });
  activeCard = win;
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  void win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(renderHandoffPillHtml(opts)) + '#waymark-window=1');
  win.once('ready-to-show', () => {
    if (!win.isDestroyed()) win.showInactive();
  });
  win.on('closed', () => { if (activeCard === win) activeCard = undefined; });
  activeTimer = setTimeout(() => dismissToastCard(), 60_000).unref();
}
