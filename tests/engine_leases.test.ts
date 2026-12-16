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
  const pool = new EngineLeases<ReturnType<typeof fixture>>(() => ({ ...HYGIENE_DEFAULTS, externalBrowserIdleMs: 50, maxConcurrentExternalBrowsers: 2 }));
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

test('Chromium exit 21 carries the exact locked folder and a stable reason', async () => {
  const userDir = 'locked folder/engine-edge';
  await assert.rejects(waitForCdpReady(0, { exitCode: 21 }, 5000, userDir), error =>
    error instanceof WaymarkError && error.code === 'ENGINE_BUSY' && error.data.reason === 'RESULT_CODE_PROFILE_IN_USE' &&
    error.data.userDir === userDir && error.message.includes(userDir));
});
