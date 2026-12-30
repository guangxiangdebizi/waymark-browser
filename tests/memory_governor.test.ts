import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { BrowserContext, Page } from 'playwright-core';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { noteBrowserPid } from '../src/browser/engine/ownedProcess.js';
import { ActivityClock } from '../src/browser/hygiene/ActivityClock.js';
import { MemoryGovernor, memoryRatio, nextLevel, type MemoryShardPort } from '../src/browser/hygiene/MemoryGovernor.js';
import { assignTrees, parsePs, parseVmStat, parseWindowsProcesses, systemMemoryReader, type HostMemory } from '../src/browser/hygiene/processMemory.js';
import { RuntimeState } from '../src/browser/session/RuntimeState.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';
import { HYGIENE_DEFAULTS, type HygieneOptions } from '../src/core/options.js';
import type { AppConfig, PageSummary } from '../src/types.js';
import { removeDir } from './fixtures/removeDir.js';

// Issue #100: parking follows measured memory, longest unused first, and never takes what someone still needs.
const agent: Actor = { agent: 'codex', source: 'declared', session: 'mem', transport: 'mcp-http' };
const IDLE = HYGIENE_DEFAULTS.idleProfileParkMs;

interface FakePage { url: string; dirty?: boolean | 'hangs' }
/** Desktop with one external browser per profile; `memory` is the injected process table (MB by profile). */
function desktop(profiles: Record<string, FakePage[]>, memory: Record<string, number>, host: HostMemory, hygiene: HygieneOptions = {}) {
  const clock = { ms: 1_000_000 };
  const closed: string[] = [];
  const failing = new Set<string>();
  const cookies = [{ name: 'sid', value: 'v', domain: 'a.test', path: '/', expires: -1 }];
  const pages = new Map<number, Page>(), profileOf = new Map<number, string>(), openers = new Map<number, Actor>(), ownership = new Map();
  const contexts = new Map<string, BrowserContext>();
  let id = 0, pid = 5000;
  const pidProfile = new Map<number, string>();
  for (const [profile, list] of Object.entries(profiles)) {
    const context = { cookies: async () => cookies, pages: () => [] } as unknown as BrowserContext;
    noteBrowserPid(context, ++pid);
    pidProfile.set(pid, profile);
    contexts.set(profile, context);
    for (const item of list) {
      let open = true;
      const page = { url: () => item.url, isClosed: () => !open, title: async () => 't', context: () => context, close: async () => { open = false; }, evaluate: () => item.dirty === 'hangs' ? new Promise(() => undefined) : Promise.resolve(Boolean(item.dirty)) };
      pages.set(++id, page as unknown as Page);
      profileOf.set(id, profile);
      openers.set(id, agent);
      ownership.set(id, { lastUsed: 0 });
    }
  }
  const ledger: Array<Record<string, any>> = [];
  const observedAt = new ActivityClock(() => clock.ms);
  const s = Object.assign(Object.create(RuntimeState.prototype), {
    config: { server: { host: '127.0.0.1', port: 9999 }, browser: { hygiene } }, audit: { record: (event: Record<string, unknown>) => ledger.push(event) },
    pages, pageProfiles: profileOf, openers, tabOwnership: ownership, observedAt, contextProfiles: new WeakMap(), profileContexts: new Map(), profileLocks: new Map(),
    claims: new Map(), busyPages: new Set(), waiting: new Set(), reusing: new Set(), pendingClose: new Map(), capturing: new Map(), asking: new Map(), uploads: { waiting: () => false }, pinnedPages: new Map(), lazyTabs: new Map(),
    tabTakeovers: new Set(), takeover: new Set(), shellIds: new Map(), titles: new Map(), parked: new Map(), updatingProfiles: new Set(), openingProfiles: new Map(),
    challengeOpen: () => false, driver: {},
    ops: { unregister: (gone: number) => { pages.delete(gone); }, persistWorkspace: () => undefined },
    externalEngines: {
      has: () => true, contextIfOpen: (profile: string) => contexts.get(profile),
      activeProfiles: () => [...contexts].map(([profile, context]) => ({ profile, context, engine: 'chrome', openTabs: 1 })),
      closeProfile: async (profile: string) => { if (failing.has(profile)) throw new Error('still shutting down'); contexts.delete(profile); closed.push(profile); }
    }
  }) as RuntimeState;
  const reader = {
    host: async () => host,
    trees: async (roots: Array<{ key: string; pid: number }>) => new Map(roots.map(root => [root.key, { memoryMb: root.key === 'app' ? 100 : memory[pidProfile.get(root.pid)!] ?? 0, processes: 3 }]))
  };
  const governor = new MemoryGovernor(s, { ...HYGIENE_DEFAULTS, ...hygiene }, async () => [], reader, () => clock.ms, false);
  /** Everything was used once, in this order, and then left alone. */
  const settle = async () => {
    await governor.sample();
    for (const tab of pages.keys()) { observedAt.set(tab, Date.now()); clock.ms += 1000; }
    clock.ms += IDLE;
  };
  return { s, governor, clock, closed, failing, ledger, host, settle, contexts };
}
const roomy = (): HostMemory => ({ totalMb: 4000, availableMb: 3000 });
const tab = (name: string, dirty?: FakePage['dirty']): FakePage => ({ url: `https://${name}.test/`, dirty });

test('the soft limit parks idle agent tabs, longest unused first; the last tab of a browser takes the browser along, cookies kept', async () => {
  const f = desktop({ a: [tab('a1'), tab('a2')], b: [tab('b1'), tab('b2'), tab('b3')] }, { a: 500, b: 500 }, roomy());
  await f.settle();
  assert.equal(await f.governor.tick('t'), undefined, 'with room nothing is even measured');
  f.host.availableMb = 500; // 87.5 % in use
  const done = await f.governor.tick('t');
  assert.deepEqual(done, { level: 'soft', parkedTabs: [1, 2, 3], parkedProfiles: [] });
  assert.deepEqual(f.closed, ['a']);
  assert.deepEqual([...f.s.pages.keys()], [4, 5], 'three a run: the next measurement decides about more');
  assert.equal(f.s.parked.get(1)?.url, 'https://a1.test/');
});

test('the hard limit closes the least recently used external browsers until enough is freed; one that fails is skipped', async () => {
  const f = desktop({ old: [tab('old')], stuck: [tab('stuck')], mid: [tab('mid')], recent: [tab('recent')] }, { old: 300, stuck: 300, mid: 300, recent: 300 }, roomy());
  await f.settle();
  f.failing.add('old');
  f.host.availableMb = 100; // 500 MB short of the soft limit
  const done = await f.governor.tick('t');
  assert.equal(done?.level, 'hard');
  assert.deepEqual(done?.parkedProfiles, ['stuck', 'mid'], 'the failure moves on to the next candidate, and it stops once 600 MB are freed');
  assert.ok(f.contexts.has('recent'));
  assert.match(String(f.ledger.find(event => event.detail.profile === 'old')?.detail.skipped), /still shutting down/);
  assert.equal(f.ledger.filter(event => event.status === 'info' && event.detail.stage === 'memory_park_profile').length, 2);
});

test('a budget for the browsers alone works like the computer\'s memory', async () => {
  const f = desktop({ a: [tab('a')], b: [tab('b')] }, { a: 700, b: 700 }, roomy(), { maxBrowserMemoryMb: 1500 });
  await f.settle();
  assert.deepEqual((await f.governor.tick('t'))?.parkedProfiles, ['a'], '1500 of 1500 MB, the shell\'s 100 included');
});

test('the window used last stays, however short the computer is of memory: a person may be looking at it', async () => {
  for (const availableMb of [500, 40]) {
    const host = { totalMb: 4000, availableMb }, alone = desktop({ a: [tab('a')] }, { a: 900 }, host);
    await alone.settle();
    for (let run = 0; run < 3; run++) assert.deepEqual([(await alone.governor.tick('t'))?.parkedTabs, alone.closed], [[], []], `${availableMb} MB left, one window`);
    const two = desktop({ first: [tab('1')], last: [tab('2'), tab('3')] }, { first: 300, last: 300 }, host);
    await two.settle();
    for (let run = 0; run < 3; run++) await two.governor.tick('t');
    assert.deepEqual(two.closed, ['first'], `${availableMb} MB left, two windows`);
    assert.ok(two.s.pages.has(3), 'and in it the tab used last');
  }
  // Without a window nobody looks at it, and a budget for the browsers was set to be kept.
  const hidden = desktop({ a: [tab('a')] }, { a: 900 }, { totalMb: 4000, availableMb: 40 });
  Object.assign(hidden.s.config.browser, { headless: true });
  const budget = desktop({ a: [tab('a')] }, { a: 900 }, roomy(), { maxBrowserMemoryMb: 800 });
  for (const f of [hidden, budget]) { await f.settle(); assert.deepEqual((await f.governor.tick('t'))?.parkedProfiles, ['a']); }
});

test('whatever someone still needs is never touched, at any pressure', async t => {
  const alive = setInterval(() => undefined, 1000); // the probe's own timer does not keep a process running
  t.after(() => clearInterval(alive));
  const holds: Record<string, (f: ReturnType<typeof desktop>) => void> = {
    'agent call': f => { (f.s as any).claims.set(1, 1); },
    'active task': f => { f.s.tabOwnership.set(1, { taskId: 'T', lastUsed: 0 }); f.s.tasks = { get: () => ({ id: 'T', status: 'working' }) } as never; },
    'task waiting for a person': f => { f.s.tabOwnership.set(1, { taskId: 'T', lastUsed: 0 }); f.s.tasks = { get: () => ({ id: 'T', status: 'waiting_human' }) } as never; },
    HumanHelp: f => { f.s.humanHelp = { pending: () => ({ id: 'H' }) } as never; },
    challenge: f => { f.s.challengeOpen = () => true; },
    'human takeover': f => { f.s.tabTakeovers.add(1); },
    'a person\'s tab': f => { f.s.tabOwnership.set(1, { touched: true, lastUsed: 0 }); },
    'on screen': f => { f.s.shellIds.set(1, 77); Object.assign(f.s.driver!, { activeShellTab: () => 77 }); },
    'POST result': f => { f.s.pinnedPages.set(1, 'POST'); },
    'opening a tab': f => { f.s.openingProfiles.set('a', 1); },
    'used just now': f => { f.s.observedAt.set(1, Date.now()); }
  };
  for (const [name, hold] of Object.entries(holds)) {
    const f = desktop({ a: [tab('a')], last: [tab('last')] }, { a: 900, last: 100 }, { totalMb: 4000, availableMb: 40 });
    await f.settle();
    hold(f);
    const done = await f.governor.tick('t');
    const tabs = name === 'opening a tab' ? done?.parkedTabs : [];
    // Used just now, it is the window used last itself, and the other one goes.
    const others = name === 'used just now' ? ['last'] : [];
    assert.deepEqual(done, { level: 'hard', parkedTabs: tabs, parkedProfiles: others }, name);
    assert.deepEqual(f.closed, others, name);
  }
  for (const [name, page, hygiene] of [['dirty form', tab('a', true), {}], ['a page that does not answer', tab('a', 'hangs'), {}], ['pinned profile', tab('a'), { pinnedProfiles: ['a'] }]] as const) {
    const f = desktop({ a: [page], b: [tab('b')], last: [tab('last')] }, { a: 900, b: 100, last: 100 }, { totalMb: 4000, availableMb: 40 }, hygiene);
    await f.settle();
    assert.deepEqual((await f.governor.tick('t'))?.parkedProfiles, ['b'], `${name}: the next candidate goes instead`);
    assert.deepEqual([...f.s.pages.keys()], [1, 3], name);
  }
});

test('a call that starts while a profile is being parked wins', async () => {
  const f = desktop({ a: [tab('a')], last: [tab('last')] }, { a: 900, last: 100 }, { totalMb: 4000, availableMb: 40 });
  await f.settle();
  f.contexts.get('a')!.cookies = (async () => { (f.s as any).claims.set(1, 1); return []; }) as never;
  assert.deepEqual((await f.governor.tick('t'))?.parkedProfiles, []);
  assert.deepEqual(f.closed, []);
  assert.equal(f.s.updatingProfiles.size, 0);
});

test('setting the computer\'s clock does not change who is idle', async t => {
  for (const shift of [-10 * 3600_000, 10 * 3600_000]) {
    const f = desktop({ used: [tab('used')], idle: [tab('idle')] }, { used: 500, idle: 500 }, { totalMb: 4000, availableMb: 40 });
    await f.settle();
    f.s.observedAt.set(1, Date.now());
    const real = Date.now;
    t.after(() => { Date.now = real; });
    Date.now = () => real() + shift;
    try { assert.deepEqual((await f.governor.tick('t'))?.parkedProfiles, ['idle'], `clock moved by ${shift / 3600_000} h`); }
    finally { Date.now = real; }
  }
});

test('levels have hysteresis, and a budget counts beside the computer\'s memory', () => {
  assert.equal(nextLevel('ok', 0.84, 0.85, 0.93), 'ok');
  assert.equal(nextLevel('soft', 0.81, 0.85, 0.93), 'soft');
  assert.equal(nextLevel('soft', 0.79, 0.85, 0.93), 'ok');
  assert.equal(nextLevel('hard', 0.89, 0.85, 0.93), 'hard');
  assert.equal(nextLevel('hard', 0.87, 0.85, 0.93), 'soft');
  assert.equal(memoryRatio({ totalMb: 1000, availableMb: 750 }, 90, 100), 0.9);
  assert.equal(memoryRatio({ totalMb: 1000, availableMb: 750 }, 90, 0), 0.25);
});

test('shard profiles: the control plane checks tasks and help, sends the longest idle one, and does not ask about the default', async () => {
  const f = desktop({}, {}, { totalMb: 4000, availableMb: 40 });
  const asked: unknown[] = [];
  const tabs: Record<string, Array<{ id: number; idleMs: number }>> = { default: [], s1: [{ id: 11, idleMs: IDLE + 5 }], s2: [{ id: 12, idleMs: IDLE + 9 }], busy: [{ id: 13, idleMs: IDLE + 99 }], fresh: [{ id: 14, idleMs: 10 }] };
  for (const id of [11, 12, 13, 14]) f.s.openers.set(id, agent);
  f.s.tabOwnership.set(13, { taskId: 'T', lastUsed: 0 });
  f.s.tasks = { get: () => ({ id: 'T', status: 'working' }) } as never;
  f.governor.shards = {
    workers: () => [{ shardId: 1, pid: 70 }], engines: () => Object.keys(tabs).map((profile, i) => ({ shardId: 1, profile, pid: 80 + i })), liveTabs: profile => tabs[profile],
    parkProfile: async (shardId, profile, minIdleMs) => { asked.push([shardId, profile, minIdleMs]); }, parkTab: async () => assert.fail('whole profiles are enough')
  } satisfies MemoryShardPort;
  (f.governor as any).reader.trees = async (roots: Array<{ key: string }>) => new Map(roots.map(root => [root.key, { memoryMb: 200, processes: 2 }]));
  await f.governor.sample();
  f.clock.ms += IDLE * 2;
  assert.deepEqual((await f.governor.tick('t'))?.parkedProfiles, ['s2', 's1']);
  assert.deepEqual(asked, [[1, 's2', IDLE], [1, 's1', IDLE]]);
  assert.deepEqual((await f.governor.report())?.shards, [{ id: 1, memoryMb: 1200 }]);
});

test('process tables: nearest root, reused process numbers, and each system\'s format', async () => {
  const rows = [[1, 0], [10, 1], [11, 10], [20, 10], [21, 20], [99, 1]].map(([pid, ppid]) => ({ pid, ppid, bytes: 1 }));
  const trees = assignTrees(rows, [{ key: 'worker', pid: 10 }, { key: 'browser', pid: 20 }, { key: 'gone', pid: 500 }]);
  assert.deepEqual([...trees].map(([key, list]) => [key, list.map(row => row.pid)]), [['worker', [10, 11]], ['browser', [20, 21]]]);
  const reused = parseWindowsProcesses('20,1,500,400,1000\r\n21,20,300,350,2000\r\n22,20,300,350,900\r\nnoise\r\n');
  assert.deepEqual(assignTrees(reused, [{ key: 'b', pid: 20 }]).get('b')?.map(row => [row.pid, row.bytes]), [[20, 400], [21, 300]], '22 started before 20 did');
  assert.deepEqual(parsePs('  501   1  2048\n 502 501 1024\n'), [{ pid: 501, ppid: 1, bytes: 2097152 }, { pid: 502, ppid: 501, bytes: 1048576 }]);
  assert.equal(parseVmStat('Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:      10.\nPages active:   500.\nPages inactive:  20.\nPages speculative: 3.\nPages purgeable: 2.\n'), 35 * 16384);
  const own = await systemMemoryReader().trees([{ key: 'me', pid: process.pid }]);
  assert.ok(own.get('me')!.memoryMb > 0);
});

async function site(): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    if (req.url === '/login') res.setHeader('set-cookie', 'sid=secret; Path=/; HttpOnly');
    res.end(req.url === '/form' ? '<title>form</title><textarea id="t"></textarea>' : `<title>${req.url}</title><p>signed in: ${/sid=secret/.test(req.headers.cookie ?? '')}</p>`);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', () => done()));
  return { server, url: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
}

function configFor(root: string, extra: Partial<AppConfig>, hygiene: HygieneOptions = {}): AppConfig {
  const config = { ...loadConfig('server', { quiet: true }), ...extra };
  config.browser = { ...config.browser, headless: true, userDataDir: join(root, 'profile'), settleMs: 0, restoreWorkspace: false, openHomeOnStartup: false, ambientMouse: { ...config.browser.ambientMouse, enabled: false }, hygiene: { reconcileIntervalMs: 0, createGraceMs: 0, ...hygiene } };
  config.network = { ...config.network, checkEgress: false };
  config.audit = { ...config.audit, directory: join(root, 'audit'), captureScreenshots: false };
  config.taskDirectory = join(root, 'tasks');
  return config;
}

const pause = (ms: number) => new Promise(done => setTimeout(done, ms));
const shell = () => Object.assign(new EventEmitter(), { pages: () => [], newPage: async () => ({}) }) as unknown as BrowserContext;

for (const mode of ['desktop with external browsers', 'server'] as const) {
  test(`${mode}: /api/health reports each profile's memory, pressure parks the idle one, and its sign-in survives`, { timeout: 120000, skip: mode === 'server' || findEngineExecutable('chromium') ? false : 'No Chromium on this machine' }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'wm-memory-'));
    const { server, url } = await site();
    const external = mode !== 'server';
    const config = configFor(root, { ...(external ? { mode: 'desktop' as const } : {}), profiles: { signed: external ? { engine: 'chromium' } : {}, typing: external ? { engine: 'chromium' } : {} } }, { maxBrowserMemoryMb: 1, idleProfileParkMs: 300 });
    const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), createLocalCapabilities(config), external ? { context: shell(), close: async () => undefined } : undefined);
    try {
      const open = (path: string, profile: string) => runAs(agent, () => runtime.tabs('new', undefined, url + path, { profile })) as Promise<PageSummary>;
      const signed = await open('/login', 'signed');
      const typing = await open('/form', 'typing');
      await (await runtime.getPage(typing.id)).locator('#t').fill('half a sentence');
      // Health does not wait for a slow reading: ask until both browsers have been measured.
      let memory = (await runtime.health()).memory;
      for (let i = 0; i < 80 && (memory?.profiles.filter(row => row.memoryMb > 0).length ?? 0) < 2; i++) { await pause(100); memory = (await runtime.health()).memory; }
      assert.deepEqual(memory?.profiles.map(row => row.profile).sort(), ['signed', 'typing']);
      for (const row of memory!.profiles) assert.ok(row.memoryMb > 20 && row.processes > 1, JSON.stringify(row));

      await pause(400);
      const report = await runtime.reconcile('on-demand');
      assert.deepEqual(report.memory?.parkedProfiles, ['signed'], JSON.stringify(report.memory));
      assert.deepEqual((await runtime.health()).memory?.profiles.map(row => row.profile), ['typing'], 'its browser is gone, the half-written form is not');
      assert.equal(await (await runtime.getPage(typing.id)).locator('#t').inputValue(), 'half a sentence');

      const back = await runAs(agent, () => runtime.navigateAction(signed.id, 'url', `${url}/me`)) as { pageId: number };
      assert.equal(back.pageId, signed.id);
      assert.match(JSON.stringify(await runAs(agent, () => runtime.read(signed.id))), /signed in: true/, 'the session cookie came back with the browser');
      await assert.rejects(runAs(agent, () => runtime.parkProfile('typing')), /unsaved input/, 'parking on request asks the same questions');
      assert.deepEqual((await runAs(agent, () => runtime.parkProfile('typing', { force: true }))).parked, [typing.id]);
    } finally { await runtime.close(); server.closeAllConnections(); server.close(); removeDir(root); }
  });
}

test('engine shards: per-profile memory is measured here, and an idle shard profile is parked under pressure', { timeout: 120000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'wm-memory-shards-'));
  const { server, url } = await site();
  const config = configFor(root, { engine: { shards: 2, maxPagesPerShard: 4, workerTimeoutMs: 60_000 }, profiles: { p1: {}, p2: {} } }, { maxBrowserMemoryMb: 1, idleProfileParkMs: 300 });
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), createLocalCapabilities(config));
  try {
    await runtime.launch();
    const open = (path: string, profile: string) => runAs(agent, () => runtime.tabs('new', undefined, url + path, { profile })) as Promise<PageSummary>;
    const p1 = await open('/login', 'p1');
    const p2 = await open('/form', 'p2');
    await runAs(agent, () => runtime.evaluate(p2.id, "document.querySelector('#t').value = 'draft'"));
    const measured = async () => (await runtime.health()).memory?.profiles ?? [];
    for (let i = 0; i < 80 && (await measured()).filter(row => row.memoryMb > 0).length < 2; i++) await pause(100);
    const rows = await measured();
    assert.deepEqual(rows.map(row => row.profile).sort(), ['p1', 'p2']);
    for (const row of rows) assert.ok(row.memoryMb > 20 && row.shard! > 0, JSON.stringify(rows));
    for (const shard of (await runtime.health()).shards) assert.ok(shard.memoryMb! > 20);

    await pause(3000); // a heartbeat after the idle time
    const report = await runtime.reconcile('on-demand');
    assert.deepEqual(report.memory?.parkedProfiles, ['p1'], JSON.stringify(report.memory));
    await runAs(agent, () => runtime.navigateAction(p1.id, 'url', `${url}/me`));
    assert.match(JSON.stringify(await runAs(agent, () => runtime.read(p1.id))), /signed in: true/);
  } finally { await runtime.close(); server.closeAllConnections(); server.close(); removeDir(root); }
});
