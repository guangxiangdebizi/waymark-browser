import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Express } from 'express';
import type { BrowserContext, Page } from 'playwright-core';
import { AuditLog } from '../../src/audit/AuditLog.js';
import { BrowserRuntime } from '../../src/browser/BrowserRuntime.js';
import { createLocalCapabilities } from '../../src/capabilities/local.js';
import type { ChallengeBroker } from '../../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../../src/config.js';
import type { ServerHooks } from '../../src/core/ports.js';
import { startServer } from '../../src/server.js';
import { freeLoopbackPort } from './freePort.js';

/** A tab without a browser: enough for opening, listing, reading an address and closing. */
class FakePage extends EventEmitter {
  closed = false;
  constructor(private readonly owner: FakeContext, readonly target: string, private address = 'about:blank') { super(); }
  url() { return this.address; }
  async title() { return `title of ${this.address}`; }
  isClosed() { return this.closed; }
  context() { return this.owner; }
  frames() { return []; }
  mainFrame() { return this; }
  isDetached() { return this.closed; }
  viewportSize() { return null; }
  async evaluate() { return undefined; }
  async waitForLoadState() {}
  async waitForTimeout(_ms?: number) {}
  async bringToFront() {}
  async goto(url: string) { this.address = url; return null; }
  async close() { if (this.closed) return; this.closed = true; this.emit('close'); }
}
class FakeContext extends EventEmitter {
  readonly tabs: FakePage[] = [];
  pages() { return this.tabs; }
  open(target: string, url?: string) { const page = new FakePage(this, target, url); this.tabs.push(page); this.emit('page', page); return page; }
  async newPage() { return this.open(`t${this.tabs.length + 1}:default`); }
  async newCDPSession(page: FakePage) { return { send: async () => ({ targetInfo: { targetId: page.target } }), detach: async () => undefined, on: () => undefined }; }
  async cookies() { return [{ name: 'sid', value: 'secret', domain: '.a.test', path: '/' }]; }
}

export interface Reply { status: number; headers: Headers; body: any; text: string }

/** The real server and runtime over a pretend browser with the profiles default and work, on a port of its own. */
export async function accessServer(options: { access?: 'token' | 'legacy-loopback'; hooks?: ServerHooks } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'waymark-access-'));
  const home = join(directory, 'home'), previousHome = process.env.WAYMARK_HOME;
  process.env.WAYMARK_HOME = home;
  const port = await freeLoopbackPort();
  const form = join(directory, 'config.json');
  writeFileSync(form, JSON.stringify({
    ...JSON.parse(readFileSync('config/electron.json', 'utf8')), server: { port }, settingsFile: join(directory, 'settings.json'), taskDirectory: join(directory, 'tasks'),
    audit: { directory: join(directory, 'audit') }, downloads: { directory: join(directory, 'downloads') }, profiles: { work: {} }, proxy: { default: 'direct' },
    ...(options.access ? { access: { mode: options.access } } : {})
  }));
  const config = loadConfig('desktop', { form, quiet: true });
  config.browser = { ...config.browser, engine: 'electron', settleMs: 0, userDataDir: join(directory, 'profile') };
  config.browser.ambientMouse.enabled = false;
  const context = new FakeContext();
  const audit = new AuditLog(config.audit.directory);
  const runtime = new BrowserRuntime(config, audit, createLocalCapabilities(config), {
    context: context as unknown as BrowserContext, close: async () => undefined,
    profiles: {
      profileOf: async target => target.split(':')[1],
      cookies: async (profile, op) => op === 'get' ? [{ name: 'sid', value: `${profile}-secret`, domain: '.a.test', path: '/' }] : undefined
    }
  });
  /** Challenge jobs, as the broker would list them. */
  const jobs: Array<{ id: string; pageId: number; status: string }> = [];
  const challenges = { list: () => jobs, get: (id: string) => jobs.find(job => job.id === id), command: async (action: string, id?: string) => action === 'list' ? jobs : jobs.find(job => job.id === id) };
  let opened = 0;
  runtime.setPageHooks({ factory: async (_url, profile = 'default') => context.open(`n${++opened}:${profile}`) as unknown as Page });
  await runtime.launch();
  let app!: Express;
  const server = await startServer(config, runtime, challenges as unknown as ChallengeBroker, options.hooks ?? {}, (handler, ready) => {
    app = handler as Express;
    return app.listen(port, '127.0.0.1', ready);
  });
  const base = `http://127.0.0.1:${config.server.port}`;

  const send = async (path: string, init: { method?: string; body?: unknown; token?: string; headers?: Record<string, string> } = {}): Promise<Reply> => {
    const response = await fetch(base + path, {
      method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
      headers: { ...(init.body === undefined ? {} : { 'content-type': 'application/json' }), ...(init.token ? { authorization: `Bearer ${init.token}` } : {}), ...init.headers },
      body: init.body === undefined ? undefined : JSON.stringify(init.body), redirect: 'manual'
    });
    const text = await response.text();
    const data = text.split('\n').find(line => line.startsWith('data:'))?.slice(5) ?? text;
    let body: any;
    try { body = JSON.parse(data); } catch { body = undefined; }
    return { status: response.status, headers: response.headers, body, text };
  };
  /** One MCP tool call without a session, as the CLI makes it: the decoded result and whether it is an error. */
  const call = async (token: string | undefined, name: string, args: Record<string, unknown> = {}, headers: Record<string, string> = {}): Promise<{ status: number; error: boolean; value: any }> => {
    const { status, body } = await send('/mcp', {
      token, headers: { accept: 'application/json, text/event-stream', 'x-waymark-stateless': '1', 'x-waymark-client': 'cli/1', 'x-waymark-session': `s-${token?.slice(4, 14) ?? 'local'}`, ...headers },
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }
    });
    const result = body?.result;
    const text: string = result?.content?.[0]?.text ?? '';
    const json = text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n[END_'));
    return { status, error: Boolean(result?.isError), value: json ? JSON.parse(json) : body };
  };
  return {
    base, config, runtime, audit, home, send, call, context, jobs, app,
    /** The token of this Waymark, as its own programs read it. */
    master: () => readFileSync(join(home, 'access', `${port}.token`), 'utf8').trim(),
    async close() {
      await server.close();
      await runtime.close();
      if (previousHome === undefined) delete process.env.WAYMARK_HOME; else process.env.WAYMARK_HOME = previousHome;
      // Tasks are saved a moment after they change.
      process.once('exit', () => rmSync(directory, { recursive: true, force: true }));
    }
  };
}
