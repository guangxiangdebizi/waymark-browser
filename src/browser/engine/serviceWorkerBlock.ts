import type { BrowserContext, CDPSession, Page } from 'playwright-core';

/**
 * `serviceWorkers: "block"` on a Chromium context Waymark did not create with Playwright's own option (#155): the
 * browser is started by Waymark and reached over DevTools, so the context is the browser's default one.
 *
 * - A new registration is refused the way a browser without workers refuses it (a rejected promise with SecurityError),
 *   in every frame, before the page's own scripts run.
 * - Each page asks DevTools to bypass Service Workers (Network.setBypassServiceWorker), so a worker registered in an
 *   earlier run of the profile does not answer requests either: they go to the network, where interception sees them.
 */
export const BLOCK_SERVICE_WORKERS_SCRIPT = `(() => {
  const Container = globalThis.ServiceWorkerContainer;
  if (!Container) return;
  const register = function register() { return Promise.reject(new DOMException('Service Workers are blocked for this browser profile.', 'SecurityError')); };
  Object.defineProperty(Container.prototype, 'register', { value: register, writable: true, configurable: true });
})();`;

export async function blockServiceWorkers(context: BrowserContext): Promise<void> {
  await context.addInitScript(BLOCK_SERVICE_WORKERS_SCRIPT);
  // The bypass lasts as long as the session that asked for it, so each session stays with its page.
  const sessions = new WeakMap<Page, CDPSession>();
  const bypass = async (page: Page) => {
    if (sessions.has(page) || page.isClosed()) return;
    try {
      const session = await context.newCDPSession(page);
      sessions.set(page, session);
      await session.send('Network.enable');
      await session.send('Network.setBypassServiceWorker', { bypass: true });
    } catch { /* a page that closed meanwhile */ }
  };
  context.on('page', page => void bypass(page));
  await Promise.all(context.pages().map(bypass));
}
