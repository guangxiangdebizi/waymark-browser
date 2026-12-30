import type { Express, NextFunction, Request, Response } from 'express';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runtimeBuildInfo } from '../core/buildInfo.js';
import { pageZone } from '../core/readerClock.js';
import type { AppConfig } from '../types.js';
import { withToolProfile } from '../tasks/clientAddress.js';
import { CONSOLE_POLICY, consoleHtml, CONSOLE_SCRIPTS } from './console.js';
import { pageCatalog } from '../i18n.js';

/**
 * Mounts the 0.9 console on the cockpit server (src/server.ts calls this before its own page routes):
 *   GET /home                  the console SPA (also the new-tab page); ?mock=1 runs it on src/web/mock/*.json
 *   GET /assets/console.js     its script; /assets/clients.js the client colours shared with the shell
 *   GET /assets/i18n/:locale.js  one language's messages as globalThis.WaymarkCatalog (src/app/shell/i18n/<locale>.json)
 *   GET /assets/mock/:name     the mock JSON files (dev builds only: read from src/web/mock when it exists)
 *   GET /agents, /insights, /audit  redirected into the console (DESIGN_0.9 section 2, last line);
 *       ?classic=1 keeps the 0.8 page for one more version, handled by the existing routes.
 */
export function mountConsole(app: Express, config: AppConfig): void {
  const here = dirname(fileURLToPath(import.meta.url));
  const shellDir = join(here, '..', 'app', 'shell');
  const mockDir = [join(here, 'mock'), join(here, '..', '..', 'src', 'web', 'mock')].find(dir => existsSync(dir));
  const mcp = () => withToolProfile(`http://${config.server.host}:${config.server.port}/mcp`);

  for (const name of CONSOLE_SCRIPTS) {
    app.get(`/assets/${name}`, (_req, res) => res.type('application/javascript').send(readFileSync(join(shellDir, name), 'utf8')));
  }
  app.get('/assets/i18n/:file', (req, res) => {
    const name = String(req.params.file);
    if (!/^[A-Za-z-]{2,10}\.js$/.test(name)) { res.status(404).json({ error: 'not found' }); return; }
    // An unknown language gets English: normalize() never invents a catalog.
    const body = JSON.stringify(pageCatalog(name.slice(0, -3))).replace(/</g, '\\u003c').replace(/\u2028|\u2029/g, char => char === '\u2028' ? '\\u2028' : '\\u2029');
    res.type('application/javascript').set('Cache-Control', 'no-cache').send(`globalThis.WaymarkCatalog=${body};`);
  });
  app.get('/assets/mock/:name', (req, res) => {
    const name = String(req.params.name);
    if (!mockDir || !/^[a-z-]+\.json$/.test(name)) { res.status(404).json({ error: 'not found' }); return; }
    const path = resolve(mockDir, name);
    if (!path.startsWith(resolve(mockDir)) || !existsSync(path)) { res.status(404).json({ error: 'not found' }); return; }
    res.type('application/json').send(readFileSync(path, 'utf8'));
  });
  app.get('/home', (_req, res) => {
    res.set({ 'Cache-Control': 'no-store', 'Content-Security-Policy': CONSOLE_POLICY }).type('html').send(consoleHtml(config.uiLanguage, { mcp: mcp(), quickLinks: config.home?.quickLinks, timezone: pageZone(config) || undefined, version: runtimeBuildInfo().version }));
  });
  const into = (hash: string) => (req: Request, res: Response, next: NextFunction) => {
    if (req.query.classic === '1') { next(); return; }
    // waymark-window=1 keeps a page out of the agent-controllable page list; it stays on the redirect.
    res.redirect('/home' + (req.query['waymark-window'] === '1' ? '?waymark-window=1' : '') + hash);
  };
  app.get('/agents', into('#/history'));
  app.get('/insights', into('#/insights'));
  app.get('/audit', into('#/history'));
}
