import type { Express } from 'express';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { RECORD_ACTIONS, type RecordArgs } from '../browser/netlog/recordActions.js';
import { errorPayload, WaymarkError } from '../errors.js';

/** The network record for the command line: the same actions and answers as the MCP tool `audit` (docs/network-record.md). */
export function attachNetlogApi(app: Express, runtime: BrowserRuntime): void {
  app.post('/api/requests', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const args = req.body as RecordArgs;
    if (!RECORD_ACTIONS.includes(args?.action)) { res.status(400).json({ error: `action is one of ${RECORD_ACTIONS.join(', ')}`, code: 'USAGE' }); return; }
    try { res.json(await runtime.record(args)); }
    catch (error) {
      const known = error instanceof WaymarkError || error instanceof Error && error.name === 'ProfileConfigError';
      res.status(known ? 400 : 500).json(known ? errorPayload(error) : { error: 'The network record could not be read.' });
    }
  });
}
