import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createCapabilities } from '../src/capabilities/local.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../src/config.js';
import type { WaymarkError } from '../src/errors.js';
import { createMcpServer } from '../src/mcp/server.js';
import { TaskStore } from '../src/tasks/TaskStore.js';
import { removeDir } from './fixtures/removeDir.js';

interface Kit { runtime: BrowserRuntime; tasks: TaskStore; site: string; config: ReturnType<typeof loadConfig>; capabilities: Awaited<ReturnType<typeof createCapabilities>>; agent(name: string): Actor }

async function withRuntime(work: (kit: Kit) => Promise<void>, engine: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-160-'));
  const server = createServer((req, res) => {
    if (req.url === '/broken') { req.socket.destroy(); return; }
    if (req.url === '/file') { res.writeHead(200, { 'content-disposition': 'attachment; filename="a.txt"' }); res.end('a'); return; }
    if (req.url === '/hang.js') return; // never answered: the page around it commits and stays unfinished
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><title>${req.url}</title><body><p>${`Text of ${req.url}. `.repeat(20)}</p>${req.url === '/partial' ? '<script src="/hang.js"></script>' : ''}</body>`);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const site = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const config = { ...loadConfig('server', { quiet: true }) };
  Object.assign(config.browser, { headless: true, userDataDir: join(dir, 'profile'), restoreWorkspace: false, settleMs: 20 });
  config.browser.ambientMouse.enabled = false;
  config.settingsFile = join(dir, 'settings.json');
  config.audit.directory = join(dir, 'audit');
  config.audit.captureScreenshots = false;
  config.challenge.ocrPrewarm = 'off';
  config.downloads = { directory: join(dir, 'downloads') };
  config.network = { ...config.network, checkEgress: false } as typeof config.network;
  config.profiles = { work: {} };
  config.engine = { ...config.engine, ...engine } as typeof config.engine;
  const capabilities = await createCapabilities(config);
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities);
  const tasks = new TaskStore(join(dir, 'tasks'));
  runtime.tasks = tasks;
  const agent = (name: string): Actor => ({ agent: name, source: 'declared', transport: 'mcp', session: name, taskId: tasks.connect(name, { kind: 'codex', label: name }).id } as Actor);
  try { await work({ runtime, tasks, site, config, capabilities, agent }); }
  finally {
    await runtime.close();
    server.closeAllConnections();
    server.close();
    try { removeDir(dir); } catch { /* files may still be held */ }
  }
}

const ids = async (runtime: BrowserRuntime) => (await runtime.tabs('list') as Array<{ id: number }>).map(tab => tab.id).sort((a, b) => a - b);
const failed = async (work: Promise<unknown>): Promise<WaymarkError> => await work.then(value => { throw new Error(`did not fail: ${JSON.stringify(value)}`); }, error => error as WaymarkError);

test('#160: tabs new, navigate and read leave no error tab in a task, and the working tab stays current', async () => {
  await withRuntime(async ({ runtime, site, agent }) => {
    const me = agent('one'), other = agent('two'), as = <T>(work: () => Promise<T>) => runAs(me, work);
    const theirs = (await runAs(other, () => runtime.tabs('new', undefined, `${site}/theirs`)) as { id: number }).id;
    const work = (await as(() => runtime.tabs('new', undefined, `${site}/work`)) as { id: number }).id;
    const steady = [theirs, work];

    const opened = await as(() => runtime.tabs('new', undefined, `${site}/broken`)) as Record<string, unknown>;
    assert.deepEqual([opened.ok, opened.closed, opened.code], [false, true, 'NAVIGATION_FAILED']);
    assert.deepEqual(await ids(runtime), steady);
    for (let i = 0; i < 3; i++) {
      const error = await failed(as(() => runtime.navigateAction(undefined, 'url', `${site}/broken`, { newTab: true })));
      assert.deepEqual([error.code, error.data.closed, typeof error.data.page], ['NAVIGATION_FAILED', true, 'number']);
      assert.match(error.message, /ERR_EMPTY_RESPONSE/);
      assert.doesNotMatch(error.message, /stays open/);
      assert.match(String(error.data.hint), /keepOnError/);
      assert.deepEqual(await ids(runtime), steady);
    }
    const read = await as(() => runtime.read(undefined, 1000, 'text', { url: `${site}/broken`, newTab: true })) as Record<string, any>;
    assert.deepEqual([read.outcome, read.closed, typeof read.page, read.requested], ['network', true, 'number', `${site}/broken`]);
    assert.equal(read.evidence.navFailure.code, 'NAVIGATION_FAILED');
    assert.deepEqual(await ids(runtime), steady);

    // "current", "opened" and the shown tab are what they were before the failures.
    const now = await as(() => runtime.read(undefined, 1000)) as Record<string, any>;
    assert.deepEqual([now.page, now.title], [work, '/work']);
    assert.equal((await as(() => runtime.resolvePage('opened', 'write'))).id, work);
    assert.equal((await as(() => runtime.resolvePage('active', 'read'))).id, work);
    assert.equal((await runAs(other, () => runtime.read(undefined, 1000)) as Record<string, any>).page, theirs);
  });
});

test('#160: a tab opened implicitly, for a profile or for reuse closes as well; a tab that was there never does', async () => {
  await withRuntime(async ({ runtime, site, agent }) => {
    const me = agent('one'), as = <T>(work: () => Promise<T>) => runAs(me, work);
    const broken = `${site}/broken`;
    const implicit = await failed(as(() => runtime.navigateAction(undefined, 'url', broken)));
    assert.deepEqual([implicit.data.closed, await ids(runtime)], [true, []]);
    // Nothing is left to be "current": the next address opens a tab instead of being told about a closed one.
    const work = (await as(() => runtime.navigateAction(undefined, 'url', `${site}/work`)) as { page: number }).page;

    const profiled = await failed(as(() => runtime.navigateAction(undefined, 'url', broken, { profile: 'work' })));
    assert.deepEqual([profiled.data.closed, profiled.data.profile, await ids(runtime)], [true, 'work', [work]]);
    const reuse = await as(() => runtime.read(undefined, 1000, 'text', { url: broken, profile: 'work', reuseTab: true })) as Record<string, any>;
    assert.deepEqual([reuse.outcome, reuse.closed, await ids(runtime)], ['network', true, [work]]);

    // The caller's own tab, named or current, is not this call's to close.
    for (const page of [work, undefined]) {
      const error = await failed(as(() => runtime.navigateAction(page, 'url', broken)));
      assert.deepEqual([error.code, error.data.closed, await ids(runtime)], ['NAVIGATION_FAILED', undefined, [work]]);
    }
    assert.equal((await as(() => runtime.navigateAction(work, 'url', `${site}/again`)) as { title: string }).title, '/again');
  });
});

test('#160: keepOnError keeps one marked tab for each request; a caller without a task keeps its tab as before', async () => {
  await withRuntime(async ({ runtime, site, agent }) => {
    const me = agent('one'), as = <T>(work: () => Promise<T>) => runAs(me, work), broken = `${site}/broken`;
    const first = await failed(as(() => runtime.navigateAction(undefined, 'url', broken, { newTab: true, keepOnError: true })));
    assert.match(first.message, /stays open/);
    const second = await as(() => runtime.read(undefined, 1000, 'text', { url: broken, newTab: true, keepOnError: true })) as Record<string, any>;
    const third = await failed(as(() => runtime.tabs('new', undefined, broken, { keepOnError: true })));
    const kept = [first.data.page, second.page, third.data.page] as number[];
    assert.deepEqual([second.closed, await ids(runtime)], [undefined, kept]);
    const { mine } = await runtime.taskTabs(me.taskId) as { mine: Array<{ id: number; error: string | null }> };
    assert.deepEqual(mine.map(tab => tab.error), ['NAVIGATION_FAILED', 'NAVIGATION_FAILED', 'NAVIGATION_FAILED']);
    await as(() => runtime.tabs('close', undefined, undefined, { filter: { task: 'mine', error: true } }));
    assert.deepEqual(await ids(runtime), []);

    const free: Actor = { agent: 'script', source: 'declared', transport: 'mcp', session: 's' } as Actor;
    const loose = await failed(runAs(free, () => runtime.navigateAction(undefined, 'url', broken, { newTab: true })));
    assert.deepEqual([loose.data.closed, await ids(runtime)], [undefined, [loose.data.page]]);
  });
});

test('#160: a page that committed, a download and a tab a person took over are not failed opens to clean up', async () => {
  await withRuntime(async ({ runtime, site, agent }) => {
    const me = agent('one'), as = <T>(work: () => Promise<T>) => runAs(me, work);
    const partial = await as(() => runtime.navigateAction(undefined, 'url', `${site}/partial`, { newTab: true, readinessMs: 300 })) as Record<string, any>;
    const file = await as(() => runtime.navigateAction(undefined, 'url', `${site}/file`, { newTab: true })) as Record<string, any>;
    assert.deepEqual([partial.outcome, file.outcome], ['partial', 'download']);
    assert.deepEqual(await ids(runtime), [partial.page, file.page]);
    // A person clicks into the tab before its address has answered.
    runtime.setTabOpenedHook(id => { runtime.tabOwnership.get(id)!.touched = true; });
    const taken = await failed(as(() => runtime.navigateAction(undefined, 'url', `${site}/broken`, { newTab: true })));
    assert.deepEqual([taken.data.closed, (await ids(runtime)).includes(taken.data.page as number)], [undefined, true]);
  });
});

test('#160: MCP navigate and read pass keepOnError on, and say when the tab closed', async () => {
  await withRuntime(async ({ runtime, site, config, capabilities, tasks, agent }) => {
    const me = agent('codex');
    const server = createMcpServer(runtime, new ChallengeBroker(runtime, config, capabilities), { tasks, actor: () => ({ ...me }) });
    const client = new Client({ name: 'codex', version: '1' });
    const [near, far] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(far), client.connect(near)]);
    const call = async (name: string, args: Record<string, unknown>) => JSON.parse(((await client.callTool({ name, arguments: args })).content as Array<{ text: string }>).map(part => part.text).join('').match(/\{[\s\S]*\}/)![0]);
    try {
      for (const name of ['navigate', 'read']) {
        const kept = await call(name, { url: `${site}/broken`, newTab: true, keepOnError: true });
        assert.deepEqual([kept.closed, (await ids(runtime)).includes(kept.page)], [undefined, true], name);
        const count = (await ids(runtime)).length;
        const again = await call(name, { url: `${site}/broken`, newTab: true });
        assert.deepEqual([again.closed, (await ids(runtime)).length], [true, count], name);
      }
    } finally { await client.close(); await server.close(); }
  });
});

test('#160: tabs on an engine shard close the same way', { timeout: 120_000 }, async () => {
  await withRuntime(async ({ runtime, site, agent }) => {
    const me = agent('one'), as = <T>(work: () => Promise<T>) => runAs(me, work);
    const work = (await as(() => runtime.tabs('new', undefined, `${site}/work`)) as { id: number }).id;
    const error = await failed(as(() => runtime.navigateAction(undefined, 'url', `${site}/broken`, { newTab: true })));
    const read = await as(() => runtime.read(undefined, 1000, 'text', { url: `${site}/broken`, newTab: true })) as Record<string, any>;
    assert.deepEqual([error.data.closed, read.outcome, read.closed], [true, 'network', true]);
    assert.deepEqual(await ids(runtime), [work]);
    assert.equal((await as(() => runtime.read(undefined, 1000)) as Record<string, any>).page, work);
  }, { shards: 2, maxPagesPerShard: 4, workerTimeoutMs: 60_000 });
});
