import { createServer, type Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from 'playwright-core';
import { AuditLog } from '../../src/audit/AuditLog.js';
import { BrowserRuntime } from '../../src/browser/BrowserRuntime.js';
import { createCapabilities } from '../../src/capabilities/local.js';
import { evalInRefWorld, REGISTRY_SOURCE } from '../../src/browser/perception/refWorld.js';
import { loadConfig } from '../../src/config.js';
import type { AppConfig } from '../../src/types.js';

export interface PerceptionHarness {
  runtime: BrowserRuntime;
  dir: string;
  capabilities: Awaited<ReturnType<typeof createCapabilities>>;
  /** http://127.0.0.1:PORT; the same server answers on localhost, which is another site to the browser. */
  base: string;
  otherSite: string;
  /** What pages sent to the server with POST, in order. */
  posts: { url: string; body: string }[];
  open(path: string): Promise<{ id: number; page: Awaited<ReturnType<BrowserRuntime['getPage']>> }>;
  close(): Promise<void>;
}

/** A site with a state of its own, for fixtures where one tab changes what another shows. */
export type Site = (request: { method: string; url: string; body: URLSearchParams; cookie: string }) => { html?: string; json?: unknown; delayMs?: number; status?: number; headers?: Record<string, string> };

/** A headless runtime and a local server for fixtures that reproduce page structures. */
export async function perceptionHarness(pages: Record<string, string> | Site, adjust: (config: AppConfig) => void = () => undefined): Promise<PerceptionHarness> {
  const dir = mkdtempSync(join(tmpdir(), 'wm-perception-'));
  const posts: PerceptionHarness['posts'] = [];
  const server: Server = createServer(async (req, res) => {
    const post = { url: req.url ?? '/', body: '' };
    if (req.method === 'POST') {
      posts.push(post);
      for await (const part of req) post.body += part;
    }
    if (typeof pages === 'function') {
      const { html = '', json, delayMs = 0, status = 200, headers = {} } = pages({ method: req.method ?? 'GET', url: post.url, body: new URLSearchParams(post.body), cookie: req.headers.cookie ?? '' });
      if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
      if (json !== undefined) { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers }); res.end(JSON.stringify(json)); return; }
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers });
      res.end(`<!doctype html><html><head><meta charset="utf-8"></head>${html}</html>`);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(`<!doctype html><html><head><meta charset="utf-8"></head>${(pages[req.url ?? '/'] ?? '<body></body>').replaceAll('OTHER_SITE', `http://localhost:${(server.address() as { port: number }).port}`)}</html>`);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  // A copy: what profiles there are is read once for each config object.
  const config = { ...loadConfig('server', { quiet: true }) };
  Object.assign(config.browser, { headless: true, userDataDir: join(dir, 'profile'), restoreWorkspace: false, settleMs: 20 });
  config.browser.ambientMouse.enabled = false;
  // The fixtures stand for sites of the open web, not for pages of this machine, whose input would be brisk (#101).
  config.browser.inputRules = [{ origin: '*', tier: 'standard_web' }];
  config.settingsFile = join(dir, 'settings.json');
  config.audit.directory = join(dir, 'audit');
  config.audit.captureScreenshots = false;
  config.challenge.ocrPrewarm = 'off';
  config.uploads = { ...config.uploads, allowedRoots: [dir] };
  adjust(config);
  const capabilities = await createCapabilities(config);
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities);
  const base = `http://127.0.0.1:${port}`;
  return {
    runtime, dir, capabilities, base, posts, otherSite: `http://localhost:${port}`,
    open: async path => {
      const { id } = await runtime.tabs('new', undefined, base + path) as { id: number };
      return { id, page: await runtime.getPage(id) };
    },
    close: async () => {
      await runtime.close();
      server.closeAllConnections();
      server.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined);
    }
  };
}

/** The ref a snapshot gave to the element a CSS selector finds; '' when it has none. The page itself does not know. */
export const refAt = (page: Page, selector: string) => evalInRefWorld<string>(page, `(() => {${REGISTRY_SOURCE} return registry.of.get(document.querySelector(${JSON.stringify(selector)})) ?? ''; })()`);
/** The snapshot's element lines, without the header. */
export const refLines = (text: string) => text.split('\n').filter(line => line.startsWith('[ref='));
/** The one ref whose line matches; fails with the snapshot when there is none or more than one. */
export function refOf(text: string, pattern: RegExp): string {
  const found = refLines(text).filter(line => pattern.test(line));
  if (found.length !== 1) throw new Error(`${found.length} lines match ${pattern}:\n${text}`);
  return /^\[ref=(e\d+)\]/.exec(found[0])![1];
}
