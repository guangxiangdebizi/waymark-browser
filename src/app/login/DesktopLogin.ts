import { app, ipcMain, safeStorage, webContents, type WebContents } from 'electron';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isAnonymousProfile } from '../../profiles.js';
import type { AppConfig } from '../../types.js';
import { desktopEnv } from '../desktopEnv.js';
import { LoginBroker } from './Broker.js';
import type { BoundTab } from './target.js';

interface DesktopOptions {
  config: AppConfig;
  shell(): WebContents | undefined;
  active(): number;
  tab(id: number): BoundTab | undefined;
}

export function desktopLogin(options: DesktopOptions) {
  let panel: ChildProcess | undefined;
  const post = (child: ChildProcess | undefined, value: object) => {
    if (child?.connected) child.send(value, () => {});
  };
  const broker = new LoginBroker(app.getPath('userData'), safeStorage, () => post(panel, { op: 'change' }));
  const tab = (id?: number) => {
    const current = id && options.tab(id);
    if (!current || isAnonymousProfile(options.config, current.profile)) return;
    return current;
  };
  const driver = broker.driver(handle => () => {
    const local = typeof handle === 'string';
    const target = tab(local ? webContents.fromDevToolsTargetId(handle)?.id : handle.shellId);
    if (!target) return;
    if ('page' in target) return !local && target.page === handle.page ? target : undefined;
    return local ? target : undefined;
  });

  async function open() {
    if (panel?.connected) { post(panel, { op: 'focus' }); return true; }
    if (app.isPackaged) return false;
    const id = options.active();
    const closed = new AbortController();
    const session = broker.panel(() => options.active() === id ? tab(id) : undefined, closed.signal);
    const file = fileURLToPath(new URL('./panel.js', import.meta.url));
    const child = spawn(process.execPath, [file, ...(/^zh/i.test(options.config.uiLanguage ?? '') ? ['--wm-zh'] : [])], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true, env: desktopEnv()
    });
    panel = child;
    const release = () => { closed.abort(); if (panel === child) panel = undefined; };
    child.once('error', release);
    child.once('exit', release);
    child.once('disconnect', release);
    child.on('message', async ({ id, input }: { id: string; input: unknown }) => {
      if (panel !== child || typeof id !== 'string') return;
      try { post(child, { id, state: await (await session)(input) }); }
      catch { post(child, { id, state: { enabled: false, autoSave: false, available: false, accounts: [] } }); }
    });
    return true;
  }

  ipcMain.handle('login:open', (event, user: boolean) => {
    const sender = options.shell();
    if (!user || !sender || sender !== event.sender || sender.mainFrame !== event.senderFrame) return false;
    return open();
  });
  app.on('before-quit', () => { broker.policy.invalidate(); if (panel?.connected) panel.disconnect(); });
  return { loginSettings: broker.policy.settings, loginDriver: () => driver };
}
