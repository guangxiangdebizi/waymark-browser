import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createCapabilities } from '../src/capabilities/local.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../src/config.js';
import { createBrowserRunner, scriptNames } from '../src/schedules/browser.js';
import { TaskStore } from '../src/tasks/TaskStore.js';

test('scheduled collection isolates its Chromium tab, validates recipes and records tasks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-schedules-'));
  const config = loadConfig('server', { quiet: true });
  Object.assign(config.browser, { headless: true, userDataDir: join(dir, 'profile'), restoreWorkspace: false, settleMs: 60, showAgentPointer: false });
  config.browser.ambientMouse.enabled = false;
  Object.assign(config.audit, { directory: join(dir, 'audit'), captureScreenshots: false });
  Object.assign(config.challenge, { ocrPrewarm: 'off', maxOcrAttempts: 0 });
  const capabilities = await createCapabilities(config);
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities);
  const tasks = runtime.tasks = new TaskStore(join(dir, 'tasks'));
  new ChallengeBroker(runtime, config, capabilities);
  const requested: string[] = [];
  const cancel = new AbortController();
  const server = createServer((req, res) => {
    if (req.url === '/favicon.ico') return res.writeHead(204).end();
    requested.push(req.url!);
    if (req.url === '/redirect') return res.writeHead(302, { location: other }).end();
    if (req.url === '/abort') cancel.abort();
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Test listing</title>' +
      '<script type="application/ld+json">{"@type":"VideoObject","interactionStatistic":{"interactionType":"https://schema.org/WatchAction","userInteractionCount":42}}</script><main><p>' +
      ('Schedule test content from a controlled offline fixture. '.repeat(45)) + '</p></main>');
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const port = (server.address() as { port: number }).port;
  const base = 'http://127.0.0.1:' + port;
  const other = 'http://localhost:' + port + '/other';
  try {
    const { id } = await runtime.tabs('new') as { id: number };
    const tab = await runtime.getPage(id);
    const tabs = async () => (await runtime.tabs('list') as { id: number }[]).map(item => item.id);
    const before = await tabs();
    const run = createBrowserRunner(runtime, tasks);
    const signal = new AbortController().signal;
    const plan = { id: 'collect', name: 'Daily sample', url: base + '/one', script: 'listing' };
    await runtime.manageScripts({ action: 'save', name: 'listing', steps: [
      { kind: 'navigate', url: base + '/two' }, { kind: 'wait', ms: 50 }, { kind: 'scroll', direction: 'down', amount: 120 }, { kind: 'read' }
    ] });
    await runtime.manageScripts({ action: 'save', name: 'write', steps: [{ kind: 'click', selector: '#submit' }] });
    assert.deepEqual(await scriptNames(runtime), ['listing']);
    const made: { browser?: string; script?: { name: string; sha256?: string } } = {}, result = await run(plan, signal, made);
    assert.match(made.browser ?? '', /^(?:chrome|edge|chromium) \d+\.\d/, 'the record of the run says which browser read it');
    assert.deepEqual(made.script, { name: 'listing', sha256: result.scriptHash });
    assert.equal(result.title, 'Test listing');
    assert.equal(result.metadata.views, 42);
    assert.equal(result.url, base + '/two');
    assert.match(result.text, /Schedule test content/);
    assert.equal(tasks.ordered()[0].status, 'done');
    assert.ok(runtime.audit.all().some(event => event.action === 'navigate' && event.actor?.taskId === tasks.ordered()[0].id));
    assert.deepEqual(await tabs(), before);
    const n = requested.length;
    await assert.rejects(run({ ...plan, script: 'write' }, signal), /read-only/);
    await runtime.manageScripts({ action: 'save', name: 'listing', steps: [{ kind: 'navigate', url: other }] });
    await assert.rejects(run(plan, signal), /origin/);
    await assert.rejects(run({ ...plan, url: 'file:///private' }, signal), /HTTP/);
    await assert.rejects(run({ ...plan, url: 'https://user@public.test' }, signal), /HTTP/);
    assert.equal(requested.length, n);
    await assert.rejects(run({ ...plan, script: undefined, url: base + '/redirect' }, signal), /origin/);
    await assert.rejects(run({ ...plan, script: undefined, url: base + '/abort' }, cancel.signal));
    assert.ok(cancel.signal.aborted);
    assert.deepEqual(await tabs(), before);
    assert.equal(tab.url(), 'about:blank');
    assert.equal(tasks.active().length, 0);
    assert.equal(tasks.ordered().filter(task => task.status === 'failed').length, 6);
  } finally {
    server.close();
    await runtime.close();
    await tasks.flush();
    await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  }
});
