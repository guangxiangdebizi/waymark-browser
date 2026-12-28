import { BaseWindow, type BrowserWindow } from 'electron';
import { execFile } from 'node:child_process';

/**
 * Whether a person can see the windows of this process. Session 0 of Windows holds services and remote shells: a Waymark
 * started there has a window as everywhere, and no screen shows it.
 */
export const onScreen = (): Promise<boolean> => process.platform !== 'win32' ? Promise.resolve(true) : new Promise(done => {
  execFile('tasklist', ['/FI', `PID eq ${process.pid}`, '/FO', 'CSV', '/NH'], { encoding: 'latin1', windowsHide: true, timeout: 5000 }, (error, said) => done(Boolean(error) || !/^"[^"]*","\d+","[^"]*","0"/m.test(said)));
});

/**
 * Takes a window off the desktop while its pages go on as if it were there (#338).
 *
 * BrowserWindow.hide() tells Chromium that nobody sees the window, and so does minimising it. From then on no frame of a
 * page is presented, and what waits for one waits in vain: a page has no first paint, animation frames come once a
 * second, and a DevTools screenshot of a page at rest never comes (Electron 45). Chrome's own headless mode therefore
 * keeps the window hidden from Windows only, and Chromium believes that it is there. Here Windows does that by itself:
 * with a window that is minimised it hides those that belong to it and asks nobody. So the window is given to one that
 * cannot be seen, and that one is minimised.
 */
export class OffDesktop {
  private holder?: BaseWindow;
  private taskbar = false;

  get minimized(): boolean { return this.taskbar; }

  /** A normal taskbar window owns the button. Chromium must restore its own window before the owner hides it. */
  minimize(window: BrowserWindow, icon: string, prepare: (holder: BaseWindow) => void, restore: () => void): void {
    if (this.holder || window.isDestroyed() || !window.isMinimized()) return;
    const holder = this.holder = new BaseWindow({ ...window.getNormalBounds(), title: window.getTitle(), icon, show: false, opacity: 0 });
    this.taskbar = true;
    prepare(holder);
    window.setOpacity(0);
    window.setSkipTaskbar(true);
    window.restore();
    (window as BaseWindow).setParentWindow(holder);
    holder.showInactive();
    holder.minimize();
    window.setOpacity(1);
    holder.on('restore', () => {
      if (this.holder === holder && !window.isDestroyed()) restore();
    });
    holder.on('close', event => {
      if (this.holder !== holder || window.isDestroyed()) return;
      event.preventDefault();
      window.close();
    });
    const closed = () => { if (this.holder === holder) this.release(window); };
    window.once('closed', closed);
    holder.once('closed', () => window.off('closed', closed));
  }

  title(value: string): void {
    if (this.taskbar && this.holder && !this.holder.isDestroyed()) this.holder.setTitle(value);
  }

  static readonly works = process.platform === 'win32';

  put(window: BrowserWindow): void {
    if (this.taskbar) this.release(window);
    if (this.holder) return;
    // A tool window is in no list of windows. Minimised it would stand as a small bar above the taskbar: it has no colour, and the mouse goes through it.
    const holder = this.holder = new BaseWindow({ x: 0, y: 0, width: 1, height: 1, show: false, frame: false, type: 'toolbar', skipTaskbar: true, focusable: false, opacity: 0 });
    holder.setIgnoreMouseEvents(true);
    // One that was not shown yet, or is minimised, has to be there for Chromium first. Nobody sees that either.
    const unseen = !window.isVisible();
    if (unseen) window.setOpacity(0);
    (window as BaseWindow).setParentWindow(holder); // with an owner it has no button on the taskbar
    if (unseen) window.showInactive();
    holder.showInactive();
    holder.minimize();
    if (unseen) window.setOpacity(1);
  }

  /** The window is its own again and can be shown. */
  release(window: BrowserWindow): void {
    const holder = this.holder;
    if (!holder) return;
    this.holder = undefined;
    if (this.taskbar && !window.isDestroyed()) window.setSkipTaskbar(false);
    this.taskbar = false;
    // First the window, then its holder: Windows ends the windows of a window that ends.
    if (!window.isDestroyed()) window.setParentWindow(null);
    if (!holder.isDestroyed()) holder.destroy();
  }
}
