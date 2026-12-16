import { app, powerMonitor } from 'electron';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';

export interface LifecycleMonitorDeps {
  getRuntime: () => BrowserRuntime | undefined;
  shutdownRuntime: () => Promise<void> | undefined;
  releaseLock: () => void;
  onDisconnecting: () => void;
}

/**
 * Issue #16: Hooks OS suspend/resume (`powerMonitor`) and graceful shutdown into `BrowserRuntime`.
 * Unlocking the screen is no wake by itself: agents kept working behind the lock, and their connections stay.
 */
export function installAppLifecycleMonitor(deps: LifecycleMonitorDeps): void {
  app.whenReady().then(() => {
    try {
      powerMonitor.on('suspend', () => {
        deps.getRuntime()?.onSystemSuspend('power_monitor_suspend');
      });
      powerMonitor.on('resume', () => {
        void deps.getRuntime()?.onSystemResume('power_monitor_resume');
      });
      powerMonitor.on('unlock-screen', () => {
        const rt = deps.getRuntime();
        if (rt?.lifecycleState.state === 'suspended') void rt.onSystemResume('unlock_screen_after_suspend');
      });
    } catch { /* headless / unsupported platform */ }
  }).catch(() => undefined);

  let shuttingDown = false;
  app.on('before-quit', event => {
    if (shuttingDown) return;
    shuttingDown = true;
    deps.onDisconnecting();
    event.preventDefault();
    void (async () => {
      const rt = deps.getRuntime();
      await Promise.allSettled([deps.shutdownRuntime()]);
      await rt?.audit.flush().catch(() => undefined);
    })().finally(() => {
      deps.releaseLock();
      app.quit();
    });
  });

  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => app.quit());
  app.on('window-all-closed', () => app.quit());
}
