import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { runAs } from '../src/audit/Actor.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import type { RuntimeState } from '../src/browser/session/RuntimeState.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';

const dir = mkdtempSync(join(tmpdir(), 'wm-hygiene-'));
const site = createServer((_, res) => res.end('ok'));
await new Promise<void>(done => site.listen(0, '127.0.0.1', done));
const base = 'http://127.0.0.1:' + (site.address() as { port: number }).port;
const config = loadConfig();
config.audit = { directory: join(dir, 'audit'), captureScreenshots: false };
config.settingsFile = join(dir, 'settings.json');
Object.assign(config.browser, { headless: true, userDataDir: join(dir, 'profile'), hygiene: { maxTabsPerProfile: 2, idleAgentTabTtlMs: 1000, reconcileIntervalMs: 3600000 } });
config.browser.ambientMouse.enabled = false;
const capabilities = createLocalCapabilities(config);
const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities);
const s: RuntimeState = (runtime as any).s;
const open = async (n: number) => (await runtime.navigateAction(undefined, 'url', base + '/' + n, { newTab: true }) as { pageId: number }).pageId;
const ttl = Number(process.env.WAYMARK_SOAK_SECONDS ?? 600);
let turns = 0;
try {
  await runtime.launch();
  const protectedIds = await runAs({ agent: 'guard', session: 'guard', source: 'declared', transport: 'mcp-http' },
    () => Promise.all([1, 2, 3, 4].map(open)));
  const [held, capture, takeover, disposable] = protectedIds;
  await s.claim(held);
  s.capturing.set(s.page(capture), Promise.resolve());
  s.tabTakeovers.add(takeover);
  for (const id of protectedIds) { s.observedAt.delete(id); s.tabOwnership.get(id)!.lastUsed -= 60000; }
  await runtime.reconcile();
  assert.ok(!s.alive(disposable));
  const start = Date.now();
  await Promise.all(Array.from({ length: 6 }, (_, index) => runAs({
    agent: 'worker', session: String(index), source: 'declared', transport: 'mcp-http'
  }, async () => {
    while (Date.now() - start < ttl * 1000) {
      const id = await open(index);
      if (!index) await runtime.reconcile();
      for (const safe of [held, capture, takeover, id]) assert.ok(s.alive(safe), 'protected: ' + safe);
      await runtime.tabs('close', id);
      turns++;
      await sleep(2500);
    }
  })));
  s.release(held);
  s.capturing.delete(s.page(capture));
  s.tabTakeovers.delete(takeover);
  console.log({ seconds: (Date.now() - start) / 1000, agents: 6, turns });
} finally {
  await runtime.close();
  await capabilities.close();
  site.closeAllConnections();
  site.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
