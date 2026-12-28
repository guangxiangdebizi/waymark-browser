import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Actor } from '../../src/audit/Actor.js';
import { AuditLog } from '../../src/audit/AuditLog.js';
import { BrowserRuntime } from '../../src/browser/BrowserRuntime.js';
import { createCapabilities } from '../../src/capabilities/local.js';
import { ChallengeBroker } from '../../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../../src/config.js';
import type { AppConfig } from '../../src/types.js';

/** The real runtime with its challenge broker, on folders of its own. */
export interface Stand { runtime: BrowserRuntime; challenges: ChallengeBroker; config: AppConfig; dir: string; close(): Promise<void> }
export const AGENT: Actor = { agent: 'challenge-bench', session: 'challenge-bench', source: 'declared', transport: 'mcp-session', pace: 'fast' };

export async function startStand(headless: boolean, adjust: (config: AppConfig) => void = () => undefined): Promise<Stand> {
  const dir = mkdtempSync(join(tmpdir(), 'wm-challenge-bench-')), config = loadConfig('server', { quiet: true });
  Object.assign(config.browser, { headless, userDataDir: join(dir, 'profile') });
  config.settingsFile = join(dir, 'settings.json');
  config.audit = { ...config.audit, directory: join(dir, 'audit'), captureScreenshots: false };
  config.taskDirectory = join(dir, 'tasks');
  config.browser.ambientMouse.enabled = false;
  adjust(config);
  const capabilities = await createCapabilities(config), runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities), challenges = new ChallengeBroker(runtime, config, capabilities);
  await runtime.launch();
  return {
    runtime, challenges, config, dir,
    close: async () => { await runtime.close().catch(() => undefined); await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => undefined); }
  };
}

export interface Site { base: string; other: string; received: Array<{ path: string; body: string; at: number }>; close(): Promise<void> }
/** Answers GET with the page `route` has for a path; whatever is posted is kept. `answer` says what the poster sees. */
export async function startSite(route: (path: string) => string | undefined, answer: (path: string, body: string) => string = () => 'ok'): Promise<Site> {
  const received: Site['received'] = [];
  const html = (res: ServerResponse, text: string) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(text); };
  const server = createServer((req: IncomingMessage, res) => {
    const path = decodeURIComponent(new URL(req.url!, 'http://x').pathname);
    if (req.method === 'POST') { let body = ''; req.on('data', part => { body += part; }).on('end', () => { received.push({ path, body, at: Date.now() }); html(res, answer(path, body)); }); return; }
    const found = route(path);
    if (found === undefined) { res.writeHead(404); res.end(); } else html(res, found);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${port}`, other: `http://localhost:${port}`, received, close: async () => { server.closeAllConnections(); await new Promise(done => server.close(done)); } };
}
