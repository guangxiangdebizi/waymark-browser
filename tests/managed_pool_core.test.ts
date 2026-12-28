import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { setTimeout as sleep } from 'node:timers/promises';
import { loopbackPorts, startMihomo, type LaunchCore } from '../src/browser/network/mihomo.js';
import { CORE_VERSION, installMihomo, type CoreArtifact } from '../src/browser/network/coreInstall.js';
import { CoreError, failure, type CoreFailure, type PolicyProbe } from '../src/browser/network/coreFailure.js';
import { NetworkPool } from '../src/browser/network/Pool.js';
import { networkSettings } from '../src/core/networkSettings.js';

const SECRET = 'launch-secret-must-not-leak';
class FakeChild extends EventEmitter {
  kills = 0;
  kill() { this.kills++; queueMicrotask(() => this.emit('exit', null, 'SIGKILL')); return true; }
}
const asChild = (child: FakeChild) => child as unknown as ChildProcess;

async function launchFailure(binary: string, options: Parameters<typeof startMihomo>[1] = {}): Promise<CoreFailure> {
  const [port] = await loopbackPorts(1);
  const dir = await mkdtemp(join(tmpdir(), 'wm-core-launch-'));
  try {
    const launch = startMihomo(binary, { readyMs: 3000, policyProbe: async () => false, ...options });
    const error = await launch({ cwd: dir, file: join(dir, 'config.yaml'), port, secret: SECRET, crashed: () => assert.fail('a launch that never became ready is not a crash'), signal: new AbortController().signal }).then(() => undefined, e => e);
    assert(error instanceof CoreError, `expected CoreError, got ${error}`);
    const text = JSON.stringify(error.failure) + error.message;
    for (const leak of [SECRET, dir, binary, 'config.yaml']) assert(!text.includes(leak), `failure must not carry ${leak}`);
    return error.failure;
  } finally { await rm(dir, { recursive: true, force: true }); }
}

test('launch failures are told apart: spawn denial, early exit, readiness timeout, and only evidenced policy is policy', async () => {
  // A path that does not exist: the OS refuses the spawn (Node's async error event).
  const missing = await launchFailure(join(tmpdir(), 'wm-no-such-core', 'mihomo.exe'));
  assert.equal(missing.stage, 'spawn');
  assert.equal(missing.cause, 'missing');
  assert.equal(missing.code, 'ENOENT');
  assert.equal(missing.permanent, true);

  // EPERM without OS evidence is a denial; with a matching Code Integrity event it is a policy block.
  const eperm = () => { const child = new FakeChild(); setTimeout(() => child.emit('error', Object.assign(new Error('spawn EPERM C:\\secret\\path'), { code: 'EPERM' })), 5); return asChild(child); };
  const denied = await launchFailure('C:\\core\\mihomo.exe', { spawn: eperm });
  assert.deepEqual([denied.stage, denied.cause, denied.code, denied.evidence], ['spawn', 'denied', 'EPERM', undefined]);
  const probed: string[] = [];
  const evidence: PolicyProbe = async binary => { probed.push(binary); return true; };
  const policy = await launchFailure('C:\\core\\mihomo.exe', { spawn: eperm, policyProbe: evidence });
  assert.deepEqual([policy.stage, policy.cause, policy.evidence, policy.permanent], ['spawn', 'policy', 'event-log', true]);
  assert.match(policy.hint!, /windows-code-integrity/);
  assert.deepEqual(probed, ['C:\\core\\mihomo.exe'], 'the probe looks for this binary only');

  // Libuv reports an unmapped Windows error (such as ERROR_INVALID_IMAGE_HASH) as UNKNOWN: without evidence it stays unknown.
  const unknown = await launchFailure('C:\\core\\mihomo.exe', { spawn: () => { const child = new FakeChild(); setTimeout(() => child.emit('error', Object.assign(new Error('x'), { code: 'UNKNOWN' })), 5); return asChild(child); } });
  assert.deepEqual([unknown.stage, unknown.cause, unknown.code, unknown.permanent], ['spawn', 'unknown', 'UNKNOWN', false]);

  // A synchronous spawn throw reaches the same classification.
  const sync = await launchFailure('C:\\core\\mihomo.exe', { spawn: () => { throw Object.assign(new Error('bad'), { code: 'EACCES' }); } });
  assert.deepEqual([sync.stage, sync.cause, sync.code], ['spawn', 'denied', 'EACCES']);

  // A real process that starts and exits early (node rejects the launch flags with exit 9).
  const exited = await launchFailure(process.execPath);
  assert.deepEqual([exited.stage, exited.cause, exited.exitCode, exited.permanent], ['exit', 'exited', 9, false]);

  // STATUS_INVALID_IMAGE_HASH as the exit status is policy evidence by itself.
  const blocked = await launchFailure('C:\\core\\mihomo.exe', { spawn: () => { const child = new FakeChild(); setTimeout(() => child.emit('exit', 0xC0000428, null), 5); return asChild(child); } });
  assert.deepEqual([blocked.stage, blocked.cause, blocked.code, blocked.evidence, blocked.permanent], ['exit', 'policy', '0xC0000428', 'exit-status', true]);

  // A process that keeps running but never answers: the readiness deadline, and the process is killed.
  const hung = new FakeChild();
  const timeout = await launchFailure('C:\\core\\mihomo.exe', { readyMs: 250, spawn: () => asChild(hung) });
  assert.deepEqual([timeout.stage, timeout.cause, timeout.permanent], ['ready', 'timeout', false]);
  assert.equal(hung.kills, 1);
});

test('an operator-approved binary runs in place only while it matches its pin', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wm-core-pin-'));
  try {
    const binary = join(dir, 'mihomo.exe');
    await writeFile(binary, 'approved build');
    const pin = createHash('sha256').update('approved build').digest('hex');
    let spawned = 0;
    const spawn = () => { spawned++; const child = new FakeChild(); setTimeout(() => child.emit('exit', 1, null), 5); return asChild(child); };
    assert.equal((await launchFailure(binary, { sha256: pin, spawn })).stage, 'exit', 'a matching binary is started');
    assert.equal(spawned, 1);
    await writeFile(binary, 'tampered build');
    assert.deepEqual(Object.values(await launchFailure(binary, { sha256: pin, spawn })).slice(0, 2), ['verify', 'integrity']);
    await rm(binary);
    assert.deepEqual(Object.values(await launchFailure(binary, { sha256: pin, spawn })).slice(0, 2), ['verify', 'missing']);
    assert.equal(spawned, 1, 'a mismatched or missing binary is never started');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

const payload = Buffer.from('#!/bin/sh\necho pinned core\n');
const archive = gzipSync(payload);
const artifact: CoreArtifact = { file: 'mihomo-test-amd64.gz', sha256: createHash('sha256').update(archive).digest('hex'), ext: 'gz' };
const binaryIn = (root: string) => join(root, CORE_VERSION, process.platform === 'win32' ? 'mihomo.exe' : 'mihomo');
const hang = (signal?: AbortSignal | null) => new Promise<never>((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true }));
const stalledBody = (signal?: AbortSignal | null) => new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array([0x1f])); signal?.addEventListener('abort', () => c.error(signal.reason), { once: true }); } }));

test('installer: a stalled origin yields to a verified alternate, the result is cached, and nothing implicit is fetched', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wm-core-install-'));
  try {
    const asked: string[] = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      asked.push(url);
      if (url.startsWith('https://stall-headers.example/')) return hang(init?.signal);
      if (url.startsWith('https://stall-body.example/')) return stalledBody(init?.signal);
      if (url === `https://mirror.example/${CORE_VERSION}/${artifact.file}?token=t`) return new Response(archive);
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    const started = Date.now();
    const binary = await installMihomo(root, {
      artifact, fetch: fetchFn, github: false, stallMs: 150,
      sources: ['https://stall-headers.example/core', 'https://stall-body.example/core', 'https://mirror.example/{version}/{file}?token=t']
    });
    assert(Date.now() - started < 3000, 'stalled origins are abandoned on the stall timer');
    assert.equal(binary, binaryIn(root));
    assert.deepEqual(await readFile(binary), payload);
    assert.equal(asked.length, 3);
    assert(!asked.some(url => url.includes('github.com')), 'github: false means no GitHub request');
    const reused = await installMihomo(root, { artifact, fetch: (async () => assert.fail('cache hit must not fetch')) as typeof fetch });
    assert.equal(reused, binary);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('installer: mismatched bytes are rejected before extraction, transport and integrity are reported apart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wm-core-verify-'));
  try {
    const bad = Buffer.from('not a gzip and not the pinned archive');
    const recovered = await installMihomo(root, { artifact, github: false, sources: ['https://bad.example/a', 'https://good.example/a'], fetch: (async (url: string) => new Response(url.includes('bad') ? bad : archive)) as typeof fetch });
    assert.deepEqual(await readFile(recovered), payload, 'a mismatching origin does not block a valid one');
    await rm(root, { recursive: true, force: true });

    const error = await installMihomo(root, { artifact, sources: ['https://bad.example/a'], fetch: (async (url: string) => {
      if (url.includes('github.com')) throw new TypeError('fetch failed: secret-token');
      return new Response(bad);
    }) as typeof fetch }).catch(e => e);
    assert(error instanceof CoreError);
    assert.deepEqual([error.failure.stage, error.failure.cause, error.failure.origins, error.failure.permanent], ['install', 'integrity', 'source-1:integrity,github:transport', false]);
    assert(!JSON.stringify(error.failure).includes('bad.example') && !JSON.stringify(error.failure).includes('secret-token'));
    await assert.rejects(stat(binaryIn(root)), { code: 'ENOENT' }, 'nothing is extracted or written from unverified bytes');

    const onlyBad = await installMihomo(root, { artifact, github: false, sources: ['https://bad.example/a'], fetch: (async () => new Response(bad)) as typeof fetch }).catch(e => e);
    assert.deepEqual([onlyBad.failure.cause, onlyBad.failure.permanent], ['integrity', true]);
    const transport = await installMihomo(root, { artifact, github: false, sources: ['https://down.example/a'], fetch: (async () => new Response(null, { status: 503 })) as typeof fetch }).catch(e => e);
    assert.deepEqual([transport.failure.cause, transport.failure.origins, transport.failure.permanent], ['transport', 'source-1:transport', false]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('installer: offline archive needs no network; deadline and cancellation stop every attempt', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wm-core-offline-'));
  try {
    const file = join(root, 'operator-copy.gz');
    await writeFile(file, archive);
    const noNetwork = (async () => assert.fail('the offline archive must not need the network')) as typeof fetch;
    assert.deepEqual(await readFile(await installMihomo(join(root, 'a'), { artifact, archive: file, fetch: noNetwork })), payload);
    const absent = await installMihomo(join(root, 'b'), { artifact, archive: join(root, 'absent.gz'), github: false, fetch: noNetwork }).catch(e => e);
    assert.deepEqual([absent.failure.cause, absent.failure.origins, absent.failure.permanent], ['missing', 'archive:missing', true]);

    const asked: string[] = [];
    let onAsk = () => {};
    const stalling = (async (url: string, init?: RequestInit) => { asked.push(url); onAsk(); return hang(init?.signal); }) as typeof fetch;
    const late = await installMihomo(join(root, 'c'), { artifact, github: false, timeoutMs: 200, stallMs: 10_000, sources: ['https://slow.example/1', 'https://slow.example/2'], fetch: stalling }).catch(e => e);
    assert.deepEqual([late.failure.cause, late.failure.origins, late.failure.permanent], ['deadline', 'source-1:deadline,source-2:deadline', false]);
    assert(!asked.includes('https://slow.example/2'), 'after the total deadline no further origin is tried');

    asked.length = 0;
    const controller = new AbortController();
    onAsk = () => setTimeout(() => controller.abort(new Error('cancelled by close')), 20);
    await assert.rejects(installMihomo(join(root, 'd'), { artifact, signal: controller.signal, stallMs: 10_000, sources: ['https://slow.example/1', 'https://slow.example/2'], fetch: stalling }), /cancelled by close/);
    assert.deepEqual(asked, ['https://slow.example/1'], 'cancellation stops the current attempt and every later one');
    await sleep(20);
    await assert.rejects(stat(binaryIn(join(root, 'd'))), { code: 'ENOENT' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('pool: a permanent policy failure is reported once, backs off, keeps the route closed, and recovers after remediation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wm-core-pool-'));
  const events: Array<{ action: string; detail: Record<string, string | number> }> = [];
  let remediated = false, launches = 0;
  const launch: LaunchCore = async () => {
    launches++;
    if (!remediated) throw new CoreError(failure({ stage: 'spawn', cause: 'policy', code: 'UNKNOWN', evidence: 'event-log', permanent: true }));
    return { stop: async () => {}, request: async path => path.includes('/delay?') ? Response.json({ delay: 5 }) : new Response(null, { status: 204 }) };
  };
  const feed = 'proxies:\n  - { name: N1, type: http, server: n1.example, port: 8080, password: node-secret }\n';
  const pool = new NetworkPool(dir, networkSettings({ subscriptions: ['https://feed.example/s?token=sub-secret'] }), new Map([['p', 'auto']]), {
    launch, retryMs: 10, permanentRetryMs: 1500, log: event => events.push(event), fetch: async () => new Response(feed)
  });
  try {
    const port = await pool.endpoint('p');
    assert(port > 0, 'the profile keeps its loopback listener (no direct fallback)');
    const status = pool.status();
    assert.equal(status.state, 'failed');
    assert.deepEqual([status.failure?.stage, status.failure?.cause, status.failure?.evidence, status.failure?.permanent], ['spawn', 'policy', 'event-log', true]);
    assert(status.failure?.nextAttempt);
    await pool.endpoint('p');
    await sleep(150);
    assert.equal(launches, 1, 'neither page loads nor the timer retry a permanent failure before the backoff ends');
    const unavailable = events.filter(event => event.action === 'network.kernel_unavailable');
    assert.equal(unavailable.length, 1);
    assert.deepEqual([unavailable[0].detail.stage, unavailable[0].detail.cause, unavailable[0].detail.evidence], ['spawn', 'policy', 'event-log']);
    remediated = true;
    const deadline = Date.now() + 8000;
    while (pool.status().state !== 'running' && Date.now() < deadline) await sleep(20);
    assert.equal(pool.status().state, 'running', 'a valid core starts after remediation');
    assert.equal(pool.status().failure, undefined);
    assert.equal(launches, 2);
    assert(!JSON.stringify(events).includes('secret'));
  } finally { await pool.close(); await rm(dir, { recursive: true, force: true }); }
});

test('pool: an unknown failure is reported as unknown, without its message, and retried with a growing delay', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wm-core-unknown-'));
  const events: Array<{ action: string; detail: Record<string, string | number> }> = [];
  const times: number[] = [];
  const launch: LaunchCore = async () => { times.push(Date.now()); throw new Error('boom at C:\\Users\\someone\\secret'); };
  const pool = new NetworkPool(dir, networkSettings({ subscriptions: ['https://feed.example/s'] }), new Map([['p', 'auto']]), {
    launch, retryMs: 20, maxRetryMs: 160, log: event => events.push(event), fetch: async () => new Response('proxies:\n  - { name: N1, type: http, server: n1.example, port: 8080 }\n')
  });
  try {
    await pool.endpoint('p');
    const deadline = Date.now() + 8000;
    while (times.length < 5 && Date.now() < deadline) await sleep(10);
    assert(times.length >= 5);
    // Delays 20, 40, 80, 160 ms (capped): timers never fire early, so these lower bounds hold under any load.
    assert(times[3] - times[2] >= 70 && times[4] - times[3] >= 150, 'the delay grows to its ceiling');
    const status = pool.status();
    assert.deepEqual([status.failure?.stage, status.failure?.cause, status.failure?.permanent], ['reconcile', 'unknown', false]);
    assert.equal(events.filter(event => event.action === 'network.kernel_unavailable').length, 1, 'one ledger entry per distinct failure');
    assert(!JSON.stringify(events).includes('secret') && !JSON.stringify(status).includes('secret'));
  } finally { await pool.close(); await rm(dir, { recursive: true, force: true }); }
});

test('controller alone is not ready while a managed listener is missing', async () => {
  const { createServer } = await import('node:http');
  const controller = createServer((_, res) => res.end('{"meta":true}'));
  const [control, missing] = await loopbackPorts(2);
  await new Promise<void>(resolve => controller.listen(control, '127.0.0.1', resolve));
  const child = new FakeChild();
  try {
    const launch = startMihomo('fake', { readyMs: 350, spawn: () => asChild(child) });
    await assert.rejects(launch({ cwd: '.', file: 'unused', port: control, listenerPorts: [missing], secret: SECRET,
      signal: new AbortController().signal, crashed() {} }),
      (error: unknown) => error instanceof CoreError && error.failure.stage === 'ready');
    assert.equal(child.kills, 1);
  } finally {
    controller.closeAllConnections();
    await new Promise<void>(resolve => controller.close(() => resolve()));
  }
});
