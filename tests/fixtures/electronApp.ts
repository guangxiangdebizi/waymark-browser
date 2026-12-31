import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Duplex } from 'node:stream';
import electronPath from 'electron';
import { chromium, type Browser, type Page } from 'playwright-core';
import { desktopEnv } from '../../src/app/desktopEnv.js';
import { removeDir } from './removeDir.js';

export const sleep = (ms: number) => new Promise<void>(done => setTimeout(done, ms));

export async function until<T>(what: string, check: () => T | undefined | false | null | Promise<T | undefined | false | null>, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { const value = await check(); if (value) return value; await sleep(100); }
  throw new Error(`timed out waiting for ${what}`);
}

/** Local pages by path. `upgrade` answers WebSocket handshakes. */
export async function servePages(pages: Record<string, string>, upgrade?: (request: IncomingMessage, socket: Duplex) => void): Promise<{ url: string; server: Server }> {
  const server = createServer((request, response) => {
    const page = pages[(request.url ?? '/').split('?')[0]];
    response.statusCode = page === undefined ? 404 : 200;
    response.setHeader('content-type', 'text/html; charset=utf-8');
    response.end(`<!doctype html>${page ?? ''}`);
  });
  if (upgrade) server.on('upgrade', upgrade);
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  return { server, url: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
}

export interface LedgerEvent { id: string; action: string; status: string; timestamp: string; pageId?: number; detail?: Record<string, any>; actor?: { source?: string } }

/**
 * The production layout with its own port and data: Electron started directly, the runtime in its main process. `args`:
 * switches of Electron. `directory`: that of an app which was stopped with `keep`, whose data the next start finds.
 * `server`: the same without a window, as `node dist/index.js`.
 */
export async function startElectronApp(options: { main?: string; config?: Record<string, any>; env?: Record<string, string>; args?: string[]; directory?: string; server?: boolean } = {}) {
  const directory = options.directory ?? mkdtempSync(join(tmpdir(), 'waymark-app-'));
  const probe = createServer();
  await new Promise<void>(done => probe.listen(0, '127.0.0.1', done));
  const { port } = probe.address() as { port: number };
  await new Promise<void>(done => probe.close(() => done()));
  const { browser, network, updates, ...rest } = options.config ?? {}, settingsFile = join(directory, 'settings.json');
  // These are only read from there. Without them a start asked the services that name an exit, on the internet.
  const kept = existsSync(settingsFile) ? JSON.parse(readFileSync(settingsFile, 'utf8')) as Record<string, any> : {};
  writeFileSync(settingsFile, JSON.stringify({ ...kept, ...(updates ? { updates } : {}), network: { ...kept.network, checkEgress: false, ...network } }));
  writeFileSync(join(directory, 'config.json'), JSON.stringify({
    settingsFile, server: { port }, audit: { directory: join(directory, 'audit'), captureScreenshots: false }, challenge: { ocrPrewarm: 'off' }, ...rest,
    browser: { engine: 'electron', userDataDir: join(directory, 'profile'), ambientMouse: { enabled: false }, ...browser }
  }));
  const extra = (process.env.WAYMARK_ELECTRON_ARGS ?? '').split(/\s+/).filter(Boolean);
  const [program, ...args] = options.server ? [process.execPath, resolve(options.main ?? 'dist/index.js')] : [electronPath as unknown as string, ...extra, ...options.args ?? [], resolve(options.main ?? 'dist/app/electron-main.js')];
  const child = spawn(program, args, {
    env: { ...desktopEnv(), ...options.env, WAYMARK_CONFIG: join(directory, 'config.json'), WAYMARK_INPROCESS: '1' }, stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  child.stdout.on('data', chunk => { log += chunk; });
  child.stderr.on('data', chunk => { log += chunk; });
  const base = `http://127.0.0.1:${port}`;
  let id = 0;
  let devtools: Browser | undefined;

  async function tryCall(name: string, args: unknown = {}, session = 'e2e'): Promise<{ ok: boolean; value: any }> {
    const response = await fetch(base + '/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-waymark-client': 'cli/0.29-test', 'x-waymark-session': session },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } })
    });
    const text = await response.text();
    const reply = JSON.parse(text.split('\n').find(line => line.startsWith('data:'))!.slice(5));
    const body: string = reply.result.content[0].text;
    return { ok: !reply.result.isError, value: JSON.parse(body.slice(body.indexOf('\n') + 1, body.lastIndexOf('\n[END_UNTRUSTED'))) };
  }
  const app = {
    base, directory, child, log: () => log, tryCall,
    async call(name: string, args: unknown = {}, session?: string) {
      const { ok, value } = await tryCall(name, args, session);
      if (!ok) throw new Error(`${name}: ${value.error ?? JSON.stringify(value)}`);
      return value;
    },
    async post(path: string, body: unknown): Promise<any> {
      const response = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: response.status, ...await response.json() as object };
    },
    /** The latest 500 entries of the ledger, oldest first. */
    async ledger(filter: (event: LedgerEvent) => boolean = () => true): Promise<LedgerEvent[]> {
      const page = await (await fetch(`${base}/api/audit/events?limit=500`)).json() as any;
      const events: LedgerEvent[] = Array.isArray(page) ? page : page.events;
      return events.filter(filter).sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    },
    /** Every entry written to disk so far, oldest first. */
    ledgerFile(filter: (event: LedgerEvent) => boolean): LedgerEvent[] {
      const audit = join(directory, 'audit');
      return readdirSync(audit, { recursive: true }).map(String).filter(name => name.endsWith('.jsonl')).flatMap(name =>
        readFileSync(join(audit, name), 'utf8').split('\n').filter(line => line.endsWith('}')).map(line => JSON.parse(line) as LedgerEvent))
        .filter(filter).sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    },
    /** A second DevTools client. It attaches to every tab, so it must listen for dialogs or it would answer them. */
    async devtools(): Promise<Browser> {
      if (devtools) return devtools;
      const [cdpPort] = readFileSync(join(directory, 'profile', 'DevToolsActivePort'), 'utf8').split(/\r?\n/);
      devtools = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
      // The app has answered a question before leaving by the time DevTools hears of it; this only closes it here.
      devtools.contexts()[0].on('dialog', dialog => { if (dialog.type() === 'beforeunload') void dialog.dismiss().catch(() => undefined); });
      return devtools;
    },
    async page(match: (url: string) => boolean): Promise<Page> {
      const browser = await app.devtools();
      return await until('a matching page', () => browser.contexts().flatMap(context => context.pages()).find(page => match(page.url())));
    },
    shell: () => app.page(url => url.includes('agent-shell=1')),
    /** Closes the way a person does: what is still to be written is. */
    async quit(ms = 30_000): Promise<void> {
      const gone = new Promise<boolean>(done => child.once('exit', () => done(true)));
      const response = await fetch(`${base}/api/restart/quit`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-waymark-local-settings': '1' }, body: '{"force":true}' });
      if (!response.ok || !await Promise.race([gone, sleep(ms)])) throw new Error(`Waymark did not close: HTTP ${response.status}\n${log.slice(-2000)}`);
    },
    async stop({ keep = false } = {}) {
      await devtools?.close().catch(() => undefined);
      const gone = new Promise(done => child.once('exit', done));
      child.kill();
      await Promise.race([gone, sleep(5000)]);
      if (child.exitCode === null) child.kill('SIGKILL');
      if (keep) return;
      // Windows can hold on to an ended process for minutes; that must not hide how the test went.
      try { removeDir(directory); } catch (error) { console.warn(`${directory} is still in use: ${(error as Error).message}`); }
    }
  };
  try {
    await until('Waymark to start', async () => {
      if (child.exitCode !== null) throw new Error('Waymark exited');
      return await fetch(base + '/api/status').then(async r => (await r.json() as { tabs: number }).tabs >= 1, () => false);
    }, 60_000);
  } catch (error) { await app.stop(); throw new Error(`${(error as Error).message}\n${log}`); }
  return app;
}
