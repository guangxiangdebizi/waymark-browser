import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppConfig } from '../src/types.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { IdentityRegistry } from '../src/audit/Actor.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../src/config.js';
import { abortableSleep } from '../src/core/abortRegistry.js';
import { callSignal, withCallSignal } from '../src/core/callSignal.js';
import { TraceExporter } from '../src/ecosystem/TraceExporter.js';
import { ERROR_CODES, EXIT_CODES, WaymarkError } from '../src/errors.js';
import { createToolWrapper, DEFAULT_TOOL_DEADLINE_MS, resolveToolDeadlineMs, summarizeArgs } from '../src/mcp/pipeline.js';
import { createSessionMux } from '../src/mcp/sessionMux.js';
import { startServer } from '../src/server.js';
import { TaskStore } from '../src/tasks/TaskStore.js';
import { freeLoopbackPort } from './fixtures/freePort.js';
import { removeDir } from './fixtures/removeDir.js';

const MCP_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

function parseMcpEnvelope(text: string): any {
  const start = text.indexOf('\n');
  const end = text.lastIndexOf('\n[END_UNTRUSTED_PAGE_CONTENT');
  const body = text.startsWith('[UNTRUSTED_PAGE_CONTENT') && start >= 0 && end > start ? text.slice(start + 1, end) : text;
  return JSON.parse(body);
}

async function postMcp(base: string, body: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { ...MCP_HEADERS, ...headers },
    body: JSON.stringify(body)
  });
  const text = await response.text();
  const contentType = response.headers.get('content-type') ?? '';
  let messages: any[] = [];
  if (contentType.includes('text/event-stream')) {
    messages = text.split(/\r\n|\r|\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).filter(Boolean).map(l => JSON.parse(l));
  } else if (text.trim()) {
    const parsed = JSON.parse(text);
    messages = Array.isArray(parsed) ? parsed : [parsed];
  }
  return { status: response.status, session: response.headers.get('mcp-session-id'), messages, message: messages[0], raw: text };
}

function safeCleanup(dir: string) {
  try { removeDir(dir); } catch { /* windows lock best effort */ }
}

test('Issue #86: concurrent POST /mcp sharing mcp-session-id and JSON-RPC id=2 multiplexes with zero hang or cross-talk', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wm-mux-86-'));
  const config = loadConfig('server', { quiet: true });
  config.server.port = await freeLoopbackPort();
  config.audit.directory = join(root, 'audit');
  config.taskDirectory = join(root, 'tasks');
  const audit = new AuditLog(config.audit.directory);

  const runtimeStandIn: any = {
    audit,
    tabOwnership: new Map(),
    clearTaskTakeovers: () => undefined,
    releaseTask: () => undefined,
    taskTabs: async () => ({ mine: [], otherAgents: [], user: [], degraded: false }),
    tidyTask: async () => [],
    capabilities: { list: () => [] },
    isPaused: () => false, setPaused: () => undefined, busyCount: () => 0, pageCount: () => 0,
    isDegraded: () => false,
    getClipboardProviderId: () => 'action.clipboard.virtual',
    getAmbientMouseState: () => ({ enabled: false, moving: false }),
    slots: () => ({}),
    wait: async (_page: unknown, spec: { kind: string; value?: number | string }) => {
      const ms = Number(spec.value ?? 50);
      await new Promise(resolve => setTimeout(resolve, ms));
      return { matched: true, waitedMs: ms, tag: `waited-${ms}`, url: 'https://mux.test/', title: `T-${ms}` };
    }
  };
  const server = await startServer(config, runtimeStandIn, { list: () => [], command: async () => ({}) } as any);
  const base = `http://127.0.0.1:${config.server.port}`;
  try {
    const initRes = await postMcp(base, {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'worker-mux', version: '1.0' } }
    });
    assert.equal(initRes.status, 200);
    const sid = initRes.session!;
    assert.ok(sid);
    await postMcp(base, { jsonrpc: '2.0', method: 'notifications/initialized' }, { 'mcp-session-id': sid, 'mcp-protocol-version': '2025-03-26' });

    const sessionHeaders = { 'mcp-session-id': sid, 'mcp-protocol-version': '2025-03-26' };
    const [slow, fast] = await Promise.all([
      postMcp(base, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'wait', arguments: { ms: 220 } } }, sessionHeaders),
      postMcp(base, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'wait', arguments: { ms: 40 } } }, sessionHeaders)
    ]);

    assert.equal(slow.status, 200);
    assert.equal(fast.status, 200);
    assert.equal(slow.message?.id, 2);
    assert.equal(fast.message?.id, 2);
    assert.equal(parseMcpEnvelope(slow.message.result.content[0].text).tag, 'waited-220');
    assert.equal(parseMcpEnvelope(fast.message.result.content[0].text).tag, 'waited-40');

    // Verify inFlight IDs were cleanly released: another id=2 succeeds immediately afterwards.
    const followUp = await postMcp(base, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'wait', arguments: { ms: 15 } } }, sessionHeaders);
    assert.equal(followUp.message?.id, 2);
    assert.equal(parseMcpEnvelope(followUp.message.result.content[0].text).tag, 'waited-15');
  } finally {
    await server.close();
    await audit.flush().catch(() => undefined);
    safeCleanup(root);
  }
});

test('Issue #86: sessionMux restores surrogate IDs accurately for both JSON and chunked SSE responses', async () => {
  const mux = createSessionMux();
  const seenIds: Array<string | number> = [];
  const fakeTransport = {
    async handleRequest(req: IncomingMessage, res: ServerResponse, body?: unknown) {
      const msg = body as { id: string | number; params?: { mode?: string; delay?: number } };
      seenIds.push(msg.id);
      await new Promise(resolve => setTimeout(resolve, msg.params?.delay ?? 20));
      if (msg.params?.mode === 'json') {
        const payload = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { echo: 'ok', literalText: 'keep __wm_mux_ in text' } });
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) });
        res.end(payload);
      } else {
        const line = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { text: '你好-world' } })}\n\n`;
        const buf = Buffer.from(line, 'utf8');
        res.writeHead(200, { 'content-type': 'text/event-stream', 'content-length': String(buf.length) });
        res.write(buf.subarray(0, 18));
        res.write(buf.subarray(18, 45));
        res.end(buf.subarray(45));
      }
    }
  };
  const srv = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      void mux.handle(fakeTransport, req, res, body);
    });
  });
  await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  try {
    const [r1, r2, r3] = await Promise.all([
      postMcp(base, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { mode: 'json', delay: 80 } }),
      postMcp(base, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { mode: 'json', delay: 20 } }),
      postMcp(base, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { mode: 'sse', delay: 30 } })
    ]);
    assert.equal(r1.message.id, 7);
    assert.equal(r2.message.id, 7);
    assert.equal(r2.message.result.literalText, 'keep __wm_mux_ in text');
    assert.equal(r3.message.id, 7);
    assert.equal(r3.message.result.text, '你好-world');
    assert.equal(seenIds[0], 7);
    assert.match(String(seenIds[1]), /^__wm_mux_/);
    assert.match(String(seenIds[2]), /^__wm_mux_/);
  } finally {
    await new Promise<void>(resolve => { srv.close(() => resolve()); srv.closeAllConnections(); });
  }
});

test('Issue #86: server-side deadline returns TIMEOUT (never USER_ABORTED), breaks hung calls, and scales long-wait tools', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wm-deadline-86-'));
  const audit = new AuditLog(join(root, 'audit'));
  const tasks = new TaskStore(join(root, 'tasks'));
  try {
    const task = tasks.connect('sess-deadline', { kind: 'codex', label: 'codex' }, true, false);
    const runtime: any = { audit, takeNotices: () => [] };
    const wrap = createToolWrapper({
      runtime,
      identities: new IdentityRegistry(),
      actorFor: () => ({ agent: 'codex', source: 'mcp-client', session: 'sess-deadline', taskId: task.id, isolation: 'per-connection' }),
      tasks,
      defaultDeadlineMs: 90
    });

    // 1) Hung call that ignores AbortSignal still resolves with TIMEOUT and releases beginCall.
    // Keep the event loop referenced while awaiting a purely synthetic never-resolving promise (pipeline's deadline timer is unref'd).
    const keepAlive = setTimeout(() => {}, 5000);
    const hungTool = wrap('read', () => new Promise(() => {}));
    const t0 = Date.now();
    const hungOut = await hungTool({}).finally(() => clearTimeout(keepAlive));
    assert.ok(Date.now() - t0 < 1500, 'hung tool did not abort promptly');
    assert.equal(hungOut.isError, true);
    const hungPayload = parseMcpEnvelope((hungOut.content[0] as { text: string }).text);
    assert.equal(hungPayload.code, 'TIMEOUT');
    assert.notEqual(hungPayload.code, 'USER_ABORTED');

    // 2) Signal-aware call observing callSignal() also receives TIMEOUT (not USER_ABORTED).
    let observedReason: unknown;
    const sigTool = wrap('navigate', async () => {
      const sig = callSignal();
      sig?.addEventListener('abort', () => { observedReason = sig.reason; }, { once: true });
      await abortableSleep(5000, sig);
      return { ok: true };
    });
    const sigOut = await sigTool({});
    assert.equal(sigOut.isError, true);
    const sigPayload = parseMcpEnvelope((sigOut.content[0] as { text: string }).text);
    assert.equal(sigPayload.code, 'TIMEOUT');
    assert.ok(observedReason instanceof WaymarkError && observedReason.code === 'TIMEOUT');

    // 3) Declarative deadline table checks.
    assert.equal(resolveToolDeadlineMs('read', {}), DEFAULT_TOOL_DEADLINE_MS);
    assert.equal(resolveToolDeadlineMs('download', { timeoutMs: 180_000 }), 195_000);
    assert.equal(resolveToolDeadlineMs('download', { timeoutMs: 5_000 }), DEFAULT_TOOL_DEADLINE_MS);
    assert.equal(resolveToolDeadlineMs('batch', { budgetMs: 150_000 }), 165_000);
    assert.equal(resolveToolDeadlineMs('scripts', { budgetMs: 130_000 }), 145_000);
    assert.equal(resolveToolDeadlineMs('wait', { timeout: 140_000 }), 155_000);
    assert.equal(resolveToolDeadlineMs('await_human_help', { timeoutMs: 1_500_000 }), 1_515_000);
    assert.equal(resolveToolDeadlineMs('await_human_help', { timeoutMs: 5_000_000 }), 5_015_000);

    // 4) Verify beginCall was released by checking tasks.disconnect(grace=0) can finish the task cleanly.
    tasks.disconnect('sess-deadline', 0);
    assert.equal(tasks.get(task.id)?.status, 'done');
  } finally {
    await audit.flush().catch(() => undefined);
    safeCleanup(root);
  }
});

test('Issue #86: summarizeArgs eliminates nullblank and redacts data: URLs; RESULT_TOO_LARGE registered in both TS & Python', () => {
  assert.equal(summarizeArgs('navigate', { url: 'about:blank' }).url, 'about:blank');
  assert.equal(summarizeArgs('navigate', { url: 'data:text/html,<h1>secret</h1>' }).url, 'data:[redacted]');
  assert.equal(summarizeArgs('navigate', { url: 'https://example.com/p?token=xyz' }).url, 'https://example.com/p');
  assert.ok(ERROR_CODES.includes('RESULT_TOO_LARGE'));
  assert.equal(EXIT_CODES.RESULT_TOO_LARGE, 2);
  const py = readFileSync('cli/src/waymark_browser/client.py', 'utf8');
  assert.match(py, /"RESULT_TOO_LARGE":\s*2/);
});

test('Issue #86 + #75: real HTTP MCP server evaluates RESULT_TOO_LARGE, grep regex hint, and preserves tabs across stateless HTTP close', async () => {
  const fixture = createHttpServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end('<!doctype html><title>Issue86</title><body><p>alpha item</p><p>beta item</p></body>');
  });
  await new Promise<void>(resolve => fixture.listen(0, '127.0.0.1', resolve));
  const fixtureUrl = `http://127.0.0.1:${(fixture.address() as { port: number }).port}/`;

  const root = mkdtempSync(join(tmpdir(), 'wm-e2e-86-'));
  const port = await freeLoopbackPort();
  const config: AppConfig = {
    settingsFile: join(root, 'settings.json'),
    taskDirectory: join(root, 'tasks'),
    server: { host: '127.0.0.1', port },
    browser: {
      executablePath: 'auto', userDataDir: join(root, 'profile'), headless: true, settleMs: 20, readLimit: 64,
      allowPageScripts: true, systemPasteSettleMs: 20,
      automationViewport: { width: 1280, height: 900 },
      ambientMouse: { enabled: false, minPauseMs: 1000, maxPauseMs: 2000, marginPx: 40 },
      mouse: { minSteps: 1, maxSteps: 2, minDelayMs: 1, maxDelayMs: 2 }
    },
    capabilities: { pointer: 'action.pointer.bezier', keyboard: 'action.keyboard.human', pacing: 'action.pacing.off', challengeOcr: 'challenge.ocr.ddddocr', clipboard: 'action.clipboard.virtual' },
    audit: { directory: join(root, 'audit'), captureScreenshots: false },
    challenge: { pythonCommand: './.missing/python.exe', pythonFallback: '__missing_python__', timeoutMs: 1000, maxImageBytes: 1000000, maxOcrAttempts: 1, maxAiAttempts: 2, autoSubmit: true }
  };

  const audit = new AuditLog(config.audit.directory);
  const caps = createLocalCapabilities(config);
  const runtime = new BrowserRuntime(config, audit, caps);
  const challenges = new ChallengeBroker(runtime, config, caps);
  await runtime.launch();
  const server = await startServer(config, runtime, challenges);
  const base = `http://127.0.0.1:${port}`;
  try {
    // Plain stateless POST /mcp with Connection: close triggers server.ts:182 socket close hook; tab must stay alive (#75).
    const openRes = await postMcp(base, {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'tabs', arguments: { action: 'new', url: fixtureUrl } }
    }, { connection: 'close' });
    assert.equal(openRes.status, 200);
    const opened = parseMcpEnvelope(openRes.message.result.content[0].text);
    assert.equal(typeof opened.id, 'number', `unexpected tabs.new reply: ${JSON.stringify(opened)}`);

    // Give socket close handler time to fire; tab must still survive because disconnect uses grace instead of 0.
    await new Promise(resolve => setTimeout(resolve, 200));
    const listRes = await postMcp(base, {
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'tabs', arguments: { action: 'list' } }
    }, { connection: 'close' });
    const tabList = parseMcpEnvelope(listRes.message.result.content[0].text);
    const aliveIds = [...(tabList.mine ?? []), ...(tabList.otherAgents ?? []), ...(tabList.user ?? [])].map((item: any) => item.id);
    assert.ok(aliveIds.includes(opened.id), `expected tab ${opened.id} to survive stateless socket close; got ${JSON.stringify(tabList)}`);

    // evaluate > readLimit returns isError:true + code RESULT_TOO_LARGE.
    const evalRes = await postMcp(base, {
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'evaluate', arguments: { page: opened.id, expression: '"z".repeat(200)' } }
    });
    assert.equal(evalRes.message.result.isError, true);
    const evalPayload = parseMcpEnvelope(evalRes.message.result.content[0].text);
    assert.equal(evalPayload.code, 'RESULT_TOO_LARGE');
    assert.equal(evalPayload.truncated, true);
    assert.ok(evalPayload.resultLength >= 200);

    // grep with regex metacharacters and default regex:false gives zero-hit regex:true hint.
    const grepLit = await postMcp(base, {
      jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: { name: 'grep', arguments: { page: opened.id, over: 'content', pattern: 'alpha|beta' } }
    });
    const grepLitPayload = parseMcpEnvelope(grepLit.message.result.content[0].text);
    assert.equal(grepLitPayload.total, 0);
    assert.match(String(grepLitPayload.note ?? ''), /regex:\s*true/i);

    // grep with regex:true matches both lines.
    const grepRe = await postMcp(base, {
      jsonrpc: '2.0', id: 5, method: 'tools/call',
      params: { name: 'grep', arguments: { page: opened.id, over: 'content', pattern: 'alpha|beta', regex: true } }
    });
    const grepRePayload = parseMcpEnvelope(grepRe.message.result.content[0].text);
    assert.equal(grepRePayload.total, 2);
    assert.equal(grepRePayload.note, undefined);
  } finally {
    await server.close();
    await runtime.close();
    await audit.flush().catch(() => undefined);
    await new Promise<void>(resolve => { fixture.close(() => resolve()); fixture.closeAllConnections(); });
    safeCleanup(root);
  }
});

test('Issue #83: async TraceExporter keeps event loop responsive, skips snapshot disk I/O in summary(), redacts & honors abort', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wm-trace-83-'));
  const auditDir = join(root, 'audit');
  const snapDir = join(auditDir, 'snapshots');
  mkdirSync(snapDir, { recursive: true });
  try {
    const SNAP_COUNT = 120;
    for (let i = 0; i < SNAP_COUNT; i++) {
      writeFileSync(join(snapDir, `snap_${i}.json`), JSON.stringify({
        id: `snap_${i}`,
        text: `Page ${i} contact user${i}@secret.example token sk-supersecretkey${i} phone 415-555-${String(1000 + i)}`
      }), 'utf8');
    }

    const now = Date.now();
    const rawLines: string[] = [];
    for (let i = 0; i < 2400; i++) {
      const failed = i % 10 === 0;
      rawLines.push(JSON.stringify({
        id: `ev_${i}`,
        sequence: i + 1,
        session: `sess_${i % 12}`,
        timestamp: new Date(now - (2400 - i) * 1000).toISOString(),
        action: 'act',
        status: failed ? 'failure' : 'success',
        basisSnapshotId: `snap_${i % SNAP_COUNT}`,
        before: { url: `https://app.example/item/${i % 20}?token=tok_${i}`, title: 'Item' },
        after: { url: `https://app.example/item/${i % 20}`, title: 'Done' },
        target: { kind: 'click', ref: `e${i % 30}`, secret: `topsecret_${i}` },
        ...(failed ? { error: `STALE_REF Authorization: Bearer jwt_${i}` } : {})
      }));
    }
    writeFileSync(join(auditDir, 'events.jsonl'), rawLines.join('\n') + '\n', 'utf8');

    const audit = new AuditLog(auditDir);
    const exporter = new TraceExporter(audit, key => `Goal-${key}`);

    let maxLagMs = 0, ticks = 0, lastTick = performance.now();
    const probe = setInterval(() => {
      const tNow = performance.now();
      const lag = tNow - lastTick - 5;
      if (lag > maxLagMs) maxLagMs = lag;
      lastTick = tNow;
      ticks++;
    }, 5);
    const outPath = join(root, 'out', 'sft.jsonl');
    const exported = await exporter.export({ format: 'sft', days: 30, outputPath: outPath });
    clearInterval(probe);

    assert.equal(exported.count, 2400);
    assert.ok(ticks >= 1, 'event loop must yield to concurrent timers during export');
    assert.ok(maxLagMs < 250, `event loop blocked for ${maxLagMs.toFixed(1)} ms during async export`);
    const written = readFileSync(outPath, 'utf8');
    assert.equal(written.includes('secret.example'), false);
    assert.equal(written.includes('sk-supersecretkey'), false);
    assert.equal(written.includes('topsecret_'), false);
    assert.equal(written.includes('jwt_0'), false);
    assert.ok(written.includes('[EMAIL_REDACTED]'));
    assert.ok(written.includes('[PHONE_REDACTED]'));
    assert.ok(written.includes('[REDACTED]'));

    const summaryWithSnaps = await exporter.summary(30);
    removeDir(snapDir);
    const summaryWithoutSnaps = await exporter.summary(30);
    assert.deepEqual(summaryWithSnaps, summaryWithoutSnaps);
    assert.equal(summaryWithSnaps.sftRecords, 2400);
    assert.equal(summaryWithSnaps.sessions, 12);
    assert.equal(summaryWithSnaps.dpoPairs, 240);

    const ctrl = new AbortController();
    ctrl.abort(new WaymarkError('TIMEOUT', 'Trace export cancelled by deadline.'));
    await assert.rejects(() => withCallSignal(ctrl.signal, () => exporter.export({ format: 'sft', days: 30 })), (err: any) => err?.code === 'TIMEOUT');
  } finally {
    safeCleanup(root);
  }
});
