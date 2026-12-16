import { app, BrowserWindow, ipcMain, Menu, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';

// This executable has no runtime, HTTP listener, CDP endpoint, browser storage or general shell IPC.
if (!process.send || app.commandLine.hasSwitch('remote-debugging-port') ||
    app.commandLine.hasSwitch('remote-debugging-pipe')) app.exit(1);
const root = dirname(fileURLToPath(import.meta.url));
app.setPath('userData', join(app.getPath('userData'), 'local-password-panel'));
process.once('disconnect', () => app.quit());
app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  const win = new BrowserWindow({
    width: 480, height: 700, minWidth: 320, minHeight: 380, show: false,
    webPreferences: {
      partition: 'waymark-password-panel', preload: join(root, 'panel-preload.cjs'),
      devTools: false, sandbox: true, contextIsolation: true, nodeIntegration: false,
      spellcheck: false, webSecurity: true
    }
  });
  const contents = win.webContents;
  const url = pathToFileURL(join(root, '../shell/login.html'));
  url.searchParams.set('lang', process.argv.includes('--wm-zh') ? 'zh-CN' : 'en');
  const allowed = (e: IpcMainInvokeEvent | IpcMainEvent) =>
    !contents.isDestroyed() && e.sender === contents && e.senderFrame === contents.mainFrame && e.senderFrame.url === url.href;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', event => event.preventDefault());
  contents.on('will-attach-webview', event => event.preventDefault());
  contents.session.setPermissionRequestHandler((_c, _p, cb) => cb(false));
  contents.session.setPermissionCheckHandler(() => false);
  let pending: { id: string; resolve: (value: unknown) => void } | undefined;
  ipcMain.handle('panel:run', (event, input: unknown) => {
    if (!allowed(event) || pending) throw new Error('Panel unavailable');
    return new Promise(resolve => {
      pending = { id: randomUUID(), resolve };
      process.send!({ id: pending.id, input });
    });
  });
  ipcMain.on('panel:close', event => { if (allowed(event)) win.close(); });
  process.on('message', (message: { id?: string; state?: unknown; op?: string }) => {
    if (contents.isDestroyed()) return;
    if (message.op === 'change') contents.send('panel:change');
    if (message.op === 'focus') { win.show(); win.focus(); }
    if (pending && message.id === pending.id) { pending.resolve(message.state); pending = undefined; }
  });
  win.on('closed', () => app.quit());
  win.once('ready-to-show', () => win.show());
  await win.loadURL(url.href);
}).catch(() => app.exit(1));
