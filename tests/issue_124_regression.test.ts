import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import express from 'express';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../src/config.js';
import { breakerFor, CircuitBreaker } from '../src/ecosystem/CircuitBreaker.js';
import { PluginRuntime } from '../src/ecosystem/PluginRuntime.js';
import { attachProfileApi, publicProfileSettings } from '../src/http/profileApi.js';

function setup(t: TestContext, name: string) {
  const dir = mkdtempSync(join(tmpdir(), name));
  const plugins = join(dir, 'plugins');
  mkdirSync(plugins);
  // A fresh object: the parsed profile list is cached per config object.
  const config = { ...loadConfig('server', { quiet: true }), profiles: { 'acct-a': {}, 'acct-b': {} } };
  Object.assign(config.browser, { headless: true, userDataDir: join(dir, 'profile'), restoreWorkspace: false, settleMs: 60, showAgentPointer: false });
  config.browser.ambientMouse.enabled = false;
  Object.assign(config.audit, { directory: join(dir, 'audit'), captureScreenshots: false });
  Object.assign(config.challenge, { ocrPrewarm: 'off', maxOcrAttempts: 0 });
  config.ecosystem = { pluginsDir: plugins };
  const capabilities = createLocalCapabilities(config);
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities);
  const eco = new PluginRuntime(runtime, new ChallengeBroker(runtime, config, capabilities), breakerFor(runtime.audit));
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 });
  });
  const write = (file: string, value: unknown) => writeFileSync(join(plugins, file), typeof value === 'string' ? value : JSON.stringify(value));
  return { dir, plugins, config, runtime, eco, write };
}

test('#124-1: listing, inspecting and validating never execute a module; running needs a trusted hash of code and manifest', async t => {
  const { dir, plugins, config, eco, write } = setup(t, 'wm-124-code-');
  const marker = join(dir, 'executed.txt');
  const code = `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'x');\nexport async function run(ctx) { return { profile: ctx.profileFor('write') }; }\n`;
  const manifest = { id: 'coded', version: '1.0.0', module: './coded.mjs', tracks: { writeProfile: 'acct-a' } };
  write('coded.mjs', code);
  write('coded.json', manifest);
  write('orphan.mjs', code);
  write('escape.json', { id: 'escape', version: '1', module: '../outside.mjs' });
  writeFileSync(join(dir, 'outside.mjs'), code);

  const { plugins: found, skipped } = eco.scan();
  assert.ok(found.some(m => m.id === 'coded'));
  assert.equal(found.some(m => m.id === 'escape'), false);
  assert.match(skipped.find(s => s.source.endsWith('orphan.mjs'))?.reason ?? '', /No JSON manifest/);
  assert.match(skipped.find(s => s.source.endsWith('escape.json'))?.reason ?? '', /outside/);
  const byId = await eco.load('coded'), byPath = await eco.load(join(plugins, 'coded.mjs'));
  assert.equal(byId.module?.sha256, byPath.module?.sha256);
  assert.equal(eco.isTrusted(byId), false);
  await assert.rejects(eco.load(join(plugins, 'orphan.mjs')), /no manifest/);
  await assert.rejects(eco.run('coded'), { code: 'ACTION_DENIED' });
  await assert.rejects(eco.run('coded', { dryRun: true }), { code: 'ACTION_DENIED' });
  assert.equal(existsSync(marker), false);

  config.ecosystem!.trustedModules = [byId.module!.sha256];
  assert.deepEqual((await eco.run('coded')).customResult, { profile: 'acct-a' });
  assert.equal(existsSync(marker), true);
  write('coded.json', { ...manifest, tracks: { writeProfile: 'acct-b' } });
  await assert.rejects(eco.run('coded'), { code: 'ACTION_DENIED' });
  write('coded.json', manifest);
  write('coded.mjs', code + ' ');
  await assert.rejects(eco.run('coded'), { code: 'ACTION_DENIED' });
});

test('#124-2: the read track refuses every click and write before the first step runs, whatever the label says', async t => {
  const { runtime, eco, write } = setup(t, 'wm-124-track-');
  let opened = 0;
  t.mock.method(runtime, 'tabs', async () => { opened++; return { id: 1 }; });
  const attempts = [...['Post', 'Publish', 'Delete', '发布', '发送', '点赞', '关注', '删除', 'Next page'].map(text => ({ actKind: 'click', text })),
    { actKind: 'click', ref: 'e7' }, { actKind: 'click', selector: '#go' }, { ref: 'e7' }, { actKind: 'press', text: 'Enter' }, { actKind: 'type', text: 'x' }];
  for (const attempt of attempts) {
    write('w.json', { id: 'w', version: '1', steps: [{ kind: 'navigate', url: 'https://example.test/' }, { track: 'read', kind: 'act', ...attempt }] });
    await assert.rejects(eco.run('w'), /mutating action/, JSON.stringify(attempt));
  }
  assert.equal(opened, 0);
});

test('#124-3: steps act in the tab of their own profile even when another account has focus', async t => {
  const { runtime, eco, write } = setup(t, 'wm-124-route-');
  const clicks: string[] = [];
  const server = createServer((req, res) => {
    if (req.url!.startsWith('/clicked')) clicks.push(req.url!);
    res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>${req.url}</title><button id="go" onclick="fetch('/clicked?from=' + location.pathname)">发布</button><p>${'Local fixture text. '.repeat(20)}</p>`);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  write('two.json', {
    id: 'two', version: '1', tracks: { writeProfile: 'acct-a', readProfile: 'acct-b' }, guardrails: { dwellMsRange: [1, 2] },
    steps: [{ track: 'write', kind: 'navigate', url: base + '/a' }, { track: 'read', kind: 'navigate', url: base + '/b' },
      { track: 'write', kind: 'act', actKind: 'click', selector: '#go' }, { track: 'read', kind: 'read' }, { track: 'write', kind: 'snapshot' }]
  });
  const result = await eco.run('two');
  assert.equal(result.ok, true, result.haltedReason);
  for (let i = 0; i < 40 && !clicks.length; i++) await new Promise(r => setTimeout(r, 50));
  assert.deepEqual(clicks, ['/clicked?from=/a']);
  const pageOf = Object.fromEntries(result.pages!.map(p => [p.profile, p.page]));
  assert.equal(await runtime.profileOf(pageOf['acct-a']), 'acct-a');
  assert.equal(await runtime.profileOf(pageOf['acct-b']), 'acct-b');
  assert.match(JSON.stringify(result.traces[3].detail), /\/b/);
  assert.match(JSON.stringify(result.traces[4].detail), /\/a/);
  assert.equal(breakerFor(runtime.audit).statusFor('acct-a').writesLastHour, 1);

  t.mock.method(runtime, 'profileOf', async () => 'acct-b');
  write('mismatch.json', { id: 'mismatch', version: '1', tracks: { writeProfile: 'acct-a' }, steps: [{ track: 'write', kind: 'navigate', url: base + '/x' }] });
  await assert.rejects(eco.run('mismatch'), /Expected a tab in profile acct-a/);
  write('nopage.json', { id: 'nopage', version: '1', tracks: { writeProfile: 'acct-a' }, steps: [{ track: 'write', kind: 'act', actKind: 'click', selector: '#go' }] });
  await assert.rejects(eco.run('nopage'), /has no page/);
  assert.equal(clicks.length, 1);
});

test('#124-4: a tripped breaker and the hourly cap survive a restart, and only a person clears them', async t => {
  const { dir, config, runtime } = setup(t, 'wm-124-breaker-');
  const file = join(dir, 'workflow-breakers.json');
  let now = 1_000_000_000_000;
  const first = new CircuitBreaker(runtime.audit, () => now, file);
  first.recordWrite('acct-a');
  first.trip('acct-b', 'Account logged_out', ['logged_out']);
  const second = new CircuitBreaker(runtime.audit, () => now, file);
  assert.equal(second.canWrite('acct-a', 1).allowed, false);
  assert.match(second.canWrite('acct-b').reason ?? '', /logged_out/);
  now += 3_700_000;
  assert.equal(second.canWrite('acct-a', 1).allowed, true);
  assert.equal(second.canWrite('acct-b').allowed, false);
  second.recordWrite('acct-b');
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8')).writes), ['acct-b']);

  breakerFor(runtime.audit).trip('acct-b', 'Account logged_out', ['logged_out']);
  const app = express();
  attachProfileApi(app, runtime);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(done => server.once('listening', done));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/profiles/acct-b/reset-breaker`;
  const row = () => publicProfileSettings(config, runtime).find(p => p.name === 'acct-b') as { workflowStopped?: { reason?: string } };
  assert.match(row().workflowStopped?.reason ?? '', /logged_out/);
  assert.equal((await fetch(url, { method: 'POST', headers: { origin: 'https://evil.test' } })).status, 403);
  assert.ok(row().workflowStopped);
  assert.equal((await fetch(url, { method: 'POST' })).status, 200);
  assert.equal(row().workflowStopped, undefined);
  assert.equal(new CircuitBreaker(runtime.audit, () => now, file).isOpen('acct-b'), false);

  writeFileSync(file, '{ broken');
  assert.match(new CircuitBreaker(runtime.audit, () => now, file).canWrite('acct-a').reason ?? '', /cannot be read/);
});
