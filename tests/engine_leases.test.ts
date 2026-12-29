import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { BrowserContext, Page } from 'playwright-core';
import { EngineLeases } from '../src/browser/engine/EngineLeases.js';
import { waitForCdpReady } from '../src/browser/engine/stealthChromium.js';
import { HYGIENE_DEFAULTS } from '../src/core/options.js';
import { WaymarkError } from '../src/errors.js';

function fixture(close: () => Promise<void>) {
  const pages: Page[] = [];
  const context = Object.assign(new EventEmitter(), { pages: () => pages, browser: () => undefined });
  const open = async () => {
    const page = Object.assign(new EventEmitter(), { isClosed: () => false }) as unknown as Page;
    pages.push(page);
    context.emit('page', page);
    return page;
  };
  const empty = () => { for (const page of pages.splice(0)) (page as any).emit('close'); };
  return { context: context as unknown as BrowserContext, close, open, empty };
}

test('disconnect and last tab close join the same release before reopening', async () => {
  const pool = new EngineLeases<ReturnType<typeof fixture>>(() => HYGIENE_DEFAULTS);
  let finish!: () => void;
  let starts = 0, exits = 0;
  const barrier = new Promise<void>(done => { finish = done; });
  const start = async () => {
    starts++;
    return fixture(async () => { exits++; await barrier; });
  };
  const open = () => pool.open('p:edge', start, inst => inst.open());
  await Promise.all([open(), open()]);
  const old = pool.get('p:edge')!;
  old.empty();
  (old.context as any).emit('close');
  const reopened = open();
  await sleep(10);
  assert.equal(starts, 1);
  assert.equal(exits, 1);
  finish();
  await reopened;
  assert.equal(starts, 2);
  await pool.closeProfile();
  assert.equal(exits, 2);
});

test('capacity protects busy browsers, evicts the oldest idle engine and expires idle leases', async () => {
  const pool = new EngineLeases<ReturnType<typeof fixture>>(() => ({ ...HYGIENE_DEFAULTS, externalBrowserIdleMs: 50, maxConcurrentExternalBrowsers: 2, externalBrowserWaitMs: 0 }));
  const stopped: string[] = [];
  const open = (key: string) => pool.open(key, async () => fixture(async () => { stopped.push(key); }), inst => inst.open());
  await Promise.all([open('a'), open('b')]);
  await assert.rejects(open('c'), { code: 'ENGINE_BUSY' });
  pool.get('b')!.empty();
  pool.get('a')!.empty();
  await open('c');
  assert.deepEqual(stopped, ['b']);
  await sleep(90);
  assert.deepEqual(stopped, ['b', 'a']);
  await pool.closeProfile();
});

test('a retiring browser still consumes capacity across profile keys until it exits', async () => {
  const pool = new EngineLeases<ReturnType<typeof fixture>>(() => ({ ...HYGIENE_DEFAULTS, maxConcurrentExternalBrowsers: 1, externalBrowserWaitMs: 0 }));
  let finish!: () => void;
  const barrier = new Promise<void>(resolve => { finish = resolve; });
  const starts: string[] = [];
  const open = (key: string) => pool.open(key, async () => {
    starts.push(key);
    return fixture(async () => { if (key === 'a') await barrier; });
  }, inst => inst.open());
  await open('a');
  pool.get('a')!.empty();
  const pending = Promise.all([open('b'), open('b')]);
  await sleep(10);
  assert.deepEqual(starts, ['a']);
  await assert.rejects(open('c'), { code: 'ENGINE_BUSY' });
  finish();
  await pending;
  assert.deepEqual(starts, ['a', 'b']);
  await pool.closeProfile();
});

test('a shutdown deadline fails the waiter without launching it later or freeing a live slot', async () => {
  const pool = new EngineLeases<ReturnType<typeof fixture>>(() => ({ ...HYGIENE_DEFAULTS, maxConcurrentExternalBrowsers: 1, externalBrowserWaitMs: 0 }), 30);
  let finish!: () => void;
  const barrier = new Promise<void>(resolve => { finish = resolve; });
  let starts = 0;
  const open = (key: string) => pool.open(key, async () => {
    starts++;
    return fixture(async () => { await barrier; });
  }, inst => inst.open());
  await open('a:edge');
  await assert.rejects(pool.closeProfile('a'), { code: 'ENGINE_BUSY' });
  await assert.rejects(open('b:edge'), { code: 'ENGINE_BUSY' });
  await assert.rejects(open('a:edge'), { code: 'ENGINE_BUSY' });
  finish();
  await pool.closeProfile();
  assert.equal(starts, 1);
  await open('b:edge');
  assert.equal(starts, 2);
  await pool.closeProfile();
});

test('a failed close retains its slot until an explicit retry succeeds', async () => {
  const pool = new EngineLeases<ReturnType<typeof fixture>>(() => ({ ...HYGIENE_DEFAULTS, maxConcurrentExternalBrowsers: 1, externalBrowserWaitMs: 0 }));
  let closes = 0;
  const open = (key: string) => pool.open(key, async () => fixture(async () => {
    if (++closes === 1) throw new Error('close failed');
  }), inst => inst.open());
  await open('a:edge');
  await assert.rejects(pool.closeProfile('a'), { code: 'ENGINE_BUSY' });
  await assert.rejects(open('b:edge'), { code: 'ENGINE_BUSY' });
  await pool.closeProfile('a');
  await open('b:edge');
  await pool.closeProfile();
  assert.equal(closes, 3);
});

test('closing a waiting reopen cannot discard the previous process barrier even without a cap', async () => {
  const pool = new EngineLeases<ReturnType<typeof fixture>>(() => ({ ...HYGIENE_DEFAULTS, externalBrowserWaitMs: 0 }), 30);
  let finish!: () => void;
  const barrier = new Promise<void>(resolve => { finish = resolve; });
  let starts = 0;
  const open = () => pool.open('p:edge', async () => {
    starts++;
    return fixture(async () => { await barrier; });
  }, inst => inst.open());
  await open();
  pool.get('p:edge')!.empty();
  await Promise.all([assert.rejects(open(), { code: 'ENGINE_BUSY' }), assert.rejects(pool.closeProfile('p'), { code: 'ENGINE_BUSY' })]);
  await assert.rejects(open(), { code: 'ENGINE_BUSY' });
  assert.equal(starts, 1);
  finish();
  await pool.closeProfile();
});

test('an early exit 0 is a failed launch, not proof of a locked profile', async () => {
  const folder = 'private/engine-edge';
  await assert.rejects(waitForCdpReady(0, { exitCode: 0 }, 5000, folder), error =>
    error instanceof WaymarkError && error.code === 'BROWSER_DEGRADED' && error.data.reason === 'external_browser_exited' &&
    error.data.exitCode === 0 && !JSON.stringify(error).includes(folder));
});

test('Chromium exit 21 carries the exact locked folder and a stable reason', async () => {
  const userDir = 'locked folder/engine-edge';
  await assert.rejects(waitForCdpReady(0, { exitCode: 21 }, 5000, userDir), error =>
    error instanceof WaymarkError && error.code === 'ENGINE_BUSY' && error.data.reason === 'RESULT_CODE_PROFILE_IN_USE' &&
    error.data.userDir === userDir && error.message.includes(userDir));
});

test('a browser is ready together with its version, however slow the computer is', async t => {
  let asked = 0;
  const server = createServer((_req, res) => {
    asked++;
    // Busy at first; and whoever asked a second time would wait longer than any probe does.
    if (asked === 1) { res.writeHead(503).end(); return; }
    setTimeout(() => res.end(JSON.stringify({ Browser: 'Chrome/159.0.8154.113', webSocketDebuggerUrl: 'ws://x' })), asked === 2 ? 700 : 60_000).unref();
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  assert.equal(await waitForCdpReady((server.address() as AddressInfo).port, { exitCode: null }, 10_000, 'x'), '159.0.8154.113');
  assert.equal(asked, 2, 'the answer that says it is ready says which one it is');
});
