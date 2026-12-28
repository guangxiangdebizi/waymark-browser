import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CDPSession, Page } from 'playwright-core';
import { AuditLog, type AuditEvent } from '../../src/audit/AuditLog.js';
import { BrowserRuntime } from '../../src/browser/BrowserRuntime.js';
import type { ClipboardCapability } from '../../src/capabilities/ClipboardProvider.js';
import { createLocalCapabilities } from '../../src/capabilities/local.js';
import { loadConfig } from '../../src/config.js';
import type { AppConfig } from '../../src/types.js';

/** What the page itself can notice: who types into it and when, and every change of its focus and visibility. */
const PAGE = `<!doctype html><title>lane</title><input id="box" aria-label="Name"><p><a id="popup" target="_blank">Open popup</a></p>
  <script>
    document.getElementById('popup').href = '/popup' + location.pathname;
    window.keys = []; window.noticed = [];
    addEventListener('keydown', event => keys.push([Date.now(), event.key]));
    for (const type of ['focus', 'blur']) addEventListener(type, () => noticed.push(type));
    document.addEventListener('visibilitychange', () => noticed.push(document.visibilityState));
  </script>`;

export interface Lock { lanes: string; waitedMs?: Record<string, number> }
export interface ExternalTab {
  id: number;
  page: Page;
  /** How often Waymark brought the tab to the front. */
  fronts: number;
  act(input: Record<string, unknown>): Promise<{ inputLock?: Lock; opened?: Array<{ id: number; url: string }> }>;
  value(): Promise<string>;
  /** When the first and the last key arrived. */
  typed(): Promise<[number, number]>;
  noticed(): Promise<{ focused: boolean; visibility: string; events: string[] }>;
  /** The lock part of the tab's last finished ledger entry. */
  ledgerLock(): Lock | undefined;
}

export interface ExternalOptions { headed?: boolean; browserPath?: string; tune?: (config: AppConfig) => void; clipboard?: ClipboardCapability }

/** A runtime without a desktop window whose tabs live in a browser of their own, as with engine "chrome" or "edge". */
export async function externalTabs(options: ExternalOptions = {}) {
  if (options.browserPath && !existsSync(options.browserPath)) throw new Error(`There is no browser at ${options.browserPath}`);
  const root = mkdtempSync(join(tmpdir(), 'wm-external-lanes-'));
  const config = structuredClone(loadConfig('server', { quiet: true })) as AppConfig;
  Object.assign(config.browser, { headless: !options.headed, userDataDir: join(root, 'profile'), restoreWorkspace: false, settleMs: 20, engine: 'auto', ...(options.browserPath ? { executablePath: options.browserPath } : {}) });
  config.browser.ambientMouse.enabled = false;
  config.settingsFile = join(root, 'settings.json');
  config.audit.directory = join(root, 'audit');
  config.audit.captureScreenshots = false;
  config.challenge.ocrPrewarm = 'off';
  config.network = { ...config.network, checkEgress: false } as AppConfig['network'];
  options.tune?.(config);
  const server = createServer((_req, res) => { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(PAGE); });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const site = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const audit = new AuditLog(config.audit.directory);
  const capabilities = createLocalCapabilities(config);
  if (options.clipboard) capabilities.register(options.clipboard);
  const runtime = new BrowserRuntime(config, audit, capabilities);
  if (options.clipboard) runtime.setClipboardProvider(options.clipboard.manifest.id);
  // A path given by hand goes through the same launch and DevTools proxy as an installed Chrome or Edge.
  if (options.browserPath) (runtime as unknown as { s: { externalEngines: { chooseExternal: () => string } } }).s.externalEngines.chooseExternal = () => 'chromium';

  const open = async (name: string): Promise<ExternalTab> => {
    const { id } = await runtime.tabs('new', undefined, `${site}/${name}`) as { id: number };
    const page = await runtime.getPage(id), front = page.bringToFront.bind(page);
    const tab: ExternalTab = {
      id, page, fronts: 0,
      act: input => runtime.act({ page: id, ...input } as Parameters<BrowserRuntime['act']>[0]) as ReturnType<ExternalTab['act']>,
      value: () => page.inputValue('#box'),
      typed: () => page.evaluate('[keys[0][0], keys.at(-1)[0]]') as Promise<[number, number]>,
      noticed: () => page.evaluate('({ focused: document.hasFocus(), visibility: document.visibilityState, events: noticed.splice(0) })') as ReturnType<ExternalTab['noticed']>,
      ledgerLock: () => {
        const done = audit.list(500).filter((event: AuditEvent) => event.pageId === id && event.status === 'success' && (event.detail as { input?: unknown })?.input);
        const last = done.sort((a, b) => b.sequence - a.sequence)[0];
        return (last?.detail as { input: { lock?: Lock } } | undefined)?.input.lock;
      }
    };
    page.bringToFront = async () => { tab.fronts++; await front(); };
    return tab;
  };
  return {
    runtime, config, site, open,
    async close() {
      await runtime.close();
      server.closeAllConnections();
      server.close();
      try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* files may still be held */ }
    }
  };
}

/** From now on the page has no focus emulation to offer, as in a browser that does not know the command. */
export function refuseFocusEmulation(page: Page): void {
  const context = page.context(), original = context.newCDPSession.bind(context);
  context.newCDPSession = async target => {
    const session = await original(target), send = session.send.bind(session) as (method: string, params?: object) => Promise<unknown>;
    if (target !== page) return session;
    session.send = (async (method: string, params?: object) => {
      if (method === 'Emulation.setFocusEmulationEnabled') throw new Error(`'${method}' wasn't found`);
      return await send(method, params);
    }) as CDPSession['send'];
    return session;
  };
}
