import { app, powerMonitor } from 'electron';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { CLOSES_WITHIN_MS } from './exitGuard.js';

export interface LifecycleMonitorDeps {
  getRuntime: () => BrowserRuntime | undefined;
  /** Settled when the start is over, whichever way. What `shutdownRuntime` has to close is known only then. */
  started: Promise<void>;
  shutdownRuntime: () => Promise<void> | undefined;
  closeNetworkPool: () => Promise<void>;
  releaseLock: () => void;
  /** From here on the process only has to end; something else sees to it that it does. */
  endIfItHangs: () => void;
  onDisconnecting: () => void;
}

/** The last step of a start opens the home page and gives it eight seconds (boot.ts). A quit waits no longer than this for it. */
const START_ENDS_MS = 10_000;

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

  // A quit is asked for more than once: by the runtime that closes its browser, by the last window, by a person who does
  // not want to wait. Only one that comes after the closing is let through. The others used to end the process in the
  // middle of it, and what comes after the browser was left undone (#397).
  let state: 'open' | 'closing' | 'closed' = 'open';
  app.on('before-quit', event => {
    if (state === 'closed') return;
    event.preventDefault();
    if (state === 'closing') return;
    state = 'closing';
    deps.onDisconnecting();
    const rt = deps.getRuntime(), since = Date.now(), closed = (async () => {
      // It answers, so it can be asked to close, a moment before its start is over (#363).
      if (rt) await Promise.race([deps.started.catch(() => undefined), new Promise(done => setTimeout(done, START_ENDS_MS))]);
      await Promise.allSettled([deps.shutdownRuntime(), deps.closeNetworkPool()]);
      rt?.audit.record({ action: 'app.closed', status: 'success', detail: { durationMs: Date.now() - since } });
      // Flush any trailing audit records emitted while networkPool tore down before releasing the userData lock.
      await rt?.audit.flush().catch(() => undefined);
    })();
    void Promise.race([closed.catch(() => undefined), new Promise(done => setTimeout(done, CLOSES_WITHIN_MS))]).finally(() => {
      state = 'closed';
      deps.endIfItHangs();
      deps.releaseLock();
      app.quit();
    });
  });

  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => app.quit());
  app.on('window-all-closed', () => app.quit());
}
