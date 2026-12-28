import test from 'node:test';
import assert from 'node:assert/strict';
import { HostStrain } from '../src/browser/hygiene/HostStrain.js';
import { LifecycleController, type LifecycleHostPort, type LifecycleRecoveryHooks } from '../src/browser/session/LifecycleState.js';
import { darwinPlatform } from '../src/core/platform/darwin.js';
import { linuxPlatform } from '../src/core/platform/linux.js';
import { win32Platform } from '../src/core/platform/win32.js';
import { host as thisComputer, type HostPlatform } from '../src/platform.js';
import { WaymarkError } from '../src/errors.js';

// Issue #176: a computer that pages leaves the same gap between two heartbeats as one that slept.

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const block = (ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
const until = async (done: () => boolean, what: string) => { for (let n = 0; !done(); n++) { assert.ok(n < 300, what); await pause(10); } };

/** The process stands still for a moment that this computer's clock counts as 30 seconds. */
let skew = 0;
const stall = () => { block(20); skew += 30_000; };
const computer = (slept: HostPlatform['sleptSince']): HostPlatform => ({ ...thisComputer, uptimeMs: () => performance.now() + skew, sleptSince: slept });

function controller(platform: HostPlatform, hooks: Partial<LifecycleRecoveryHooks> = {}) {
  const events: Array<{ action: string; detail: Record<string, unknown> }> = [], seen = { reconnects: 0, resets: 0, stalled: [] as Array<{ lostMs: number; own: boolean }>, relieved: 0 };
  const host: LifecycleHostPort = {
    config: { profiles: {}, proxy: undefined, browser: { ambientMouse: { enabled: false } } } as never, closing: false, disconnects: 0,
    hasDefaultContext: true, initializedProfileCount: 0, pages: new Map(), pageProfiles: new Map(), ambient: { start() {}, stop() {} },
    audit: { record: event => { events.push(event); } }, egressHealth: { profileHealth: () => ({ state: 'closed' }) }
  };
  const lifecycle = new LifecycleController(host, {
    resetNetworkSessions: async () => { seen.resets++; }, verifyAndReconnectCdp: async () => { seen.reconnects++; return true; }, probeEgresses: async () => undefined,
    drainQueuedNavigations: () => 0, stalled: async (lostMs, own) => { seen.stalled.push({ lostMs, own }); return { cause: 'memory', hostAvailableMb: 179, hostTotalMb: 16000 }; }, relieve: () => { seen.relieved++; }, ...hooks
  }, platform);
  lifecycle.markRunning();
  return { lifecycle, events, seen, host };
}

test('a blocked event loop without sleep never enters resuming and recycles nothing; calls go on', async t => {
  const { lifecycle, events, seen, host } = controller(computer(async () => false));
  t.after(() => lifecycle.stop());
  lifecycle.startNetworkWatch(30);
  await pause(60);
  stall(); // past the 20 s that used to mean sleep
  await until(() => seen.stalled.length > 0, 'the gap was noticed');
  await lifecycle.operational();
  assert.equal(lifecycle.state, 'running');
  assert.deepEqual([seen.reconnects, seen.resets, lifecycle.resumeCount, host.disconnects], [0, 0, 0, 0]);
  assert.ok(seen.stalled.some(({ lostMs, own }) => lostMs > 20_000 && !own));
  assert.equal(seen.relieved > 0, true, 'idle profiles are parked when memory is what is missing');
  const entry = events.find(event => event.action === 'system/stalled')!;
  assert.deepEqual({ slept: entry.detail.slept, cause: entry.detail.cause, free: entry.detail.hostAvailableMb }, { slept: 'no', cause: 'memory', free: 179 });
});

test('the same gap after a real sleep resumes as before, and calls that arrive meanwhile wait', async t => {
  let answer!: () => void;
  const { lifecycle, seen } = controller(computer(async () => true), { verifyAndReconnectCdp: async () => { seen.reconnects++; await new Promise<void>(resolve => { answer = resolve; }); return true; } });
  t.after(() => lifecycle.stop());
  lifecycle.startNetworkWatch(30);
  await pause(60);
  stall();
  await until(() => seen.reconnects === 1, 'the connection is checked');
  assert.equal(lifecycle.state, 'resuming');
  let ran = false;
  const call = lifecycle.operational().then(() => { ran = true; });
  await pause(30);
  assert.equal(ran, false, 'held, not refused');
  answer();
  await call;
  assert.equal(lifecycle.state, 'running');
  assert.equal(seen.stalled.length, 0, 'sleep is no strain');
});

test('a system that does not say whether it slept is not taken for one that did', async t => {
  const { lifecycle, events, seen } = controller(computer(async () => undefined));
  t.after(() => lifecycle.stop());
  lifecycle.startNetworkWatch(30);
  await pause(60);
  stall();
  await until(() => events.some(event => event.action === 'system/stalled'), 'noticed');
  assert.equal(seen.reconnects, 0);
  assert.equal(events.find(event => event.action === 'system/stalled')!.detail.slept, 'unknown');
});

test('a resume that takes too long still ends in a refusal, and a suspended computer refuses at once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { lifecycle } = controller(thisComputer, { verifyAndReconnectCdp: () => new Promise(() => undefined) });
  lifecycle.handleSuspend();
  await assert.rejects(lifecycle.operational(), (error: WaymarkError) => error.code === 'BROWSER_RESUMING' && /suspended/.test(error.message));
  void lifecycle.handleResume();
  const real = performance.now.bind(performance), began = real();
  t.mock.method(performance, 'now', () => real() + (real() - began > 5 ? 20_000 : 0));
  const refused = assert.rejects(lifecycle.operational(), (error: WaymarkError) => error.code === 'BROWSER_RESUMING' && error.data.mayHaveTakenEffect === false);
  await new Promise(resolve => setImmediate(resolve));
  block(6);
  t.mock.timers.tick(15_000);
  await refused;
});

test('each system is asked in its own way whether it slept', async () => {
  // Linux: the clock that stops during sleep against the one that does not.
  let boot = 1_000_000, awake = 900_000;
  const linux = linuxPlatform(() => '', { boot: () => boot, awake: () => awake });
  const before = linux.sleepMark();
  boot += 30_000; awake += 30_000;
  assert.equal(await linux.sleptSince(before), false, 'both went on: starved');
  boot += 30_000;
  assert.equal(await linux.sleptSince(before), true, 'one stood still: slept');
  assert.equal(await linux.sleptSince({ at: 0 }), undefined);

  // macOS: the time of the last wake.
  const mac = (text: string) => darwinPlatform(undefined, async () => text);
  assert.equal(await mac('{ sec = 1310573055, usec = 11 } Wed Jul 13 09:04:15 2011').sleptSince({ at: 1310573000_000 }), true);
  assert.equal(await mac('{ sec = 1310573055, usec = 11 } Wed Jul 13 09:04:15 2011').sleptSince({ at: 1310573100_000 }), false);
  assert.equal(await mac('{ sec = 0, usec = 0 } Thu Jan  1 08:00:00 1970').sleptSince({ at: 1310573100_000 }), false, 'never slept');
  assert.equal(await darwinPlatform(undefined, async () => { throw new Error('no sysctl'); }).sleptSince({ at: 0 }), undefined);

  // Windows: the newest Kernel-Power entry about sleep.
  const at = Date.parse('2026-12-23T03:26:50.000Z');
  let query: string[] = [];
  const windows = (id: number, time: string) => win32Platform(undefined, async (_file, args) => { query = args; return `<Event xmlns='http://schemas.microsoft.com/win/2004/08/events/event'><System><Provider Name='Microsoft-Windows-Kernel-Power' Guid='{331c3b3a-2005-44c2-ac5e-77220c37d6b4}'/><EventID>${id}</EventID><TimeCreated SystemTime='${time}'/></System></Event>`; });
  assert.equal(await windows(107, '2026-12-23T03:27:10.1234567Z').sleptSince({ at }), true, 'woke after that moment');
  assert.equal(await windows(42, '2026-12-23T03:26:48.0000000Z').sleptSince({ at }), true, 'went to sleep, and the wake is not written yet');
  assert.equal(await windows(107, '2026-12-22T22:00:00.0000000Z').sleptSince({ at }), false, 'the last sleep was last night');
  assert.equal(await win32Platform(undefined, async () => '').sleptSince({ at }), false, 'no sleep on record');
  assert.equal(await win32Platform(undefined, async () => { throw new Error('timed out'); }).sleptSince({ at }), undefined);
  assert.deepEqual([query[0], query[1], query[3], query[4]], ['qe', 'System', '/c:1', '/rd:true']);
  // The mark of this computer: no sleep during a test.
  assert.notEqual(await thisComputer.sleptSince(thisComputer.sleepMark()), true);
});

test('a failure on a starved computer names the computer, and keeps what is known about the step', async () => {
  let now = 100_000;
  const strain = new HostStrain({ memoryHardRatio: 0.93, retryAfterMs: 1500 }, async () => ({ totalMb: 16_000, availableMb: 179 }), () => now);
  const slow = (error: Error) => strain.explain(error, now - 6000) as WaymarkError;
  const timeout = Object.assign(new Error('page.goto: Timeout 5000ms exceeded.'), { name: 'TimeoutError' });
  assert.equal(slow(timeout), timeout, 'on a computer that keeps up, it is the page');
  await strain.note(4000);
  const told = slow(timeout);
  assert.equal(told.code, 'HOST_STARVED');
  assert.match(told.message, /This computer is too slow right now, so this says nothing about the page.*memory is short: 179 MB of 16000 MB/);
  assert.deepEqual([told.data.cause, told.data.failedAs, told.data.lostMs, told.data.retryAfter], ['memory', 'TIMEOUT', 4000, 5000]);
  const lost = slow(new WaymarkError('CONNECTION_LOST', 'The browser connection was lost.', { mayHaveTakenEffect: true, page: 7, outcome: 'unknown' }));
  assert.deepEqual([lost.code, lost.data.mayHaveTakenEffect, lost.data.page, lost.data.outcome], ['HOST_STARVED', true, 7, 'unknown']);
  const refused = slow(new WaymarkError('ENGINE_BUSY', 'busy', { reason: 'event_loop_lag', retryAfter: 1500 }));
  assert.match(refused.message, /Nothing was sent/);
  for (const other of [new WaymarkError('STALE_REF', 'gone'), new WaymarkError('NAVIGATION_FAILED', 'net::ERR_NAME_NOT_RESOLVED'), new WaymarkError('TIMEOUT', 'own limit', { deadline: true }), new WaymarkError('ENGINE_BUSY', 'full', { reason: 'in_flight_opens' })]) assert.equal(slow(other), other, other.message);
  now += 60_000;
  assert.equal(slow(timeout), timeout, 'a stall of a minute ago is not to blame');
});

test('time that Waymark itself used up is not blamed on the computer', async () => {
  let now = 100_000;
  const strain = new HostStrain({ memoryHardRatio: 0.93, retryAfterMs: 1500 }, async () => ({ totalMb: 16_000, availableMb: 8000 }), () => now);
  await strain.note(25_000, true);
  assert.equal(strain.recent, false);
  strain.overdue = () => 3000; // a stall that no heartbeat has reported yet
  assert.equal(strain.recent, true);
  const told = strain.explain(new WaymarkError('TIMEOUT', 'late'), now - 4000) as WaymarkError;
  assert.equal(told.data.cause, 'unknown');
  assert.doesNotMatch(told.message, /memory is short/);
});
