import { freeLoopbackPort } from './fixtures/freePort.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { rm } from 'node:fs/promises';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../src/config.js';
import { AuditLog, type AuditEvent } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { acquireUserDataLock, isLockHolderAlive, LOCK_FILE, readProcessStartTime } from '../src/core/userDataLock.js';
import { WaymarkError } from '../src/errors.js';
import { startServer } from '../src/server.js';
import { ProfileShardRouter } from '../src/browser/shard/ProfileShardRouter.js';
import type { AppConfig } from '../src/types.js';

// Issue #10: one process per userData directory, and engine shards behind one endpoint.

const rejection = async (work: () => Promise<unknown>) => await work().then(() => assert.fail('resolved'), (failure: unknown) => failure as WaymarkError);

function chromiumConfig(root: string, extra: Partial<AppConfig> = {}): AppConfig {
  const config = { ...loadConfig('server', { quiet: true }), ...extra };
  config.browser = { ...config.browser, headless: true, userDataDir: join(root, 'profile'), settleMs: 0, restoreWorkspace: false, ambientMouse: { ...config.browser.ambientMouse, enabled: false } };
  config.audit = { ...config.audit, directory: join(root, 'audit'), captureScreenshots: false };
  config.taskDirectory = join(root, 'tasks');
  return config;
}

async function fixtureServer(): Promise<{ server: Server; base: string }> {
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><title>Fixture ${req.url}</title><main><h1>Fixture</h1><p>Page ${req.url}</p></main>`);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', () => done()));
  const address = server.address() as { port: number };
  return { server, base: `http://127.0.0.1:${address.port}` };
}

test('userData lock: a second holder is refused naming the directory and PID; stale and recycled PIDs are reclaimed; release frees it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'waymark-lock-'));
  try {
    const first = acquireUserDataLock(dir, { role: 'control', port: 9590 });
    assert.equal(first.info.pid, process.pid);
    assert.equal(first.info.role, 'control');
    assert.ok(existsSync(join(dir, LOCK_FILE)));
    const again = (() => { try { acquireUserDataLock(dir); } catch (error) { return error as WaymarkError; } assert.fail('second lock taken'); })();
    assert.ok(again instanceof WaymarkError);
    assert.equal(again.code, 'USAGE');
    assert.match(again.message, new RegExp(`userData directory "${realpathSync(dir).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}" is already in use by Waymark \\(PID ${process.pid}`));
    assert.equal(again.data.holderPid, process.pid);
    first.release();
    assert.equal(existsSync(join(dir, LOCK_FILE)), false, 'release removes the lock file');

    // A lock left by a process that is gone (crash, kill -9, reboot) does not wedge startup.
    writeFileSync(join(dir, LOCK_FILE), JSON.stringify({ token: 'old', pid: 99999999, processStartTime: '', startedAt: '2020-01-01T00:00:00.000Z' }));
    const reclaimed = acquireUserDataLock(dir);
    assert.equal(reclaimed.info.pid, process.pid);
    reclaimed.release();

    if (process.platform === 'linux') {
      // The PID is alive but belongs to another process now (recycled after a crash): its start time differs.
      assert.notEqual(readProcessStartTime(process.pid), '');
      assert.equal(isLockHolderAlive({ pid: process.ppid, processStartTime: '1' }), false);
      writeFileSync(join(dir, LOCK_FILE), JSON.stringify({ token: 'recycled', pid: process.ppid, processStartTime: '1', startedAt: '2020-01-01T00:00:00.000Z' }));
      const recycled = acquireUserDataLock(dir);
      recycled.release();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('userData lock across processes: a live holder in another process is refused until it exits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'waymark-lock-x-'));
  const module = pathToFileURL(resolve('src/core/userDataLock.ts')).href;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
    `const { acquireUserDataLock } = await import(${JSON.stringify(module)}); acquireUserDataLock(${JSON.stringify(dir)}); console.log('locked'); setInterval(() => {}, 1000);`], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await new Promise<void>((done, fail) => { child.stdout!.on('data', chunk => { if (String(chunk).includes('locked')) done(); }); child.once('exit', code => fail(new Error(`child exited ${code}`))); });
    const refused = (() => { try { acquireUserDataLock(dir); } catch (error) { return error as WaymarkError; } assert.fail('lock of a live process taken'); })();
    assert.equal(refused.code, 'USAGE');
    assert.equal(refused.data.holderPid, child.pid);
    child.kill('SIGKILL');
    await new Promise(done => child.once('exit', done));
    const mine = acquireUserDataLock(dir);
    mine.release();
  } finally { child.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }); }
});

test('a second BrowserRuntime on a locked userData directory fails at launch; close() frees the lock', async () => {
  const root = mkdtempSync(join(tmpdir(), 'waymark-lock-rt-'));
  const config = chromiumConfig(root);
  const first = new BrowserRuntime(config, new AuditLog(config.audit.directory), createLocalCapabilities(config));
  const second = new BrowserRuntime({ ...config }, new AuditLog(config.audit.directory), createLocalCapabilities(config));
  try {
    await first.launch();
    const started = Date.now();
    const refused = await rejection(() => second.launch());
    assert.equal(refused.code, 'USAGE');
    assert.match(refused.message, /userData directory ".*profile" is already in use by Waymark \(PID \d+/);
    assert.ok(Date.now() - started < 2000, 'refused at once, before any browser starts');
    await first.close();
    await second.launch();
    assert.deepEqual(await second.tabs('list'), [], 'launch acquired the lock without opening a browser');
    assert.equal(existsSync(join(config.browser.userDataDir, LOCK_FILE)), true);
  } finally {
    await first.close().catch(() => undefined);
    await second.close().catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
});

test('profile placement is disjoint, sticky and least-loaded with stable tie-breaking', () => {
  const router = new ProfileShardRouter();
  const loads = new Map<number, number>();
  const placed = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'].map(profile => router.assignShard(profile, loads, [1, 2]));
  assert.deepEqual([...new Set(placed)].sort(), [1, 2]);
  assert.equal(router.profilesOf(1).length, 3, 'six profiles spread three and three');
  assert.equal(router.assignShard('p1', new Map([[placed[0], 99]]), [1, 2]), placed[0], 'a bound profile never moves');
  router.pin('default', 0);
  assert.throws(() => router.pin('default', 1), /already lives on shard 0/);
});

const PROFILES = totalmem() < 5 * 1024 ** 3 ? ['p1', 'p2'] : ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'];

interface Mcp { call(name: string, args: Record<string, unknown>): Promise<any> }

async function mcpSession(base: string, client: string): Promise<Mcp> {
  const post = async (body: unknown, session?: string) => {
    const response = await fetch(base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-03-26', ...(session ? { 'mcp-session-id': session } : {}) }, body: JSON.stringify(body) });
    const text = await response.text();
    const data = text.split('\n').filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5)));
    return { session: response.headers.get('mcp-session-id') ?? session, message: data[0] ?? (text ? JSON.parse(text) : undefined) };
  };
  const { session } = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: client, version: '1.0' } } });
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, session!);
  let id = 1;
  return {
    async call(name, args) {
      const { message } = await post({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }, session!);
      const text: string = message?.result?.content?.[0]?.text ?? '';
      const body = text.replace(/^\[UNTRUSTED_PAGE_CONTENT[^\n]*\n/, '').replace(/\n\[END_UNTRUSTED_PAGE_CONTENT[\s\S]*$/, '');
      let parsed: any = body;
      try { parsed = JSON.parse(body); } catch { /* plain text */ }
      if (message?.result?.isError) throw Object.assign(new Error(typeof parsed === 'object' ? parsed.error : String(parsed)), { payload: parsed });
      return parsed;
    }
  };
}

test('engine shards: one MCP endpoint, disjoint profiles, global page ids, one ledger, and a killed shard recovers alone', { timeout: 180000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'waymark-shards-'));
  const { server: fixture, base: site } = await fixtureServer();
  const config = chromiumConfig(root, { engine: { shards: 2, maxPagesPerShard: 4, workerTimeoutMs: 90_000 } });
  config.profiles = Object.fromEntries(PROFILES.map(profile => [profile, {}]));
  config.server = { ...config.server, port: await freeLoopbackPort() };
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), createLocalCapabilities(config));
  const challenges = { list: () => [], command: async () => ({}), prepare: () => undefined } as never;
  const http = await startServer(config, runtime, challenges);
  const base = `http://127.0.0.1:${config.server.port}`;
  try {
    const agents = await Promise.all(PROFILES.map(profile => mcpSession(base, `agent-${profile}`)));
    // Concurrent opens across all profiles, two tabs each, through the single endpoint.
    const opened = await Promise.all(PROFILES.flatMap((profile, i) => [1, 2].map(n => agents[i].call('tabs', { action: 'new', url: `${site}/${profile}/${n}`, profile }))));
    const ids = opened.map(tab => tab.id ?? tab.page ?? tab.pageId);
    const expectedTabs = PROFILES.length * 2;
    assert.deepEqual([...ids].sort((a, b) => a - b), Array.from({ length: expectedTabs }, (_, i) => i + 1), 'globally unique, sequential page ids');

    // Each profile lives on exactly one shard, and both shards serve.
    const shardsOf = new Map<string, Set<number>>();
    for (const tab of runtime.engineShards.table.tabs.values()) (shardsOf.get(tab.profile) ?? shardsOf.set(tab.profile, new Set()).get(tab.profile)!).add(tab.shardId);
    for (const profile of PROFILES) assert.equal(shardsOf.get(profile)?.size, 1, `${profile} lives on one shard`);
    assert.deepEqual([...new Set([...shardsOf.values()].flatMap(set => [...set]))].sort(), [1, 2]);

    // Concurrent navigate + read on every profile's tabs.
    await Promise.all(PROFILES.map((profile, i) => agents[i].call('navigate', { page: ids[i * 2], url: `${site}/${profile}/moved` })));
    const reads = await Promise.all(PROFILES.map((profile, i) => agents[i].call('read', { page: ids[i * 2] })));
    reads.forEach((read, i) => assert.match(JSON.stringify(read), new RegExp(`Page /${PROFILES[i]}/moved`)));
    const listed = await agents[0].call('tabs', { action: 'list' });
    assert.equal(listed.mine.length, 2, 'the session sees its own two tabs as its task\'s');
    assert.equal(listed.mine.length + listed.otherAgents.length + listed.user.length, expectedTabs, 'and every shard\'s tabs in one list');

    // One ledger: the control plane's file holds the shards' entries, with their page ids and profiles.
    await runtime.audit.flush();
    const ledger = readFileSync(join(config.audit.directory, 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as AuditEvent);
    for (const id of ids) assert.ok(ledger.some(event => event.pageId === id && event.action === 'tabs.new'), `tabs.new of ${id} in the ledger`);
    assert.ok(ledger.filter(event => event.action === 'navigate' && event.status === 'success').length >= PROFILES.length);
    assert.equal(new Set(ledger.map(event => event.sequence)).size, ledger.length, 'one sequence');

    const health = await (await fetch(base + '/api/health')).json();
    assert.ok(health.eventLoopLagMs.p90 < 100, `control-plane lag p90 ${health.eventLoopLagMs.p90} ms`);
    assert.equal(health.shards.length, 2);
    assert.equal(health.livePages, expectedTabs);

    // Fault isolation: kill shard 1 while shard 2 serves.
    const victim = health.shards.find((shard: { id: number }) => shard.id === 1);
    const survivors = PROFILES.map((profile, i) => ({ profile, i })).filter(({ profile }) => !victim.profiles.includes(profile));
    const victims = PROFILES.map((profile, i) => ({ profile, i })).filter(({ profile }) => victim.profiles.includes(profile));
    process.kill(victim.pid, 'SIGKILL');
    const during = await Promise.allSettled(survivors.flatMap(({ profile, i }) => [0, 1].map(() => agents[i].call('read', { page: ids[i * 2 + 1] }).then(read => assert.match(JSON.stringify(read), new RegExp(`Page /${profile}/2`))))));
    assert.deepEqual(during.filter(item => item.status === 'rejected'), [], 'the other shard keeps serving');

    // Survivor replies do not imply the coordinator received the victim's exit event.
    // Wait only for the generation change, not readiness. The first read must join recovery without a retry.
    while (runtime.engineShards.health().some(shard => shard.id === victim.id && shard.pid === victim.pid)) {
      t.signal.throwIfAborted();
      await new Promise(resolve => setTimeout(resolve, 20));
    }

    // Shard 1 comes back by itself; its tabs are lazy tabs with their old ids and profiles.
    for (const { profile, i } of victims) {
      const read = await agents[i].call('read', { page: ids[i * 2] });
      assert.match(JSON.stringify(read), new RegExp(`Page /${profile}/moved`));
      const moved = await agents[i].call('navigate', { page: ids[i * 2 + 1], url: `${site}/${profile}/after` });
      assert.equal(moved.pageId ?? moved.page, ids[i * 2 + 1]);
    }
    const after = await (await fetch(base + '/api/health')).json();
    assert.equal(after.shards.find((shard: { id: number }) => shard.id === 1).restarts, 1);
    assert.notEqual(after.shards.find((shard: { id: number }) => shard.id === 1).pid, victim.pid);
    const actions = runtime.audit.list(1000).map(event => event.action);
    assert.ok(actions.includes('shard.crashed') && actions.includes('shard.recovered'));
  } finally {
    await http.close().catch(() => undefined);
    await runtime.close().catch(() => undefined);
    fixture.closeAllConnections();
    fixture.close();
    await rm(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
  }
});
