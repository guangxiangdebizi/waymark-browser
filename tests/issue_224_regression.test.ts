import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { EngineLeases } from '../src/browser/engine/EngineLeases.js';
import { EngineWatch, type UnresponsiveEngine, type WatchedEngine } from '../src/browser/engine/EngineWatch.js';
import { closedMessage } from '../src/browser/PageRef.js';
import { HYGIENE_DEFAULTS, hygieneSettings } from '../src/core/options.js';

/** A browser whose answers the test gives, and that is gone once its connection is closed. */
function fakeBrowser(profile = 'p') {
  let connected = true, asked = 0, answer: () => void = () => undefined;
  const hanging = new Set<(error: Error) => void>();
  const until = <T>(value: T, silent: boolean) => silent ? new Promise<T>((resolve, reject) => { hanging.add(reject); answer = () => resolve(value); }) : Promise.resolve(value);
  const state = { silent: false, opensTabs: true };
  const browser = Object.assign(new EventEmitter(), {
    isConnected: () => connected,
    newBrowserCDPSession: async () => { asked++; return { send: () => until({}, state.silent), detach: async () => undefined }; },
    close: async () => { if (!connected) return; connected = false; for (const reject of hanging) reject(new Error('Target closed')); browser.emit('disconnected'); }
  });
  const context = Object.assign(new EventEmitter(), {
    pages: () => [], browser: () => browser,
    newPage: () => until(Object.assign(new EventEmitter(), { isClosed: () => false }), !state.opensTabs)
  });
  return { engine: { profile, engine: 'chrome', context, browser } as unknown as WatchedEngine, state, asked: () => asked, answer: () => answer(), connected: () => connected, context, browser };
}

function watchOf(silentMs = 60, strained = () => false) {
  const ended: UnresponsiveEngine[] = [], engines: WatchedEngine[] = [];
  return { ended, engines, watch: new EngineWatch({ engines: () => engines, silentMs: () => silentMs, strained, ending: engine => ended.push(engine) }, 5) };
}

test('a browser that answers stays, however often it is asked, and one question serves all who ask', async () => {
  const { watch, ended } = watchOf(), fake = fakeBrowser();
  assert.deepEqual(await Promise.all([watch.answers(fake.engine), watch.answers(fake.engine)]), [true, true]);
  assert.equal(fake.asked(), 1);
  assert.equal(await watch.answers(fake.engine), true);
  assert.equal(fake.asked(), 2);
  assert.deepEqual([ended.length, fake.connected()], [0, true]);
});

test('a browser that answers nothing is ended once, with who it was and how long it was silent', async () => {
  const { watch, ended, engines } = watchOf(), fake = fakeBrowser('shop');
  engines.push(fake.engine);
  fake.state.silent = true;
  assert.deepEqual(await Promise.all([watch.answers(fake.engine), watch.answers(fake.engine)]), [false, false]);
  assert.equal(fake.connected(), false);
  assert.deepEqual(ended.map(({ profile, engine, reason }) => ({ profile, engine, reason })), [{ profile: 'shop', engine: 'chrome', reason: 'silent' }]);
  assert.ok(ended[0].silentMs >= 60);
});

test('a late answer keeps the browser; a computer short of time gives it three times as long; 0 never ends one', async () => {
  const slow = fakeBrowser(), strained = watchOf(60, () => true);
  slow.state.silent = true;
  const answered = strained.watch.answers(slow.engine);
  await sleep(100);
  assert.equal(slow.connected(), true, 'still within three times the limit');
  slow.answer();
  assert.equal(await answered, true);

  const never = watchOf(0), silent = fakeBrowser();
  silent.state.silent = true;
  const waiting = never.watch.answers(silent.engine);
  await sleep(150);
  assert.equal(silent.connected(), true);
  // Who closes one of its tabs meanwhile is told after a moment, and does not wait along.
  assert.equal(await never.watch.verdict(silent.engine), true);
  assert.equal(silent.connected(), true);
  silent.answer();
  assert.equal(await waiting, true);
});

test('time in which Waymark itself stood still is not held against the browser', async () => {
  const { watch } = watchOf(100), fake = fakeBrowser();
  fake.state.silent = true;
  const answered = watch.answers(fake.engine);
  await sleep(10);
  // As after the sleep of a computer: the clock is far ahead, and neither side had any time.
  for (const end = Date.now() + 300; Date.now() < end;);
  setImmediate(() => fake.answer());
  assert.equal(await answered, true);
  assert.equal(fake.connected(), true);
});

test('a browser whose connection ended by itself is no silent one', async () => {
  const { watch, ended } = watchOf(), fake = fakeBrowser();
  fake.state.silent = true;
  const answered = watch.answers(fake.engine);
  await sleep(10);
  await fake.browser.close();
  assert.equal(await answered, true);
  assert.equal(ended.length, 0);
});

test('an open that waits for a tab of a dead browser gets one of the browser after it', async () => {
  const { watch, ended } = watchOf(), started: ReturnType<typeof fakeBrowser>[] = [];
  const pool = new EngineLeases<any>(() => ({ ...HYGIENE_DEFAULTS, maxConcurrentExternalBrowsers: 1 }));
  const launch = async () => {
    const fake = fakeBrowser();
    if (!started.length) { fake.state.silent = true; fake.state.opensTabs = false; }
    started.push(fake);
    return { ...fake.engine, close: () => fake.browser.close() };
  };
  const page = await pool.open('p:chrome', launch, async inst => {
    const opening = inst.context.newPage();
    if (await watch.outlasts(opening) !== undefined) await watch.answers(inst);
    return await opening;
  });
  assert.ok(page);
  assert.deepEqual([started.length, ended.length], [2, 1]);
  await pool.closeProfile();
});

test('the limit is a setting, and a tab that went with its browser says so', () => {
  assert.equal(hygieneSettings({ browser: {} }).browserSilentMs, 20_000);
  assert.equal(hygieneSettings({ browser: { hygiene: { browserSilentMs: 5000 } } }).browserSilentMs, 5000);
  assert.match(closedMessage({ page: 4, closedAt: new Date().toISOString(), closedBy: { kind: 'crash', cause: 'browser_unresponsive' } }), /closed with its browser, which had stopped answering and was ended/);
});
