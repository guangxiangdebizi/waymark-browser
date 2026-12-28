import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { chromium, type Browser } from 'playwright-core';
import type { AuditEvent } from '../../../src/audit/AuditEvent.js';
import { AuditLog } from '../../../src/audit/AuditLog.js';
import { BrowserRuntime } from '../../../src/browser/BrowserRuntime.js';
import { createCapabilities } from '../../../src/capabilities/local.js';
import { ChallengeBroker } from '../../../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../../../src/config.js';
import { startServer } from '../../../src/server.js';
import { freeLoopbackPort } from '../freePort.js';
import { browsersOf, chromium as executable, sleep, until } from '../handover/rig.js';

/** A whole Waymark with a real browser in this process, and other programs that lease a profile of it (#106). */
export { noChromium, sleep, until } from '../handover/rig.js';

export interface Lease { id: string; cdpUrl: string; webSocketDebuggerUrl: string; taskId: string; until: string; code?: string; error?: string }

const PAGE = (path: string) => `<!doctype html><title>${path}</title>
<button id=go onclick="window.clicks=(window.clicks||0)+1;this.textContent='clicked '+window.clicks">Go</button>
<input id=name><input id=file type=file><a id=out href="/popup" target=_blank>open</a><script>window.seen=[Intl.DateTimeFormat().resolvedOptions().timeZone,screen.width,devicePixelRatio,navigator.language].join()</script>`;

export class Rig {
  /** What a request for a path said about the browser. */
  readonly headers = new Map<string, Record<string, unknown>>();
  private readonly browsers: Browser[] = [];
  private constructor(readonly root: string, readonly base: string, readonly site: string, readonly audit: AuditLog, readonly runtime: BrowserRuntime) {}

  static async start(t: TestContext, settings: Record<string, any> = {}): Promise<Rig> {
    const root = mkdtempSync(join(tmpdir(), 'wm-lease-')), port = await freeLoopbackPort(), { browser, ...rest } = settings;
    const file = join(root, 'config.json');
    writeFileSync(file, JSON.stringify({
      server: { host: '127.0.0.1', port }, settingsFile: join(root, 'data/settings.json'), taskDirectory: join(root, 'data/tasks'),
      audit: { directory: join(root, 'data/audit'), captureScreenshots: true }, network: { checkEgress: false }, profiles: { work: {} }, ...rest,
      browser: { userDataDir: join(root, 'data/profile'), headless: true, openHomeOnStartup: false, executablePath: executable, persona: 'off', ...browser }
    }));
    process.env.WAYMARK_CONFIG = file;
    const config = loadConfig('server', { quiet: true }), audit = new AuditLog(config.audit.directory), capabilities = await createCapabilities(config);
    const runtime = new BrowserRuntime(config, audit, capabilities), challenges = new ChallengeBroker(runtime, config, capabilities);
    await runtime.launch();
    const server = await startServer(config, runtime, challenges, { humanHelp: () => undefined });
    let rig: Rig;
    const pages = http.createServer((req, res) => {
      const { 'user-agent': agent, 'accept-language': languages, 'sec-ch-ua': brands, 'sec-ch-ua-platform': platform } = req.headers;
      rig.headers.set(req.url!, { agent, languages, brands, platform });
      res.setHeader('content-type', 'text/html'); res.end(PAGE(req.url!));
    });
    await new Promise<void>(resolve => pages.listen(0, '127.0.0.1', resolve));
    rig = new Rig(root, `http://127.0.0.1:${port}`, `http://127.0.0.1:${(pages.address() as AddressInfo).port}`, audit, runtime);
    t.after(async () => {
      await Promise.all(rig.browsers.map(item => item.close().catch(() => undefined)));
      await server.close();
      await runtime.close();
      pages.closeAllConnections(); pages.close();
      await until('its browsers are gone', () => !browsersOf(root).length);
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    });
    return rig;
  }

  async api(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
    const res = await fetch(this.base + path, { method, headers: { 'X-Waymark-Local-Settings': '1', 'content-type': 'application/json', 'x-waymark-agent': 'codex', ...headers }, ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }) });
    return { status: res.status, body: await res.json().catch(() => undefined) };
  }
  async lease(options: Record<string, unknown> = {}, profile = 'work'): Promise<Lease> {
    const { status, body } = await this.api('POST', `/api/profiles/${profile}/cdp-lease`, options);
    if (status !== 201) throw new Error(`${status} ${JSON.stringify(body)}`);
    return body;
  }
  end = (lease: Lease) => this.api('DELETE', `/api/cdp-lease/${lease.id}`);
  /** Playwright as another program has it: nothing of Waymark's own connection. */
  async connect(url: string, options: Record<string, unknown> = {}): Promise<Browser> {
    const browser = await chromium.connectOverCDP(url, options);
    this.browsers.push(browser);
    return browser;
  }
  events = (action: string | RegExp): AuditEvent[] => this.audit.all().filter(event => typeof action === 'string' ? event.action === action : action.test(event.action));
  task = async (id: string): Promise<any> => (await this.api('GET', `/api/tasks/${id}`)).body;
  tabs = async () => await this.runtime.tabs('list') as Array<{ id: number; url: string }>;
  /** The number of the tab that shows this address. */
  async tab(url: string): Promise<number> {
    let found: number | undefined;
    await until(`a tab shows ${url}`, async () => { found = (await this.tabs()).find(tab => tab.url === url)?.id; return found; });
    return found!;
  }
}
/** What a refused step says, or fails when it was not refused. */
export async function refusal(step: Promise<unknown>): Promise<string> {
  const error = await Promise.race([step.then(() => undefined, (failure: Error) => failure), sleep(20_000).then(() => new Error('neither done nor refused in 20 s'))]);
  if (!error) throw new Error('the step was not refused');
  return error.message;
}
