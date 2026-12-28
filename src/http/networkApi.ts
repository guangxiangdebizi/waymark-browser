import type { Express, Request, Response } from 'express';
import { LOCAL_UI_ACTOR, runAs } from '../audit/Actor.js';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { errorPayload, WaymarkError } from '../errors.js';

/** The proxy pool for the console: the same actions as the MCP tool `network`, with the same bodies. */
export function attachNetworkApi(app: Express, runtime: BrowserRuntime): void {
  const answer = async (res: Response, request: unknown, force = false) => {
    res.set('Cache-Control', 'no-store');
    try { res.json(await runAs(LOCAL_UI_ACTOR, () => runtime.network(request, { force }))); }
    catch (error) {
      // A plain error may name an address; only what Waymark says itself goes out.
      const known = error instanceof WaymarkError || error instanceof Error && error.name === 'ProfileConfigError';
      res.status(known ? 400 : 500).json(known ? errorPayload(error) : { error: 'The proxy pool did not answer.' });
    }
  };
  app.get('/api/network', (_req: Request, res) => answer(res, { action: 'status' }));
  app.post('/api/network', (req: Request, res) => answer(res, req.body, req.query.force === '1'));
}
