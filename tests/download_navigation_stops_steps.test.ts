import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../src/config.js';
import { breakerFor } from '../src/ecosystem/CircuitBreaker.js';
import { PluginRuntime } from '../src/ecosystem/PluginRuntime.js';

test('batch and workflow steps after an address that is a file never act on the page the tab kept (#84, #124)', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-84-steps-'));
  const config = loadConfig('server', { quiet: true });
  Object.assign(config.browser, { headless: true, userDataDir: join(dir, 'profile'), restoreWorkspace: false, settleMs: 60, showAgentPointer: false });
  config.browser.ambientMouse.enabled = false;
  Object.assign(config.audit, { directory: join(dir, 'audit'), captureScreenshots: false });
  Object.assign(config.challenge, { ocrPrewarm: 'off', maxOcrAttempts: 0 });
  config.downloads = { ...config.downloads, directory: join(dir, 'downloads') };
  config.ecosystem = { pluginsDir: dir };
  const capabilities = createLocalCapabilities(config);
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities);
  const eco = new PluginRuntime(runtime, new ChallengeBroker(runtime, config, capabilities), breakerFor(runtime.audit));
  let clicks = 0;
  const server = createServer((req, res) => {
    if (req.url === '/clicked') clicks++;
    if (req.url === '/file') return void res.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="a.csv"' }).end('a,b\n1,2\n');
    res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>Old</title><button id="go" onclick="fetch('/clicked')">Delete</button><p>${'Local fixture text. '.repeat(20)}</p>`);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(async () => {
    server.closeAllConnections(); server.close();
    await runtime.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 });
  });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const { id } = await runtime.tabs('new', undefined, base + '/old') as { id: number };

  const stopped = await runtime.batch({ page: id, steps: [{ kind: 'navigate', url: base + '/file' }, { kind: 'click', selector: '#go' }] });
  assert.equal(stopped.ok, false);
  assert.equal(stopped.stoppedAt, 0);
  assert.match(stopped.steps[0].error ?? '', /file, not a page/);
  const last = await runtime.batch({ page: id, steps: [{ kind: 'snapshot' }, { kind: 'navigate', url: base + '/file' }] });
  assert.equal(last.ok, true);
  assert.ok(last.steps[1].downloadId);

  writeFileSync(join(dir, 'flow.json'), JSON.stringify({ id: 'flow', version: '1', guardrails: { dwellMsRange: [1, 2] }, steps: [
    { track: 'write', kind: 'navigate', url: base + '/old' }, { track: 'write', kind: 'navigate', url: base + '/file' }, { track: 'write', kind: 'act', actKind: 'click', selector: '#go' }] }));
  await assert.rejects(eco.run('flow'), /is a file, not a page/);
  await new Promise(r => setTimeout(r, 300));
  assert.equal(clicks, 0);
});
