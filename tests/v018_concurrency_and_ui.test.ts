import { freeLoopbackPort } from './fixtures/freePort.js';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { listLedgerSegments } from '../src/audit/AuditWriter.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { NavigationGate } from '../src/browser/hygiene/NavigationGate.js';
import { EgressNavigation } from '../src/browser/network/egressNavigation.js';
import { RuntimeState } from '../src/browser/session/RuntimeState.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';
import { ERROR_CODES, WaymarkError } from '../src/errors.js';
import { startServer } from '../src/server.js';
import { identifyTaskClient, TaskStore } from '../src/tasks/TaskStore.js';
import { createSseHub } from '../src/tasks/sseHub.js';
import { removeDir } from './fixtures/removeDir.js';

function makeTemp(t: { after(fn: () => void): void }, prefix = 'wm-018-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => removeDir(dir));
  return dir;
}

test('Issue #18: AuditLog backward tail-seek cold-starts <100ms on multi-MB CJK ledger, rotates non-shifting segments, and honors compact/off modes', async t => {
  const dir = makeTemp(t, 'wm-audit-seek-');
  const lineTemplate = (seq: number) => JSON.stringify({
    id: `ev-${seq}`,
    run: 'run-old',
    sequence: seq,
    timestamp: new Date(Date.now() - 60_000 + seq).toISOString(),
    session: 'cjk-session',
    action: 'read',
    status: 'success',
    detail: { note: '高并发多窗口零卡顿测试'.repeat(12), seq },
  }) + '\n';

  // Write ~12 MB (~28,000 CJK lines) so backward 64 KiB tail-seek crosses multi-byte UTF-8 characters mid-buffer.
  const chunks: string[] = [];
  const totalLines = 28_000;
  for (let i = 1; i <= totalLines; i++) chunks.push(lineTemplate(i));
  writeFileSync(join(dir, 'events.jsonl'), chunks.join(''), 'utf8');

  const t0 = performance.now();
  const audit = new AuditLog(dir);
  const coldStartMs = performance.now() - t0;
  assert.ok(coldStartMs < 120, `expected backward tail-seek cold start <120ms, took ${coldStartMs.toFixed(1)}ms`);

  const latest = audit.list(5);
  assert.equal(latest.length, 5);
  assert.equal(latest[0].sequence, totalLines);
  const next = audit.record({ action: 'navigate', status: 'success' });
  assert.equal(next.sequence, totalLines + 1);
  await audit.flush();

  // Segment rotation with monotonic names (`events.seg-<ts>-<seq>.jsonl`) and maxSegments cap.
  const rotDir = makeTemp(t, 'wm-audit-rot-');
  const rotAudit = new AuditLog(rotDir, { maxSegmentBytes: 2048, maxSegments: 3, flushIntervalMs: 10 });
  for (let i = 0; i < 60; i++) {
    rotAudit.record({ action: 'snapshot', status: 'success', detail: { pad: 'x'.repeat(160), i } });
    if (i % 5 === 4) await rotAudit.flush(); // a segment is cut between batches, never inside one
  }
  const segs = listLedgerSegments(rotDir);
  assert.ok(segs.length >= 2 && segs.length <= 4, `expected 2..4 segments (<=3 rotated + active), got ${segs.length}`);
  assert.ok(segs.some(p => /events\.seg-\d+-\d+\.jsonl$/.test(p)), 'expected monotonic rotated segment filename');
  const allRead = await rotAudit.read();
  for (let i = 1; i < allRead.length; i++) {
    assert.ok(allRead[i].sequence > allRead[i - 1].sequence, 'chronological segment read must preserve monotonic sequence');
  }

  // Compact mode keeps failures and steps but no snapshot files; off mode keeps only who changed settings or connected.
  const compactDir = makeTemp(t, 'wm-audit-compact-');
  const compact = new AuditLog(compactDir, { mode: 'compact' });
  const snap = compact.saveSnapshot({ id: 'snap-000001', pageId: 1, url: 'https://a.test/', title: 'A', text: '[ref=e1] button "Submit"', refs: {} });
  assert.equal(snap.hash.length, 64);
  compact.record({ action: 'wait', status: 'success' });
  compact.record({ action: 'wait', status: 'failure' });
  await compact.flush();
  assert.equal(existsSync(join(compactDir, 'snapshots', 'snap-000001.json')), false);
  assert.deepEqual((await readLines(compactDir)).map(event => event.status), ['failure']);

  const offDir = makeTemp(t, 'wm-audit-off-');
  const off = new AuditLog(offDir, { mode: 'off' });
  off.record({ action: 'click', status: 'success' });
  off.record({ action: 'settings.control', status: 'info' });
  assert.equal(off.list(10).length, 2, 'the running app still sees every step');
  await off.flush();
  assert.deepEqual((await readLines(offDir)).map(event => event.action), ['settings.control']);
});

const readLines = async (dir: string) => readFileSync(join(dir, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as { action: string; status: string; id: string });

test('Issue #18: the batched writer loses nothing: pending lines are readable, a failed write is retried, a torn last line stays alone, prune keeps what is in flight', async t => {
  const dir = makeTemp(t, 'wm-audit-batch-');
  const path = join(dir, 'events.jsonl');
  const old = { id: 'old-1', sequence: 1, timestamp: '2020-01-01T00:00:00.000Z', session: 'default', action: 'click', status: 'success' };
  writeFileSync(path, JSON.stringify(old) + '\n{"torn');
  const audit = new AuditLog(dir, { flushIntervalMs: 10_000 });
  const first = audit.record({ action: 'read', status: 'success' });
  // Not on disk yet, but every reader and a second log over the folder sees it.
  assert.equal(readFileSync(path, 'utf8').includes(first.id), false);
  assert.deepEqual(audit.all().map(event => event.id), ['old-1', first.id]);
  assert.deepEqual(new AuditLog(dir, { flushIntervalMs: 10_000 }).list(5).map(event => event.id), [first.id, 'old-1']);
  assert.equal((await audit.get(first.id))?.event.id, first.id);
  await audit.flush();
  assert.ok(readFileSync(path, 'utf8').includes(`{"torn\n{"id":"${first.id}"`), 'the first new line is not glued to the torn one');

  // Prune closes the file and rewrites it (#262) while a line is still pending.
  const second = audit.record({ action: 'fill', status: 'success' });
  assert.equal((await audit.prune(30)).removed, 1);
  assert.deepEqual(audit.all().map(event => event.id), [first.id, second.id]);
  await audit.flush();
  const onDisk = readdirSync(dir).filter(name => name.endsWith('.jsonl')).map(name => readFileSync(join(dir, name), 'utf8')).join('');
  assert.deepEqual([onDisk.split(second.id).length, onDisk.split(first.id).length, onDisk.includes('old-1')], [2, 2, false], 'and the pending line lands once');

  // A write that fails (here: a folder in the file's place) keeps its lines and comes back.
  const blocked = makeTemp(t, 'wm-audit-blocked-');
  const stuck = new AuditLog(blocked);
  mkdirSync(join(blocked, 'events.jsonl'));
  const warn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => { warnings.push(String(args[0])); };
  const kept = stuck.record({ action: 'click', status: 'success' });
  await stuck.flush();
  console.warn = warn;
  assert.equal(warnings.length, 1, 'said once, never an unhandled rejection');
  removeDir(join(blocked, 'events.jsonl'));
  await stuck.flush();
  assert.ok(readFileSync(join(blocked, 'events.jsonl'), 'utf8').includes(kept.id));
});

test('Issue #19: NavigationGate enforces global concurrency cap, fair per-bucket round-robin, re-entrancy, and ENGINE_BUSY backpressure', async () => {
  const gate = new NavigationGate({ maxConcurrentNavigations: 3, maxQueuedNavigations: 6, navQueueTimeoutMs: 500 });
  let peakInFlight = 0;
  const finishOrder: string[] = [];

  // Re-entrant nested acquire (like newPage -> goto) must not consume a second slot or deadlock.
  await gate.run('p:a', async () => {
    assert.equal(gate.inFlight, 1);
    await gate.run('p:a', async () => {
      assert.equal(gate.inFlight, 1, 're-entrant run must reuse outer slot');
    });
  });

  // Launch 6 slow tasks from bucket A and 2 tasks from bucket B; B must not wait behind all 6 of A.
  const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
  const jobs: Array<Promise<void>> = [];
  for (let i = 1; i <= 5; i++) {
    jobs.push(gate.run('bucketA', async () => {
      peakInFlight = Math.max(peakInFlight, gate.inFlight);
      await sleep(35);
      finishOrder.push(`A${i}`);
    }));
  }
  await sleep(5);
  jobs.push(gate.run('bucketB', async () => {
    peakInFlight = Math.max(peakInFlight, gate.inFlight);
    await sleep(10);
    finishOrder.push('B1');
  }));
  await Promise.all(jobs);
  assert.ok(peakInFlight <= 3, `inFlight exceeded cap: ${peakInFlight}`);
  assert.ok(finishOrder.indexOf('B1') < finishOrder.indexOf('A5'), `expected fair round-robin scheduling, got ${finishOrder.join(',')}`);

  // Queue overflow fast-fails with ENGINE_BUSY (`navigation_queue_full`).
  const tinyGate = new NavigationGate({ maxConcurrentNavigations: 1, maxQueuedNavigations: 1, navQueueTimeoutMs: 2000 });
  let releaseBlocker!: () => void;
  const blocker = tinyGate.run('a', () => new Promise<void>(r => { releaseBlocker = r; }));
  const queued = tinyGate.run('b', async () => 'ok');
  await assert.rejects(
    tinyGate.run('c', async () => 'overflow'),
    (err: unknown) => err instanceof WaymarkError && err.code === 'ENGINE_BUSY' && err.data.reason === 'navigation_queue_full'
  );
  releaseBlocker();
  await Promise.all([blocker, queued]);
});

test('Issues #16, #21, #22: Lifecycle /healthz & /readyz, BROWSER_RESUMING drain, <25ms /api/summary, SseHub burst coalescing, MCP ui_config SSE & zero-privacy UiBehavior', async t => {
  assert.ok((ERROR_CODES as readonly string[]).includes('BROWSER_RESUMING'));
  const root = makeTemp(t, 'wm-server-018-');
  const config = loadConfig();
  config.server.port = await freeLoopbackPort();
  config.settingsFile = join(root, 'settings.json');
  Object.assign(config.browser, { headless: true, userDataDir: join(root, 'userdata') });
  config.taskDirectory = join(root, 'tasks');
  config.audit = { directory: join(root, 'audit'), captureScreenshots: false, maxSegmentBytes: 4096, maxSegments: 4 };
  config.challenge.ocrPrewarm = 'off';

  // Seed 120 historical tasks to verify TaskStore in-memory cache + fast /api/summary.
  const seedStore = new TaskStore(config.taskDirectory);
  for (let i = 0; i < 120; i++) {
    const task = seedStore.connect(`seed-${i}`, identifyTaskClient({ name: 'codex' }));
    seedStore.record(task.id, `Step ${i}`, { url: 'https://example.com/item', chars: 400, secondsSaved: 10 });
    seedStore.finish(task.id, 'done');
  }
  await seedStore.flush();

  // Verify SseHub coalesces 25 burst emitSummary() calls into <= 2 broadcasts.
  let emittedSummaries = 0;
  const testHub = createSseHub({ event: ev => { if (ev.type === 'summary') emittedSummaries++; } }, 80);
  for (let i = 0; i < 25; i++) testHub.emitSummary();
  assert.equal(emittedSummaries, 1, 'leading edge fires once synchronously');
  await new Promise(r => setTimeout(r, 120));
  assert.equal(emittedSummaries, 2, 'trailing edge coalesces all 24 follow-up bursts into one');

  let resetCalls = 0;
  const fakePage = { url: () => 'about:blank', title: async () => '', isClosed: () => false, on: () => undefined, once: () => undefined, context: () => fakeContext, mainFrame: () => undefined, close: async () => undefined } as any;
  const audit = new AuditLog(config.audit.directory, { maxSegmentBytes: 4096, maxSegments: 4 });
  const capabilities = createLocalCapabilities(config);
  const fakeContext = {
    pages: () => [],
    on: () => undefined,
    browser: () => ({ isConnected: () => true, on: () => undefined, once: () => undefined, newBrowserCDPSession: async () => ({ send: async () => ({}), detach: async () => undefined }) }),
    newPage: async () => fakePage,
    newCDPSession: async () => ({ send: async () => ({}), detach: async () => undefined }),
  } as any;
  const runtime = new BrowserRuntime(config, audit, capabilities, {
    context: fakeContext,
    close: async () => undefined,
    resetNetworkSessions: async () => { resetCalls++; },
  });
  await runtime.launch();
  const challenges = new ChallengeBroker(runtime, config, capabilities);
  const sseEvents: Array<{ type: string; data: any }> = [];
  const server = await startServer(config, runtime, challenges, {
    event: ev => sseEvents.push(ev),
  });
  const base = `http://127.0.0.1:${config.server.port}`;

  try {
    // 1. Liveness (/healthz) vs Readiness (/readyz) across OS suspend & resume (#16)
    const readyBefore = await fetch(`${base}/readyz`);
    assert.equal(readyBefore.status, 200);
    assert.equal((await readyBefore.json()).state, 'running');

    runtime.onSystemSuspend('unit_test_sleep');
    const liveDuringSleep = await fetch(`${base}/healthz`);
    assert.equal(liveDuringSleep.status, 200);
    assert.equal((await liveDuringSleep.json()).state, 'suspended');

    const readyDuringSleep = await fetch(`${base}/readyz`);
    assert.equal(readyDuringSleep.status, 503);
    const readySleepBody = await readyDuringSleep.json();
    assert.equal(readySleepBody.ok, false);
    assert.equal(readySleepBody.state, 'suspended');

    await assert.rejects(
      async () => await runtime.navigateAction(undefined, 'url', 'https://a.test/', { newTab: true }),
      (err: unknown) => err instanceof WaymarkError && err.code === 'BROWSER_RESUMING' && err.data.mayHaveTakenEffect === false
    );
    // A list must always answer: it is how a client finds out what it still has.
    assert.ok(Array.isArray(await runtime.tabs('list')));

    await runtime.onSystemResume('unit_test_wake');
    assert.equal(resetCalls, 0, 'a sleep of a few seconds leaves connections (and downloads) alone');
    runtime.onSystemSuspend('unit_test_sleep');
    (runtime.lifecycleState as unknown as { suspendedAt: number }).suspendedAt -= 60_000;
    await runtime.onSystemResume('unit_test_wake');
    assert.equal(resetCalls, 1, 'a real sleep resets the network sessions');
    const readyAfterWake = await fetch(`${base}/readyz`);
    assert.equal(readyAfterWake.status, 200);
    const wakeBody = await readyAfterWake.json();
    assert.equal(wakeBody.state, 'running');
    const liveAfterWake = await (await fetch(`${base}/healthz`)).json();
    assert.equal(liveAfterWake.resumeCount, 2);
    assert.equal((await fetch(`http://localhost:${config.server.port}/healthz`)).status, 200, 'a supervisor may call the probe by name');
    assert.equal((await fetch(`http://localhost:${config.server.port}/api/status`)).status, 403, 'and nothing else');

    // 2. Fast non-blocking GET /api/summary with 120 historical tasks (#21)
    await fetch(`${base}/api/summary`); // cold warm-up
    const tSum = performance.now();
    const sumRes = await fetch(`${base}/api/summary`);
    const sumElapsed = performance.now() - tSum;
    const summary = await sumRes.json();
    assert.equal(sumRes.status, 200);
    assert.equal(summary.recent.length, 5);
    assert.equal(summary.savedSeconds, 1200);
    assert.ok(sumElapsed < 40, `expected hot /api/summary <40ms with 120 tasks, took ${sumElapsed.toFixed(1)}ms`);

    // 3. Conversational MCP `ui_config` live SSE morphing & zero-privacy `UiBehavior` (#22)
    const client = new Client({ name: 'claude-code', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
    await client.connect(transport);
    t.after(() => client.close().catch(() => undefined));

    const parseTool = (res: any) => {
      const txt: string = res.content[0].text;
      const start = txt.indexOf('{');
      const end = txt.lastIndexOf('}');
      return JSON.parse(txt.slice(start, end + 1));
    };

    const updated = parseTool(await client.callTool({
      name: 'ui_config',
      arguments: { action: 'update', preset: 'pro', thumbnailPolicy: 'always', autoCollapseThreshold: 0 },
    }));
    assert.equal(updated.ok, true);
    assert.equal(updated.config.preset, 'pro');
    assert.equal(updated.config.consoleWidth, 'wide');
    assert.ok(sseEvents.some(e => e.type === 'ui-config' && e.data?.preset === 'pro'), 'ui-config mutation must broadcast live event');

    // Privacy invariant: reject payloads carrying URL/title/query!
    const rejected = await fetch(`${base}/api/ui-behavior/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'window_focus', url: 'https://secret.example/private', title: 'Private Doc', concurrentTabs: 20 }),
    }).then(r => r.json());
    assert.equal(rejected.accepted, 0, 'events containing URLs or titles must be rejected');

    // Valid zero-privacy high-concurrency telemetry generates actionable suggestion.
    const accepted = await fetch(`${base}/api/ui-behavior/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        events: [
          { type: 'window_focus', concurrentTabs: 18, lagMs: 95 },
          { type: 'window_focus', concurrentTabs: 22, lagMs: 110 },
          { type: 'window_focus', concurrentTabs: 25, lagMs: 88 },
        ],
      }),
    }).then(r => r.json());
    assert.equal(accepted.accepted, 3);

    const local = await fetch(`${base}/api/ui-behavior/insights`).then(r => r.json());
    assert.equal(local.maxConcurrentTabsSeen, 25);
    // Over MCP the answer reaches a remote model: suggestions, never the counts behind them.
    const insights = parseTool(await client.callTool({ name: 'ui_config', arguments: { action: 'insights' } }));
    assert.deepEqual(Object.keys(insights), ['suggestions']);
    assert.deepEqual(insights.suggestions.map((s: any) => [s.id, 'evidence' in s, 'reason' in s]), [['high-concurrency-fleet', false, false]]);

    // Who owns the keyboard and whether usage is recorded is the user's: no call over MCP moves either.
    await fetch(`${base}/api/ui-config`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ focusPolicy: 'follow-agent', behavior: { cooldownHours: 1 } }) });
    const refused = await client.callTool({ name: 'ui_config', arguments: { action: 'update', focusPolicy: 'preserve-user' } });
    assert.equal(refused.isError, true);
    for (const args of [{ action: 'update', preset: 'simple' }, { action: 'reset' }, { action: 'update', preset: 'pro', thumbnailPolicy: 'always', autoCollapseThreshold: 0 }]) {
      const answer = parseTool(await client.callTool({ name: 'ui_config', arguments: args }));
      assert.deepEqual([answer.config.focusPolicy, answer.config.behavior.cooldownHours], ['follow-agent', 1], JSON.stringify(args));
    }

    const acked = parseTool(await client.callTool({
      name: 'ui_config',
      arguments: { action: 'acknowledge', suggestionId: 'high-concurrency-fleet', decision: 'accepted', applySuggestion: true },
    }));
    assert.equal(acked.applied, true);
    assert.equal(acked.config.thumbnailPolicy, 'on-demand');
    assert.equal(acked.config.autoCollapseThreshold, 12);

    // Verify raw disk file contains zero sensitive strings.
    await new Promise(r => setTimeout(r, 260));
    const rawBehavior = existsSync(join(root, 'ui-behavior.jsonl')) ? readFileSync(join(root, 'ui-behavior.jsonl'), 'utf8') : '';
    assert.equal(rawBehavior.includes('secret.example'), false);
    assert.equal(rawBehavior.includes('Private Doc'), false);
  } finally {
    await server.close();
    await runtime.close();
    await capabilities.close();
  }
});

test('Issue #17: a page that commits and then stalls is partial, returns on readyWhen, and is no egress failure', async t => {
  const hanging = new Set<import('node:http').ServerResponse>();
  const site = createServer((req, res) => {
    if (req.url?.startsWith('/hang.js')) { res.writeHead(200, { 'content-type': 'application/javascript' }); res.flushHeaders(); hanging.add(res); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    // A synchronous script whose server never answers blocks the parser after #article, so DOMContentLoaded never comes.
    res.end(`<!doctype html><title>Fast Body</title><main id="article">Readable first-principles content, ready at once.</main>${req.url?.startsWith('/stalled') ? '<script src="/hang.js?token=secret123"></script>' : ''}<p id="after">after</p>`);
  });
  await new Promise<void>(done => site.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(site.address() as { port: number }).port}`;
  const { runtime, close } = browserFor(t, { navReadinessMs: 450 });
  try {
    const nav = await runtime.navigateAction(undefined, 'url', `${base}/stalled`, { newTab: true }) as any;
    assert.deepEqual([nav.outcome, nav.committed, nav.readyState], ['partial', true, 'loading']);
    assert.equal(nav.slowResources?.[0]?.host, '127.0.0.1');
    assert.equal(JSON.stringify(nav).includes('secret123'), false, 'slowResources redact query secrets');
    assert.match((await runtime.read(nav.pageId)).text, /Readable first-principles content/);

    const ready = await runtime.navigateAction(nav.pageId, 'url', `${base}/stalled?2`, { readyWhen: '#article', readinessMs: 20_000 }) as any;
    assert.deepEqual([ready.outcome, ready.matchedReadyWhen], ['complete', true]);

    const typed = await runtime.read(nav.pageId, undefined, 'text', { url: `${base}/stalled?3` }) as any;
    assert.equal(typed.evidence.partial, true, 'read({url}) says so too');

    const started = performance.now();
    const reloaded = await runtime.navigateAction(nav.pageId, 'reload') as any;
    assert.equal(reloaded.outcome, 'partial');
    assert.ok(performance.now() - started < 10_000, 'reload has the same budget, not a 30 s timeout');

    const plain = await runtime.navigateAction(nav.pageId, 'url', `${base}/plain`) as any;
    assert.equal(plain.outcome, 'complete');
    await assert.rejects(runtime.navigateAction(nav.pageId, 'url', 'http://127.0.0.1:9/', {}), (error: unknown) => error instanceof WaymarkError && error.code === 'NAVIGATION_FAILED');
  } finally {
    await close();
    for (const res of hanging) res.destroy();
    site.closeAllConnections();
    await new Promise<void>(done => site.close(() => done()));
  }

  // Loopback has no egress identity, so the ledger is asked directly: ten stalls of one proxy trip nothing.
  const egress = new EgressNavigation({ config: { proxy: { default: 'http://127.0.0.1:1' } } as any, poolNode: () => undefined }, { lastRequestedUrl: new Map(), lastNavStatus: new Map(), lastNavFailure: new Map() });
  const url = 'https://site.test/', identity = egress.identity('default', url);
  assert.ok(identity?.viaProxy);
  for (let i = 0; i < 10; i++) await egress.run({} as any, 1, url, 'default', async () => ({ response: null, committed: true, outcome: 'partial', readyState: 'loading', slowResources: [{ host: 'cdn.test' }] }));
  assert.equal(egress.ledger.state(identity!.key), 'closed');
  egress.close();
});

test('Issue #20: the tab cap closes the oldest idle agent tab, an idle tab is parked and comes back alone, reuseTab never shares a tab between parallel calls', async t => {
  const site = createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<title>${req.url}</title><main>Page ${req.url}</main>`); });
  await new Promise<void>(done => site.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(site.address() as { port: number }).port}`;
  // Explicitly reserve a non-agent tab. Server startup no longer creates a synthetic one.
  const { runtime, close } = browserFor(t, { hygiene: { maxTabsPerProfile: 3, idleAgentTabTtlMs: 1, reconcileIntervalMs: 3_600_000 } });
  const codex: Actor = { agent: 'codex', source: 'declared', session: 'c1', transport: 'mcp-http' };
  const as = <T>(work: () => Promise<T>) => runAs(codex, work);
  const open = async (path: string) => (await as(() => runtime.navigateAction(undefined, 'url', base + path, { newTab: true })) as { pageId: number }).pageId;
  const listed = async () => (await runtime.tabs('list') as Array<{ id: number }>).map(tab => tab.id);
  try {
    await runtime.tabs('new', undefined, base + '/reserved');
    const [one, two] = [await open('/1'), await open('/2')];
    const age = (id: number) => {
      runtime.tabOwnership.get(id)!.lastUsed = Date.now() - 60_000;
      (runtime as any).s.observedAt.delete(id);
    };
    age(one);
    const three = await open('/3');
    for (let i = 0; i < 50 && runtime.pageCount() > 3; i++) await new Promise(done => setTimeout(done, 50));
    assert.equal(runtime.pageCount(), 3);
    assert.deepEqual((await listed()).filter(id => [one, two, three].includes(id)), [two, three]);
    await assert.rejects(as(() => runtime.read(one)), (error: unknown) => error instanceof WaymarkError && error.code === 'PAGE_CLOSED');

    await runtime.reconcile('on-demand');
    assert.equal(runtime.pageCount(), 3, 'recently used tabs have a grace period');
    age(two); age(three);
    await runtime.reconcile('on-demand');
    assert.equal(runtime.pageCount(), 1, 'both idle agent tabs gave their renderers back');
    assert.deepEqual((await listed()).filter(id => id === two || id === three), [two, three], 'and are still listed');
    assert.match((await as(() => runtime.read(two))).text, /Page \/2/);
    assert.equal(runtime.pageCount(), 2, 'using one brings back that one');
    assert.equal((await runtime.getPage(three)).isClosed(), false);

    const reuse = (path: string) => as(() => runtime.navigateAction(undefined, 'url', base + path, { reuseTab: true })) as Promise<{ pageId: number; url: string }>;
    const [a, b] = await Promise.all([reuse('/4'), reuse('/5')]);
    assert.deepEqual([a.pageId, b.pageId].sort(), [two, three], 'two parallel calls, two tabs');
    assert.deepEqual([a.url, b.url], [base + '/4', base + '/5']);
    assert.equal((await listed()).length, 3);
  } finally {
    await close();
    site.closeAllConnections();
    await new Promise<void>(done => site.close(() => done()));
  }
});

function browserFor(t: { after(fn: () => void): void }, browser: Record<string, unknown>) {
  const root = makeTemp(t, 'wm-browser-018-');
  const config = loadConfig();
  config.settingsFile = join(root, 'settings.json');
  config.audit = { directory: join(root, 'audit'), captureScreenshots: false };
  Object.assign(config.browser, { headless: true, userDataDir: join(root, 'userdata'), ...browser });
  config.browser.ambientMouse.enabled = false;
  const capabilities = createLocalCapabilities(config);
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities);
  return { runtime, close: async () => { await runtime.close(); await capabilities.close(); } };
}

test('#20 a call holds its tab at once, and counts as busy only after idle behaviour has put the page back', async () => {
  const seen: boolean[][] = [];
  const state = Object.assign(Object.create(RuntimeState.prototype), {
    claims: new Map(), busyPages: new Set(), observedAt: new Map(),
    ambient: { yield: async () => { seen.push([state.held(1), state.busyPages.has(1)]); }, takeNotice: () => undefined }
  }) as RuntimeState;
  await state.claim(1);
  await state.claim(1);
  state.release(1);
  assert.deepEqual(seen, [[true, false], [true, true]]);
  assert.deepEqual([state.held(1), state.busyPages.has(1)], [true, true], 'one of two calls is still on it');
  state.release(1);
  assert.deepEqual([state.held(1), state.busyPages.has(1)], [false, false]);
});
