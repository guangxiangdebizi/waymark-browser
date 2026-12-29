import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import http, { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import express from 'express';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { createInProcessReconnect, type InProcessConnectionState } from '../src/app/inprocess.js';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { EngineLeases } from '../src/browser/engine/EngineLeases.js';
import { ExternalEnginePool, findEngineExecutable, type ActiveInstance } from '../src/browser/engine/ExternalEngines.js';
import { stopOwnedBrowser } from '../src/browser/engine/ownedProcess.js';
import { startStealthCdpProxy, type StealthProxyHandle } from '../src/browser/engine/StealthCdpProxy.js';
import { findChromiumFamilyExecutable } from '../src/browser/engine/stealthChromium.js';
import { attachReconnectTransaction, recover } from '../src/browser/Recovery.js';
import { parkNamedProfile } from '../src/browser/session/ProfileUpdate.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';
import { HYGIENE_DEFAULTS } from '../src/core/options.js';
import { attachHealthApi } from '../src/http/healthApi.js';
import type { AppConfig, PageSummary } from '../src/types.js';

const require = createRequire(import.meta.url);
const pwDir = dirname(require.resolve('playwright-core/package.json'));
const { ws: WebSocketImpl, wsServer: WebSocketServer } = require(join(pwDir, 'lib', 'utilsBundle.js')) as {
  ws: any;
  wsServer: any;
};

const agent: Actor = { agent: 'codex', source: 'declared', session: 'reg-63-76-77', transport: 'mcp-http' };

async function freePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((res, rej) => { srv.once('error', rej); srv.listen(0, '127.0.0.1', () => res()); });
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise<void>(res => srv.close(() => res()));
  return port;
}

function serverConfig(root: string, extra: Partial<AppConfig> = {}): AppConfig {
  const cfg = { ...loadConfig('server', { quiet: true }), ...extra };
  cfg.browser = {
    ...cfg.browser,
    headless: true,
    userDataDir: join(root, 'profile'),
    settleMs: 0,
    restoreWorkspace: false,
    openHomeOnStartup: false,
    ambientMouse: { ...cfg.browser.ambientMouse, enabled: false },
    hygiene: { reconcileIntervalMs: 0, createGraceMs: 0, maxOrphansBeforeRecycle: 2 }
  };
  cfg.network = { ...cfg.network, checkEgress: false };
  cfg.audit = { ...cfg.audit, directory: join(root, 'audit'), captureScreenshots: false };
  cfg.taskDirectory = join(root, 'tasks');
  return cfg;
}

/** Transparent CDP spy placed between StealthCdpProxy and Chromium to record exact upstream methods per target type. */
async function startCdpSpy(upstreamEndpoint: string) {
  const upUrl = new URL(upstreamEndpoint);
  const upHost = `${upUrl.hostname}:${upUrl.port}`;
  const sessionTypes = new Map<string, string>();
  const runtimeEnables: Array<{ sessionId: string; type: string }> = [];
  const runtimeDisables: Array<{ sessionId: string; type: string }> = [];
  const attachedTypes: string[] = [];
  const sockets = new Set<any>();

  const server = http.createServer(async (req, res) => {
    try {
      const up = await fetch(`http://${upHost}${req.url ?? '/'}`);
      const addr = server.address() as { port: number };
      const body = (await up.text()).replaceAll(upHost, `127.0.0.1:${addr.port}`);
      res.writeHead(up.status, { 'content-type': up.headers.get('content-type') ?? 'application/json' });
      res.end(body);
    } catch (error) {
      res.writeHead(502);
      res.end(String(error));
    }
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('connection', sock => { sockets.add(sock); sock.on('close', () => sockets.delete(sock)); });
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (clientWs: any) => {
      const upWs = new WebSocketImpl(`ws://${upHost}${req.url ?? '/'}`);
      const queue: string[] = [];
      let open = false;
      upWs.on('open', () => { open = true; while (queue.length) upWs.send(queue.shift()!); });
      clientWs.on('message', (data: Buffer | string) => {
        const raw = typeof data === 'string' ? data : data.toString();
        try {
          const msg = JSON.parse(raw);
          const sid = String(msg.sessionId ?? '');
          const type = sessionTypes.get(sid) ?? 'page';
          if (msg.method === 'Runtime.enable') runtimeEnables.push({ sessionId: sid, type });
          if (msg.method === 'Runtime.disable') runtimeDisables.push({ sessionId: sid, type });
        } catch {}
        if (open && upWs.readyState === WebSocketImpl.OPEN) upWs.send(raw);
        else if (!open) queue.push(raw);
      });
      upWs.on('message', (data: Buffer | string) => {
        const raw = typeof data === 'string' ? data : data.toString();
        try {
          const msg = JSON.parse(raw);
          if (msg.method === 'Target.attachedToTarget' && msg.params?.sessionId) {
            const type = String(msg.params.targetInfo?.type ?? 'page');
            sessionTypes.set(String(msg.params.sessionId), type);
            attachedTypes.push(type);
          }
        } catch {}
        if (clientWs.readyState === WebSocketImpl.OPEN) clientWs.send(raw);
      });
      clientWs.on('close', () => { try { upWs.close(); } catch {} });
      upWs.on('close', () => { try { clientWs.close(); } catch {} });
      clientWs.on('error', () => { try { upWs.close(); } catch {} });
      upWs.on('error', () => { try { clientWs.close(); } catch {} });
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  return {
    endpoint: `http://127.0.0.1:${port}`,
    runtimeEnables,
    runtimeDisables,
    attachedTypes,
    async close() {
      for (const c of wss.clients) { try { c.terminate(); } catch {} }
      for (const s of sockets) { try { s.destroy(); } catch {} }
      await new Promise<void>(r => wss.close(() => server.close(() => r())));
    }
  };
}

test('#63 StealthCdpProxy sends 0 Runtime.enable to page and cross-origin OOPIF while evaluate/locator & blob Worker succeed', { timeout: 60000 }, async t => {
  const exe = findEngineExecutable('edge') ?? findEngineExecutable('chrome') ?? findEngineExecutable('chromium');
  if (!exe) { t.skip('No Chromium-family binary available'); return; }

  const userDir = mkdtempSync(join(tmpdir(), 'wm-63-oopif-'));
  const browserPort = await freePort();
  const proc = spawn(exe, [
    `--user-data-dir=${userDir}`,
    `--remote-debugging-port=${browserPort}`,
    '--remote-debugging-address=127.0.0.1',
    '--site-per-process',
    '--no-first-run',
    '--no-default-browser-check',
    '--headless=new',
    ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
    'about:blank'
  ], { stdio: 'ignore', detached: process.platform !== 'win32' });

  let htmlServer: Server | undefined;
  let spy: Awaited<ReturnType<typeof startCdpSpy>> | undefined;
  let proxy: StealthProxyHandle | undefined;
  let browser: Browser | undefined;

  try {
    let ready = false;
    for (let i = 0; i < 150; i++) {
      if (proc.exitCode !== null) break;
      try { const r = await fetch(`http://127.0.0.1:${browserPort}/json/version`, { signal: AbortSignal.timeout(1000) }); if (r.ok) { ready = true; break; } } catch {}
      await sleep(100);
    }
    assert.ok(ready, 'Chromium CDP did not start');

    let htmlPort = 0;
    htmlServer = createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      if (u.pathname === '/oopif') {
        const round = u.searchParams.get('r') ?? '0';
        res.end(`<!doctype html><body><button id="oop-btn" onclick="document.getElementById('out').textContent='clicked-${round}'">Click ${round}</button><span id="out">ready-${round}</span></body>`);
        return;
      }
      const round = u.searchParams.get('r') ?? '0';
      res.end(`<!doctype html><title>Host ${round}</title><body>
        <div id="host">host-${round}</div>
        <iframe id="cross" src="http://localhost:${htmlPort}/oopif?r=${round}"></iframe>
        <script>
          window.__workerMsg = 'pending';
          const blob = new Blob(['postMessage("worker-ok-${round}")'], { type: 'text/javascript' });
          const w = new Worker(URL.createObjectURL(blob));
          w.onmessage = e => { window.__workerMsg = e.data; w.terminate(); };
        </script>
      </body>`);
    });
    await new Promise<void>(r => htmlServer!.listen(0, '127.0.0.1', () => r()));
    htmlPort = (htmlServer.address() as { port: number }).port;

    spy = await startCdpSpy(`http://127.0.0.1:${browserPort}`);
    proxy = await startStealthCdpProxy(spy.endpoint, {});

    browser = await chromium.connectOverCDP(proxy.endpoint, { isLocal: true });
    const page = browser.contexts()[0].pages()[0];

    for (let round = 0; round < 5; round++) {
      await page.goto(`http://127.0.0.1:${htmlPort}/main?r=${round}`);
      await page.waitForFunction(expected => (window as any).__workerMsg === expected, `worker-ok-${round}`, { timeout: 5000 });
      await page.frameLocator('#cross').locator('#out').waitFor({ state: 'visible', timeout: 5000 });
      const oopFrame = page.frames().find(f => f.url().includes(`/oopif?r=${round}`));
      assert.ok(oopFrame, `OOPIF frame missing on round ${round}`);

      // Default world + Error.stack console probe inside both main page and cross-origin OOPIF.
      for (const frame of [page.mainFrame(), oopFrame]) {
        const probed = await frame.evaluate(() => {
          let stackTriggered = false;
          const err = new Error('stealth-probe');
          Object.defineProperty(err, 'stack', { get() { stackTriggered = true; return ''; } });
          console.debug(err);
          return { stackTriggered, origin: location.origin };
        });
        assert.equal(probed.stackTriggered, false, `Runtime.enable leaked in ${probed.origin}`);
      }

      // Utility world locator interaction inside cross-origin OOPIF.
      await oopFrame.locator('#oop-btn').click({ timeout: 3000 });
      assert.equal(await oopFrame.locator('#out').textContent({ timeout: 3000 }), `clicked-${round}`);
    }

    assert.ok(spy.attachedTypes.includes('iframe'), `Expected real OOPIF target attachment, got: ${JSON.stringify(spy.attachedTypes)}`);
    const leaked = spy.runtimeEnables.filter(call => call.type === 'page' || call.type === 'iframe');
    assert.deepEqual(leaked, [], `Expected 0 Runtime.enable on page/iframe, saw: ${JSON.stringify(leaked)}`);
  } finally {
    await browser?.close().catch(() => undefined);
    await proxy?.close().catch(() => undefined);
    await spy?.close().catch(() => undefined);
    htmlServer?.closeAllConnections();
    htmlServer?.close();
    await stopOwnedBrowser(proc, true).catch(() => undefined);
    await rm(userDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('#63 StealthCdpProxy retries missing utility world, defers worker Runtime.disable until resume, and rejects pending on upstream close', async () => {
  const upstreamMethods: Array<{ method: string; sessionId?: string }> = [];
  let createIsoCalls = 0;
  let upstreamSockets: any[] = [];

  const mockServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${mockPort}/devtools/browser/mock` }));
  });
  const wss = new WebSocketServer({ noServer: true });
  mockServer.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws: any) => {
      upstreamSockets.push(ws);
      ws.on('message', (data: Buffer | string) => {
        const msg = JSON.parse(typeof data === 'string' ? data : data.toString());
        upstreamMethods.push({ method: msg.method, sessionId: msg.sessionId });
        const reply = (result: Record<string, unknown>) => ws.send(JSON.stringify({ id: msg.id, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}), result }));
        if (msg.method === 'Page.getFrameTree') {
          reply({ frameTree: { frame: { id: 'OOP-ROOT', parentId: 'PARENT-1', securityOrigin: 'http://localhost:9999' }, childFrames: [] } });
        } else if (msg.method === 'DOM.getDocument') {
          reply({ root: { backendNodeId: 77 } });
        } else if (msg.method === 'DOM.resolveNode') {
          reply({ object: { objectId: '{"injectedScriptId":42,"id":1}' } });
        } else if (msg.method === 'Page.createIsolatedWorld') {
          createIsoCalls++;
          if (createIsoCalls === 1) {
            ws.send(JSON.stringify({ id: msg.id, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}), error: { message: 'Frame navigating' } }));
          } else {
            reply({ executionContextId: 99 });
          }
        } else if (msg.method === 'Runtime.enable' || msg.method === 'Runtime.disable' || msg.method === 'Runtime.runIfWaitingForDebugger') {
          reply({});
          if (msg.method === 'Runtime.runIfWaitingForDebugger' && msg.sessionId === 'SW-1') {
            ws.send(JSON.stringify({ sessionId: 'SW-1', method: 'Runtime.executionContextCreated', params: { context: { id: 500, origin: 'http://localhost', name: '' } } }));
          }
        } else {
          reply({});
        }
      });
    });
  });
  await new Promise<void>(r => mockServer.listen(0, '127.0.0.1', () => r()));
  const mockPort = (mockServer.address() as { port: number }).port;
  const proxy = await startStealthCdpProxy(`http://127.0.0.1:${mockPort}`);

  const clientWs = new WebSocketImpl(`ws://127.0.0.1:${proxy.port}/devtools/browser/mock`);
  const received: any[] = [];
  await new Promise<void>((res, rej) => { clientWs.once('open', () => res()); clientWs.once('error', rej); });
  clientWs.on('message', (d: Buffer | string) => received.push(JSON.parse(typeof d === 'string' ? d : d.toString())));
  await sleep(30);
  const upWs = upstreamSockets[0];

  try {
    // 1. Attach OOP iframe + shared_worker with waitingForDebugger: true
    upWs.send(JSON.stringify({ method: 'Target.attachedToTarget', params: { sessionId: 'IF-1', targetInfo: { type: 'iframe', targetId: 'OOP-ROOT' }, waitingForDebugger: true } }));
    upWs.send(JSON.stringify({ method: 'Target.attachedToTarget', params: { sessionId: 'SW-1', targetInfo: { type: 'shared_worker', targetId: 'SW-TARGET' }, waitingForDebugger: true } }));
    await sleep(30);

    // 2. Client sends Runtime.enable on iframe & shared_worker before resuming
    clientWs.send(JSON.stringify({ id: 1, sessionId: 'IF-1', method: 'Runtime.enable', params: {} }));
    clientWs.send(JSON.stringify({ id: 2, sessionId: 'SW-1', method: 'Runtime.enable', params: {} }));
    await sleep(40);
    assert.equal(upstreamMethods.some(m => m.sessionId === 'IF-1' && m.method === 'Runtime.enable'), false, 'iframe must never send Runtime.enable upstream');
    assert.equal(upstreamMethods.some(m => m.sessionId === 'SW-1' && m.method === 'Runtime.disable'), false, 'waitingForDebugger shared_worker must not disable Runtime before resume');

    // 3. Resume both: iframe first createIsolatedWorld fails -> retried on Page.domContentEventFired!
    clientWs.send(JSON.stringify({ id: 3, sessionId: 'IF-1', method: 'Runtime.runIfWaitingForDebugger', params: {} }));
    clientWs.send(JSON.stringify({ id: 4, sessionId: 'SW-1', method: 'Runtime.runIfWaitingForDebugger', params: {} }));
    await sleep(60);
    assert.ok(upstreamMethods.some(m => m.sessionId === 'SW-1' && m.method === 'Runtime.disable'), 'shared_worker must disable Runtime after resume & context');
    assert.equal(upstreamMethods.some(m => m.sessionId === 'IF-1' && m.method === 'DOM.getFrameOwner'), false, 'OOPIF root must use DOM.getDocument, never DOM.getFrameOwner');
    assert.ok(received.some(m => m.sessionId === 'IF-1' && m.method === 'Runtime.executionContextCreated' && m.params?.context?.id === 42));

    // Trigger lifecycle retry so missing utility world (99) is synthesized.
    upWs.send(JSON.stringify({ sessionId: 'IF-1', method: 'Page.domContentEventFired', params: {} }));
    await sleep(60);
    assert.ok(received.some(m => m.sessionId === 'IF-1' && m.method === 'Runtime.executionContextCreated' && m.params?.context?.id === 99), 'missing utility world must be retried on lifecycle event');

    // 4. Upstream socket close propagates immediately instead of hanging.
    const closedAt = performance.now();
    const clientClosed = new Promise<void>(r => clientWs.once('close', () => r()));
    upWs.close();
    await clientClosed;
    assert.ok(performance.now() - closedAt < 500, 'upstream close must close client promptly without waiting for 4s timeouts');
  } finally {
    try { clientWs.close(); } catch {}
    await proxy.close();
    for (const s of upstreamSockets) { try { s.close(); } catch {} }
    await new Promise<void>(r => wss.close(() => mockServer.close(() => r())));
  }
});

test('#76 EngineLeases evicts poisoned lease on Target crashed, reclaims idle leases, and retries cleanly once', async () => {
  const pool = new EngineLeases<{ context: BrowserContext; browser?: { isConnected(): boolean }; close(): Promise<void> }>(
    () => ({ ...HYGIENE_DEFAULTS, maxConcurrentExternalBrowsers: 4, externalBrowserIdleMs: 60_000 })
  );
  const closed: string[] = [];

  const makeInst = (label: string, withLeftoverBlank: boolean) => {
    const pages: Page[] = withLeftoverBlank
      ? [Object.assign(new EventEmitter(), { isClosed: () => false, url: () => 'about:blank' }) as unknown as Page]
      : [];
    const context = Object.assign(new EventEmitter(), { pages: () => pages, browser: () => undefined }) as unknown as BrowserContext;
    return {
      label,
      context,
      browser: { isConnected: () => true },
      pages,
      close: async () => { closed.push(label); }
    };
  };

  // Seed one idle browser in the pool to confirm idle memory is reclaimed on poison eviction.
  const idleInst = makeInst('idle-browser', false);
  const idlePage = Object.assign(new EventEmitter(), { isClosed: () => false }) as unknown as Page;
  await pool.open('other:chrome', async () => idleInst, async inst => {
    inst.pages.push(idlePage);
    (inst.context as unknown as EventEmitter).emit('page', idlePage);
    return idlePage;
  });
  idleInst.pages.splice(0);
  (idlePage as unknown as EventEmitter).emit('close');

  // Now open p1:chrome — instance #1 keeps a leftover blank page AND throws Target crashed on newPage.
  let starts = 0;
  const goodPage = Object.assign(new EventEmitter(), { isClosed: () => false, url: () => 'about:blank' }) as unknown as Page;
  const opened = await pool.open('p1:chrome', async () => {
    starts++;
    return makeInst(`p1-launch-${starts}`, true);
  }, async inst => {
    if ((inst as any).label === 'p1-launch-1') throw new Error('browserContext.newPage: Target crashed');
    return goodPage;
  });

  assert.equal(opened, goodPage);
  assert.equal(starts, 2, 'must cleanly launch a fresh replacement instance on retry');
  assert.ok(closed.includes('p1-launch-1'), 'poisoned instance must be evicted and closed');
  assert.ok(closed.includes('idle-browser'), 'idle browsers must be reclaimed to free system memory');

  // If both initial and retry crash, the second poisoned lease is also evicted rather than stuck in pool.
  let doomedStarts = 0;
  await assert.rejects(
    pool.open('p2:chrome', async () => { doomedStarts++; return makeInst(`p2-launch-${doomedStarts}`, true); },
      async () => { throw new Error('Protocol error (Target.createTarget): Target crashed'); }),
    /Target crashed/
  );
  assert.equal(doomedStarts, 2);
  assert.equal(pool.get('p2:chrome'), undefined, 'failed retry must not leave a poisoned lease cached');
  assert.ok(closed.includes('p2-launch-1') && closed.includes('p2-launch-2'));
  await pool.closeProfile();
});

test('#76 ExternalEnginePool auto-fallback trips Chrome circuit breaker to Edge, skips dead blanks, and chromium lookup never lies on win32', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wm-76-ext-'));
  const prevPwPath = process.env.PLAYWRIGHT_BROWSERS_PATH;
  const prevWmChrome = process.env.WAYMARK_CHROME;
  try {
    // 1. Verify Windows chromium lookup does not misreport Google Chrome / Edge as standalone chromium.
    if (process.platform === 'win32') {
      process.env.PLAYWRIGHT_BROWSERS_PATH = join(root, 'empty-pw');
      delete process.env.WAYMARK_CHROME;
      const detected = findChromiumFamilyExecutable('chromium');
      if (detected) {
        assert.ok(!/\\Google\\Chrome\\Application\\chrome\.exe$/i.test(detected), `must not misreport Google Chrome as chromium: ${detected}`);
        assert.ok(!/\\Microsoft\\Edge\\Application\\msedge\.exe$/i.test(detected), `must not misreport Edge as chromium: ${detected}`);
      }
    }

    // 2. Verify ExternalEnginePool auto Chrome crash -> Edge circuit breaker + dead url="" blank rejection.
    let fakeNow = 1_000_000;
    const launchedEngines: string[] = [];
    let newPageCallsOnEdge = 0;
    const config = serverConfig(root, { profiles: { auto1: { engine: 'auto' } } });
    const pool = new ExternalEnginePool(
      config,
      async () => 0,
      undefined,
      {},
      {
        now: () => fakeNow,
        chromeBreakerTtlMs: 10 * 60_000,
        findExecutable: kind => (kind === 'chrome' ? 'C:\\fake\\chrome.exe' : kind === 'edge' ? 'C:\\fake\\msedge.exe' : undefined),
        launchInstance: async (profile, engine) => {
          launchedEngines.push(engine);
          const deadBlank = Object.assign(new EventEmitter(), { isClosed: () => false, url: () => '' }) as unknown as Page;
          const freshPage = Object.assign(new EventEmitter(), { isClosed: () => false, url: () => 'about:blank' }) as unknown as Page;
          const pages: Page[] = [deadBlank];
          const fakeBrowser = Object.assign(new EventEmitter(), { isConnected: () => true });
          const context = Object.assign(new EventEmitter(), {
            pages: () => pages,
            browser: () => fakeBrowser,
            newPage: async () => {
              if (engine === 'chrome') throw new Error('browserContext.newPage: Target crashed');
              newPageCallsOnEdge++;
              pages.push(freshPage);
              return freshPage;
            }
          }) as unknown as BrowserContext;
          return {
            engine,
            profile,
            browser: fakeBrowser as unknown as Browser,
            context,
            usedInitialBlank: false,
            close: async () => undefined
          } satisfies ActiveInstance;
        }
      }
    );

    const page = await pool.openPage('auto1', 'chrome', () => undefined, 'https://example.com');
    assert.equal(pool.engineOf(page), 'edge', 'must automatically fall back to edge when Chrome crashes consecutively');
    assert.equal(newPageCallsOnEdge, 1, 'dead url="" blank must NOT be reused; context.newPage() must be called');
    assert.equal(pool.isChromeCircuitOpen(), true);
    assert.equal(pool.chooseExternal('auto1', 'https://example.com', false), 'edge');
    assert.deepEqual(launchedEngines, ['chrome', 'chrome', 'edge']);

    fakeNow += 10 * 60_000 + 1;
    assert.equal(pool.isChromeCircuitOpen(), false);
    assert.equal(pool.chooseExternal('auto1', 'https://example.com', false), 'chrome');
    await pool.closeAll();
  } finally {
    if (prevPwPath === undefined) delete process.env.PLAYWRIGHT_BROWSERS_PATH;
    else process.env.PLAYWRIGHT_BROWSERS_PATH = prevPwPath;
    if (prevWmChrome === undefined) delete process.env.WAYMARK_CHROME;
    else process.env.WAYMARK_CHROME = prevWmChrome;
    await rm(root, { recursive: true, force: true });
  }
});

test('#76 ResourceReconciler cleans external zombie url="" targets in Desktop mode & ProfileReport reports running/openTabs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wm-76-reconcile-'));
  const config = serverConfig(root, { mode: 'desktop', profiles: { p1: { engine: 'chrome' }, p2: { engine: 'chrome' } } });
  const shellContext = Object.assign(new EventEmitter(), { pages: () => [], newPage: async () => ({}) }) as unknown as BrowserContext;
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), createLocalCapabilities(config), {
    context: shellContext,
    close: async () => undefined
  });

  try {
    const s = (runtime as unknown as { s: any }).s;
    const livePage = Object.assign(new EventEmitter(), { isClosed: () => false, url: () => 'https://example.com/' }) as unknown as Page;
    const extContext = Object.assign(new EventEmitter(), { pages: () => [livePage] }) as unknown as BrowserContext;
    const pageId = s.ops.register(livePage);
    s.pageProfiles.set(pageId, 'p1');
    s.pageTargets.set(pageId, 'LIVE-TARGET');
    const origTargetIdOf = s.targetIdOf.bind(s);
    s.targetIdOf = async (p: Page) => (p === livePage ? 'LIVE-TARGET' : origTargetIdOf(p));

    const closedTargets: string[] = [];
    s.externalEngines.inspectTargets = async () => [{
      profile: 'p1',
      engine: 'chrome',
      context: extContext,
      pages: [livePage],
      targets: [
        { targetId: 'LIVE-TARGET', type: 'page', url: 'https://example.com/' },
        { targetId: 'ZOMBIE-EMPTY-1', type: 'page', url: '' }
      ],
      rttMs: 5,
      closeTarget: async (id: string) => { closedTargets.push(id); return true; },
      done: async () => undefined
    }];
    s.externalEngines.activeState = (profile: string) => (profile === 'p1' ? { running: true, openTabs: 1, engine: 'chrome' } : { running: false, openTabs: 0 });
    s.externalEngines.activeProfiles = () => [{ profile: 'p1', engine: 'chrome', context: extContext, openTabs: 1 }];

    const report = await runtime.reconcile('on-demand');
    assert.deepEqual(closedTargets, ['ZOMBIE-EMPTY-1'], 'reconciler must close external zombie url="" target even in desktop mode');
    assert.ok(report.orphans.some(o => o.targetId === 'ZOMBIE-EMPTY-1' && o.profile === 'p1'));

    const profiles = await runtime.profiles() as Array<{ name: string; running: boolean; openTabs: number }>;
    const p1 = profiles.find(p => p.name === 'p1')!;
    const p2 = profiles.find(p => p.name === 'p2')!;
    assert.equal(p1.running, true);
    assert.equal(p1.openTabs, 1);
    assert.equal(p2.running, false);
    assert.equal(p2.openTabs, 0);

    // Also verify default profile running in externalEngines can be parked cleanly.
    const defPage = Object.assign(new EventEmitter(), { isClosed: () => false, url: () => 'https://default-ext.test/', evaluate: async () => false }) as unknown as Page;
    const defId = s.ops.register(defPage);
    s.openers.set(defId, agent);
    let closedDefaultExternal = false;
    s.externalEngines.has = (p: Page) => p === defPage;
    s.externalEngines.contextIfOpen = (p: string) => (p === 'default' ? extContext : undefined);
    s.externalEngines.closeProfile = async (p?: string) => { if (p === 'default') closedDefaultExternal = true; };
    const parkedDefault = await runAs(agent, () => parkNamedProfile(s, 'default'));
    assert.deepEqual(parkedDefault.parked, [defId]);
    assert.equal(closedDefaultExternal, true);
  } finally {
    await runtime.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test('#76 sharded parkProfile (shards: 2) routes to profile shard, parks tabs, and unparks transparently on next read', { timeout: 120000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'wm-76-sharded-park-'));
  const site = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><title>Shard Park ${req.url}</title><main>Shard Content ${req.url}</main>`);
  });
  await new Promise<void>(r => site.listen(0, '127.0.0.1', () => r()));
  const baseUrl = `http://127.0.0.1:${(site.address() as { port: number }).port}`;

  const config = serverConfig(root, {
    engine: { shards: 2, maxPagesPerShard: 4, workerTimeoutMs: 60_000 },
    profiles: { p1: {}, p2: {} }
  });
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), createLocalCapabilities(config));
  try {
    await runtime.launch();
    const t1 = await runAs(agent, () => runtime.tabs('new', undefined, `${baseUrl}/p1`, { profile: 'p1' })) as PageSummary;
    const t2 = await runAs(agent, () => runtime.tabs('new', undefined, `${baseUrl}/p2`, { profile: 'p2' })) as PageSummary;
    assert.ok(t1.id > 0 && t2.id > 0);

    const parked = await runAs(agent, () => runtime.parkProfile('p1'));
    assert.equal(parked.profile, 'p1');
    assert.deepEqual(parked.parked, [t1.id]);

    // Sibling profile on the other shard stays live, and p1 unparks transparently on read.
    const read2 = await runAs(agent, () => runtime.read(t2.id)) as { text: string };
    assert.match(read2.text, /Shard Content \/p2/);
    const read1 = await runAs(agent, () => runtime.read(t1.id)) as { page: number; text: string };
    assert.equal(read1.page, t1.id);
    assert.match(read1.text, /Shard Content \/p1/);
  } finally {
    await runtime.close().catch(() => undefined);
    site.closeAllConnections();
    site.close();
    await rm(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 200 });
  }
});

test('#77 ConnectionManager reattach isolates hung target without degrading healthy tabs, and aborted/failed reconnect leaks 0 Browser/proxy while /health stays fast', { timeout: 30000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'wm-77-recovery-'));
  const config = serverConfig(root, { mode: 'desktop' });

  const makePage = (url: string, targetId: string) => Object.assign(new EventEmitter(), {
    isClosed: () => false,
    url: () => url,
    title: async () => url,
    targetId,
    context: () => undefined as unknown as BrowserContext,
    setViewportSize: async () => undefined
  });

  const p1 = makePage('https://ok-1.test/', 'T1');
  const p2 = makePage('https://ok-2.test/', 'T2');
  const p3 = makePage('https://hung-3.test/', 'T3');

  const makeContext = (pages: any[], targetInfos: Array<{ targetId: string; type: string; url: string }>, onCloseTarget?: (id: string) => void) => {
    let browserClosed = false;
    const browser = Object.assign(new EventEmitter(), {
      isConnected: () => !browserClosed,
      close: async () => { browserClosed = true; },
      newBrowserCDPSession: async () => ({
        send: async (method: string, params?: any) => {
          if (method === 'Target.getTargets') return { targetInfos };
          if (method === 'Target.closeTarget') { onCloseTarget?.(params.targetId); return { success: true }; }
          return {};
        },
        detach: async () => undefined
      })
    });
    const ctx = Object.assign(new EventEmitter(), {
      pages: () => pages,
      browser: () => browser,
      close: async () => { browserClosed = true; }
    }) as unknown as BrowserContext;
    for (const p of pages) p.context = () => ctx;
    return { ctx, browser, isClosed: () => browserClosed };
  };

  // Part A: Reattach with 1 hung target (T3) out of 3 -> isolates T3, keeps T1 & T2, commits transaction only after reattach!
  const initial = makeContext([p1, p2, p3], [
    { targetId: 'T1', type: 'page', url: p1.url() },
    { targetId: 'T2', type: 'page', url: p2.url() },
    { targetId: 'T3', type: 'page', url: p3.url() }
  ]);
  const closedHungTargets: string[] = [];
  let txCommitted = 0;
  let txDisposed = 0;
  let attemptCount = 0;
  const leakedBrowsers: Array<() => boolean> = [];

  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), createLocalCapabilities(config), {
    context: initial.ctx,
    close: async () => undefined,
    reconnect: async () => {
      attemptCount++;
      // Attempt 1: 0/3 attached -> must fail reattach AND dispose the newly created context/proxy (zero leak).
      if (attemptCount === 1) {
        const empty = makeContext([], [
          { targetId: 'T1', type: 'page', url: p1.url() },
          { targetId: 'T2', type: 'page', url: p2.url() },
          { targetId: 'T3', type: 'page', url: p3.url() }
        ]);
        leakedBrowsers.push(empty.isClosed);
        return attachReconnectTransaction(empty.ctx, {
          commit: async () => { txCommitted++; },
          dispose: async () => { txDisposed++; await empty.browser.close(); }
        });
      }
      // Attempt 2: T1 and T2 attach cleanly; T3 stays hung in Target.getTargets -> isolate T3 and recover!
      const p1New = makePage('https://ok-1.test/', 'T1');
      const p2New = makePage('https://ok-2.test/', 'T2');
      const partial = makeContext([p1New, p2New], [
        { targetId: 'T1', type: 'page', url: p1New.url() },
        { targetId: 'T2', type: 'page', url: p2New.url() },
        { targetId: 'T3', type: 'page', url: p3.url() }
      ], id => closedHungTargets.push(id));
      return attachReconnectTransaction(partial.ctx, {
        commit: async () => { txCommitted++; },
        dispose: async () => { txDisposed++; await partial.browser.close(); }
      });
    }
  });

  const app = express();
  attachHealthApi(app, runtime);
  const healthServer = await new Promise<Server>(done => { const srv = app.listen(0, '127.0.0.1', () => done(srv)); });
  const healthUrl = `http://127.0.0.1:${(healthServer.address() as { port: number }).port}/api/health`;

  try {
    const s = (runtime as unknown as { s: any }).s;
    s.targetIdOf = async (p: any) => p.targetId;
    await runtime.launch();
    for (const [id, page] of s.pages) s.pageTargets.set(id, (page as any).targetId);
    const id1 = s.ids.get(p1) as number;
    const id2 = s.ids.get(p2) as number;
    const id3 = s.ids.get(p3) as number;

    // Trigger disconnect and verify /api/health answers fast while recovery is in progress.
    s.ops.connectionLost(initial.ctx);
    const t0 = performance.now();
    const healthRes = await fetch(healthUrl);
    const healthMs = performance.now() - t0;
    assert.equal(healthRes.status, 200);
    assert.ok(healthMs < 250, `/api/health must stay responsive during recovery, took ${healthMs.toFixed(1)} ms`);

    // Wait for recovery to finish.
    await s.reconnecting;
    assert.equal(runtime.isDegraded(), false, 'runtime must recover cleanly after isolating 1 hung target');
    assert.equal(txDisposed, 1, 'failed attempt 1 must dispose its new Browser/proxy transaction');
    assert.equal(leakedBrowsers[0](), true, 'attempt 1 Browser must be closed (0 leaks)');
    assert.equal(txCommitted, 1, 'attempt 2 must commit once after reattach succeeds');
    assert.deepEqual(closedHungTargets, ['T3'], 'hung target T3 must be isolated/closed');

    const listed = await runtime.tabs('list') as PageSummary[];
    assert.deepEqual(listed.map(tab => tab.id).sort((a, b) => a - b), [id1, id2].sort((a, b) => a - b));
    assert.equal(runtime.tombstones.get(id3)?.closedBy.kind, 'crash', 'isolated hung tab must be tombstoned as crash');
    assert.ok(runtime.audit.list(50).some(e => e.action === 'browser.reconnect.isolated'));

    // Part B: inprocess createInProcessReconnect respects remaining budget and closes Browser + next proxy on abort without touching live proxy.
    let oldProxyClosed = 0;
    let nextProxyClosed = 0;
    let restoredBrowserClosed = 0;
    let observedTimeout = 0;
    const oldProxy: StealthProxyHandle = { endpoint: 'http://127.0.0.1:1', port: 1, close: async () => { oldProxyClosed++; } };
    const state: InProcessConnectionState = { proxy: oldProxy };
    const reconnect = createInProcessReconnect(root, state, {
      resolveEndpoint: async () => 'http://127.0.0.1:2',
      startProxy: async () => ({ endpoint: 'http://127.0.0.1:3', port: 3, close: async () => { nextProxyClosed++; } }),
      connect: async (_endpoint, timeout) => {
        observedTimeout = timeout;
        // Resolve late after the 200ms recovery budget has already aborted the signal.
        await sleep(280);
        return {
          contexts: () => [{} as BrowserContext],
          close: async () => { restoredBrowserClosed++; }
        } as unknown as Browser;
      }
    });
    await assert.rejects(recover(signal => reconnect(signal), 200, [0]), /exceeded 200 ms/);
    await sleep(140);
    assert.ok(observedTimeout <= 500, `connectOverCDP timeout must follow remaining budget, got ${observedTimeout}`);
    assert.equal(oldProxyClosed, 0, 'aborted reconnect must never close the live old proxy');
    assert.ok(nextProxyClosed >= 1, 'aborted reconnect must close newly created proxy');
    assert.ok(restoredBrowserClosed >= 1, 'aborted reconnect must close late-resolving Browser (zero leak)');
    assert.equal(state.proxy, oldProxy);
  } finally {
    healthServer.closeAllConnections();
    healthServer.close();
    await runtime.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});
