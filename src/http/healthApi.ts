import type { Express } from 'express';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { errorPayload } from '../errors.js';

/**
 * GET /api/health (issue #11): always on, never behind WAYMARK_MEMORY_BENCH and never refused as busy. Process counts
 * come from Electron's app.getAppMetrics() in the desktop app and from a DevTools target census otherwise.
 */
export function attachHealthApi(app: Express, runtime: BrowserRuntime): void {
  app.get('/api/health', async (_req, res) => {
    try { res.json(await runtime.health()); }
    catch (error) { res.status(500).json({ ok: false, ...errorPayload(error) }); }
  });
}
