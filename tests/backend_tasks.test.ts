import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { loadConfig } from '../src/config.js';
import { recover } from '../src/browser/Recovery.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { HumanHelp } from '../src/tasks/HumanHelp.js';
import { describeTab, matchesCloseFilter, partitionTabs } from '../src/tasks/tabs.js';
import { identifyTaskClient, TASK_DISCONNECT_MS, TASK_IDLE_MS, TaskStore } from '../src/tasks/TaskStore.js';
import { clients, connectClient } from '../src/tasks/clients.js';
import { buildTaskSteps } from '../src/tasks/stepFormat.js';
import { removeDir } from './fixtures/removeDir.js';

function temp(t: { after(fn: () => void): void }) {
  const folder = mkdtempSync(join(tmpdir(), 'waymark-backend-'));
  t.after(() => removeDir(folder));
  return folder;
}

test('TaskStore isolates bindings, restores groups, persists state and expires inactivity', t => {
  let now = Date.parse('2026-12-08T00:00:00Z');
  const directory = temp(t);
  const store = new TaskStore(directory, () => now);
  const client = identifyTaskClient({ name: 'codex-mcp-client', version: '1.0' });
  const a = store.connect('a', client, true);
  const b = store.connect('b', client, true);
  assert.notEqual(a.id, b.id);
  assert.notEqual(a.groupId, b.groupId);
  assert.throws(() => store.rebind('b', a.groupId, true), { code: 'TAB_OWNED_BY_OTHER_TASK' });
  store.record(a.id, 'Reading', { url: 'https://local.test/path?token=secret', page: 1, chars: 20, thumbnail: 'trace.jpg' });
  assert.equal(a.name, 'Browsing local.test');
  assert.equal(a.stats.tokensEst, 5);
  assert.deepEqual(a.sites, ['https://local.test']);
  store.rename(a.id, 'Inventory');
  store.disconnect('a');
  assert.equal(a.status, 'working');
  now += TASK_DISCONNECT_MS - 1;
  store.touch(b.id);
  store.expire(1);
  assert.equal(a.status, 'working', 'idle expiry cannot shorten disconnect grace');
  assert.equal(store.rebind('b', a.groupId, true).id, a.id);
  assert.equal(b.status, 'done');
  now += TASK_IDLE_MS;
  store.expire();
  assert.equal(a.status, 'idle');
  assert.equal(store.active().length, 0);
  assert.equal(new TaskStore(directory, () => now).get(a.id)?.name, 'Inventory');
  store.finish(a.id, 'stopped');
  assert.throws(() => store.rebind('c', a.groupId, true), { code: 'TASK_STOPPED' });
});

test('expiry defers in-flight calls and finishes disconnected tasks at the deadline even with idle disabled', t => {
  let now = 0;
  const store = new TaskStore(temp(t), () => now);
  const client = identifyTaskClient({ name: 'codex' });
  const task = store.connect('original', client, true);
  const finishCall = store.beginCall(task.id);
  store.disconnect('original');
  now = TASK_DISCONNECT_MS;
  store.expire(0);
  assert.equal(task.status, 'working');
  finishCall();
  store.expire(0);
  assert.equal(task.status, 'done');
  assert.equal(store.active().length, 0);
  assert.equal(store.get(task.id)?.status, 'done');
});

test('client identity uses clientInfo or versioned CLI self-report, not User-Agent', () => {
  assert.deepEqual(identifyTaskClient({ name: 'claude-code', version: '1.2' }), { kind: 'claude-code', label: 'Claude Code', version: '1.2' });
  assert.equal(identifyTaskClient({ name: 'Claude Desktop' }).kind, 'unknown');
  assert.equal(identifyTaskClient({ name: 'Visual Studio Code' }).kind, 'vscode');
  assert.equal(identifyTaskClient(undefined, 'python-urllib').kind, 'unknown');
  assert.deepEqual(identifyTaskClient({ name: 'claude-code' }, 'cli/0.9.0'), { kind: 'cli', label: 'Waymark CLI', version: '0.9.0' });
});

test('tabs partition by task ID; batch filters intersect and empty filters match nothing', t => {
  const store = new TaskStore(temp(t));
  const a = store.connect('a', identifyTaskClient()), b = store.connect('b', identifyTaskClient());
  const entry = { taskId: a.id, groupId: a.groupId, error: 'NAVIGATION_FAILED' as const, lastUsed: 0 };
  const page = { url: 'about:blank', title: '', active: false };
  const tabs = partitionTabs([
    describeTab({ ...page, id: 1 }, entry, store),
    describeTab({ ...page, id: 2 }, { taskId: b.id, groupId: b.groupId, lastUsed: 0 }, store),
    describeTab({ ...page, id: 3 }, undefined, store)
  ], a.id);
  assert.deepEqual([tabs.mine[0].id, tabs.otherAgents[0].id, tabs.user[0].id], [1, 2, 3]);
  assert.equal(tabs.mine[0].error, 'NAVIGATION_FAILED');
  assert.equal(tabs.mine[0].sessionLabel, a.name);
  assert.equal(tabs.mine[0].sessionLabel, tabs.mine[0].taskName);
  assert.equal(tabs.user[0].sessionLabel, undefined);
  assert.equal(matchesCloseFilter(entry, a.id, {}, 60_000), false);
  assert.equal(matchesCloseFilter(entry, b.id, { task: 'mine', error: true }, 60_000), false);
  assert.equal(matchesCloseFilter(entry, a.id, { task: 'mine', error: true, idleMinutes: 2 }, 60_000), false);
  assert.equal(matchesCloseFilter(entry, a.id, { task: 'mine', error: true, idleMinutes: 1 }, 60_000), true);
});

test('human help wakes waiters, tracks remaining requests, and cancels on stop', async t => {
  const store = new TaskStore(temp(t));
  const task = store.connect('a', identifyTaskClient());
  const help = new HumanHelp(store);
  const captcha = help.request(task.id, { kind: 'captcha', page: 4, reason: 'Please verify' }, 'challenge-1');
  assert.equal(help.request(task.id, { kind: 'captcha', reason: 'Duplicate' }, 'challenge-1'), captcha);
  const login = help.request(task.id, { kind: 'login', page: 7, reason: 'Please sign in' });
  assert.equal(task.status, 'waiting_human');
  await assert.rejects(help.wait(login.id, 'wrong', 0), { code: 'USAGE' });
  assert.equal((await help.wait(login.id, task.id, 1)).status, 'pending');
  const waiting = help.wait(login.id, task.id);
  help.finish(login.id, 'resolved', 'Signed in');
  assert.equal((await waiting).note, 'Signed in');
  assert.equal(task.needsLook?.pageId, 4);
  store.finish(task.id, 'stopped');
  assert.equal(captcha.status, 'cancelled');
  assert.equal(task.status, 'stopped');
});

test('recovery caps the whole attempt, aborts late work and retries transient errors', async () => {
  let captured: AbortSignal | undefined;
  const start = performance.now();
  await assert.rejects(recover(signal => { captured = signal; return new Promise(() => {}); }, 25), /exceeded 25 ms/);
  assert.ok(performance.now() - start < 1000);
  assert.equal(captured?.aborted, true);
  let calls = 0;
  assert.equal(await recover(async () => { if (++calls === 1) throw Error('offline'); return 'connected'; }, 100, [0, 0]), 'connected');
  assert.equal(calls, 2);
});

test('configuration merges form, local file and runtime settings in order', t => {
  const root = temp(t);
  const form = join(root, 'form.json'), local = join(root, 'local.json'), settings = join(root, 'settings.json');
  writeFileSync(form, JSON.stringify({ settingsFile: settings, browser: { allowPageScripts: false, settleMs: 9 } }));
  writeFileSync(local, JSON.stringify({ browser: { allowPageScripts: true }, lockInputWhileWorking: false }));
  writeFileSync(settings, JSON.stringify({ browser: { allowPageScripts: false }, forbidCrossTask: true }));
  const config = loadConfig('desktop', { form, local, quiet: true });
  assert.equal(config.browser.allowPageScripts, false);
  assert.equal(config.browser.settleMs, 9);
  assert.equal(config.taskSettings?.forbidCrossTask, true);
  assert.equal(config.taskSettings?.lockInputWhileWorking, false);
  assert.equal(config.browser.mouse.minSteps, 8);
});

test('configuration provenance: both modes merge default -> form -> shared local -> runtime settings, report a missing settings file, and PAGE_SCRIPTS_OFF names the real paths', async t => {
  const root = temp(t);
  const form = join(root, 'form.json'), local = join(root, 'shared-local.json'), settings = join(root, 'runtime-settings.json');
  writeFileSync(form, JSON.stringify({ settingsFile: settings, browser: { allowPageScripts: false, settleMs: 7 } }));
  writeFileSync(local, JSON.stringify({ browser: { allowPageScripts: true, settleMs: 8 } }));
  const load = (mode: 'server' | 'desktop') => {
    const logs: string[] = [];
    const log = t.mock.method(console, 'log', (...args: unknown[]) => { logs.push(args.map(String).join(' ')); });
    try { return { config: loadConfig(mode, { form, local }), logs }; } finally { log.mock.restore(); }
  };
  for (const mode of ['server', 'desktop'] as const) {
    const { config, logs } = load(mode);
    assert.equal(config.mode, mode);
    assert.equal(config.browser.settleMs, 8);
    assert.equal(config.browser.allowPageScripts, true);
    assert.equal(config.configProvenance?.local, resolve(local));
    assert.equal(config.configProvenance?.localFound, true);
    assert.equal(config.configProvenance?.settingsFile, resolve(settings));
    assert.equal(config.configProvenance?.settingsFound, false);
    assert.ok(logs.some(line => line.includes(resolve(settings)) && /not found/.test(line) && /create/.test(line)), logs.join('\n'));
    assert.equal(existsSync(settings), false, 'loading never creates the runtime settings file');
  }
  writeFileSync(settings, JSON.stringify({ browser: { allowPageScripts: false } }));
  for (const mode of ['server', 'desktop'] as const) {
    const { config, logs } = load(mode);
    assert.equal(config.browser.allowPageScripts, false, 'runtime settings are read last');
    assert.equal(config.configProvenance?.settingsFound, true);
    assert.deepEqual(config.configProvenance?.sources.slice(1), [form, local, settings]);
    assert.ok(!logs.some(line => /not found/.test(line)), logs.join('\n'));
  }
  assert.equal(loadConfig('server', { form, local: join(root, 'absent-local.json'), quiet: true }).configProvenance?.localFound, false);

  const config = loadConfig('desktop', { form, local, quiet: true });
  config.settingsFile = join(root, 'fixture', 'settings.json'); // a fixture moving the file after loading
  await assert.rejects(BrowserRuntime.prototype.evaluate.call({ config } as never, undefined, 'document.title'), (error: any) => {
    assert.equal(error.code, 'PAGE_SCRIPTS_OFF');
    assert.ok(error.message.includes(resolve(local)), error.message);
    assert.ok(error.message.includes(resolve(config.settingsFile)), error.message);
    assert.doesNotMatch(error.message, /in config\/local\.json/);
    assert.deepEqual(error.data.howToEnable, { browser: { allowPageScripts: true } });
    assert.equal(error.data.localFile, resolve(local));
    assert.equal(error.data.settingsFile, resolve(config.settingsFile));
    return true;
  });
});

test('client setup backs up original contents and never replaces a Waymark entry', t => {
  const path = join(temp(t), 'mcp.json');
  const original = '{"mcpServers":{"existing":{"url":"http://localhost:1234/mcp"}}}';
  writeFileSync(path, original);
  const targets = [{ kind: 'cursor', field: 'mcpServers', root: path, path }];
  const url = 'http://127.0.0.1:19418/mcp';
  const result = connectClient('cursor', url, targets);
  assert.equal(readFileSync(result.backup!, 'utf8'), original);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).mcpServers, { existing: { url: 'http://localhost:1234/mcp' }, waymark: { url } });
  assert.equal(connectClient('cursor', 'http://localhost:1/mcp', targets).changed, false);
});

test('client setup changes the file behind a link and leaves the link', t => {
  const root = temp(t), kept = join(root, 'dotfiles.json'), path = join(root, 'mcp.json');
  writeFileSync(kept, '{"mcpServers":{}}');
  try { symlinkSync(kept, path, 'file'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error; t.skip('this user may not make links on Windows'); return; }
  const targets = [{ kind: 'cursor', field: 'mcpServers', root, path }], mcp = 'http://127.0.0.1:19418/mcp';
  assert.equal(connectClient('cursor', mcp, targets).changed, true);
  assert.equal(lstatSync(path).isSymbolicLink(), true);
  assert.deepEqual(JSON.parse(readFileSync(kept, 'utf8')).mcpServers.waymark, { url: mcp });
});

test('client setup preserves JSONC comments and writes the Claude Code HTTP transport', t => {
  const root = temp(t);
  const code = join(root, 'mcp.json'), claude = join(root, 'claude.json');
  writeFileSync(code, '{\n  // Existing servers\n  "servers": { "local": { "command": "local" }, },\n}\n');
  const mcp = 'http://127.0.0.1:19418/mcp';
  const targets = [{ kind: 'vscode', field: 'servers', root, path: code }, { kind: 'claude-code', field: 'mcpServers', root, path: claude }];
  connectClient('vscode', mcp, targets);
  const result = readFileSync(code, 'utf8');
  assert.match(result, /\/\/ Existing servers/);
  assert.match(result, /"local"/);
  assert.match(result, /"waymark":[\s\S]*"type": "http"/);
  connectClient('claude-code', mcp, targets);
  assert.deepEqual(JSON.parse(readFileSync(claude, 'utf8')).mcpServers.waymark, { type: 'http', url: mcp });
});

test('TaskStore.addThumbnail deduplicates & caps at 20, buildTaskSteps cleans noise/failures, clients reflects connectClient', t => {
  const dir = temp(t);
  const store = new TaskStore(dir);
  const client = identifyTaskClient({ name: 'claude-code', version: '2.0' });
  const task = store.connect('sess-thumb', client, true);
  for (let i = 1; i <= 25; i++) store.addThumbnail(task.id, `shot-${i}.jpg`);
  store.addThumbnail(task.id, 'shot-25.jpg');
  assert.equal(task.thumbnails.length, 20);
  assert.equal(task.thumbnails[0], 'shot-6.jpg');
  assert.equal(task.thumbnails[19], 'shot-25.jpg');

  const now = Date.now();
  const steps = buildTaskSteps([
    { id: 'e1', timestamp: new Date(now - 2000).toISOString(), action: 'tabs.list', status: 'success' } as any,
    { id: 'e2', timestamp: new Date(now - 1900).toISOString(), action: 'mcp.call', status: 'success', detail: { tool: 'whoami', ok: true } } as any,
    { id: 'e3', timestamp: new Date(now - 1800).toISOString(), action: 'navigate', pageId: 1, status: 'started', after: { url: 'https://example.com', title: 'Example' } } as any,
    { id: 'e4', timestamp: new Date(now - 1700).toISOString(), action: 'navigate', pageId: 1, status: 'success', durationMs: 250, after: { url: 'https://example.com', title: 'Example' } } as any,
    { id: 'e5', timestamp: new Date(now - 1600).toISOString(), action: 'mcp.call', status: 'success', actor: { tool: 'click' }, detail: { ok: false, error: 'Element detached' } } as any,
  ], now);
  assert.equal(steps.length, 2);
  assert.equal(steps[0].status, 'failure');
  assert.equal(steps[0].error, 'Element detached');
  assert.equal(steps[1].status, 'success');
  assert.equal(steps[1].text, 'Opened the page: Example');

  const cfgPath = join(dir, 'cursor.json');
  writeFileSync(cfgPath, '{}');
  const targets = [{ kind: 'cursor', field: 'mcpServers', root: dir, path: cfgPath }];
  const mcp = 'http://127.0.0.1:19510/mcp';
  assert.equal(clients(store, mcp, targets)[0].configured, false);
  assert.equal(clients(store, mcp, targets)[0].connected, false);
  connectClient('cursor', mcp, targets);
  const updated = clients(store, mcp, targets)[0];
  assert.equal(updated.configured, true);
  assert.equal(updated.connected, true);
});
