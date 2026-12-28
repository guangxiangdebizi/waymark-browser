import type { Express, Request, RequestHandler } from 'express';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { arrangeWindows, layouts } from '../browser/WindowLayout.js';
import type { ServerHooks } from '../core/ports.js';
import type { AppConfig } from '../types.js';
import { isLocalProgram } from './lifecycleApi.js';

/**
 *   POST /api/windows        {kind} opens the window of the agents or the insights, {action: 'arrange'} puts all windows in order
 *   POST /api/window/show    {section?} the window comes forward, with that part of the console when one is named
 *   POST /api/window/yield   {at, port} the Waymark at that port has had the window of this computer since then
 *
 * The last two are for programs of this computer: `waymark start` when Waymark runs already, and the Waymarks that share
 * one window (app/sharedWindow.ts, #338). They need no token, because these do not have it and no data goes along.
 */
export function attachWindowApi(app: Express, { host, port }: AppConfig['server'], { openWindow, focusWindow, yieldWindow, onScreen, windows }: ServerHooks, runtime: BrowserRuntime): void {
  app.post('/api/windows', async (req, res) => {
    if (req.body?.action === 'arrange') {
      const layout = req.body.layout ?? 'grid';
      if (!layouts.includes(layout)) return void res.status(400).json({ error: 'Choose grid, columns or cascade. No windows moved.' });
      const result = await arrangeWindows(runtime.externalWindowPages(), layout, windows);
      runtime.audit.record({ action: 'windows', status: result.complete ? 'success' : 'warning', detail: { action: 'arrange', layout, arranged: result.arranged } });
      return void res.json(result);
    }
    const kind = req.body?.kind === 'insights' ? 'insights' : 'agents';
    const opened = openWindow ? await openWindow(kind, typeof req.body?.query === 'string' ? req.body.query : undefined) : false;
    res.json({ ok: true, opened, url: `http://${host}:${port}/${kind}` });
  });
  const local = (answer: (body: Record<string, unknown>) => object | Promise<object>): RequestHandler => async (req: Request, res) => {
    if (!isLocalProgram(req)) { res.status(403).json({ error: 'Local programs only' }); return; }
    res.json({ ok: true, ...await answer((req.body ?? {}) as Record<string, unknown>) });
  };
  app.post('/api/window/show', local(async ({ section }) => {
    // Whoever asked would wait for a window that no screen shows.
    const window = Boolean(focusWindow) && await (onScreen?.() ?? true);
    if (window) focusWindow!(typeof section === 'string' ? section.slice(0, 200) : undefined);
    return { window };
  }));
  app.post('/api/window/yield', local(({ at, port: from }) => typeof at === 'number' && typeof from === 'number' ? yieldWindow?.(at, from) ?? {} : {}));
}
