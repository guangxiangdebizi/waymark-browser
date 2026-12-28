import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { BrowserContext, Page } from 'playwright-core';
import { EngineLeases, type OpenOptions } from '../src/browser/engine/EngineLeases.js';
import type { SlotUse } from '../src/browser/engine/slotsBusy.js';
import { HostStrain } from '../src/browser/hygiene/HostStrain.js';
import { callSignal, withCallSignal } from '../src/core/callSignal.js';
import { withDeadline } from '../src/core/deadline.js';
import { HYGIENE_DEFAULTS } from '../src/core/options.js';
import { WaymarkError } from '../src/errors.js';

interface Fake { context: BrowserContext; close(): Promise<void>; open(): Promise<Page> }
/** Browsers that only count: how many run, which were started, in which order. */
function rig(settings: Partial<typeof HYGIENE_DEFAULTS | Record<string, number>> = {}, { closeMs = 5, startMs = 5, useOf }: { closeMs?: number; startMs?: number; useOf?: (key: string) => SlotUse | undefined } = {}) {
  const running = new Set<string>(), started: string[] = [], close = new Map<string, () => void>();
  let most = 0;
  const pool = new EngineLeases<Fake>(() => ({ ...HYGIENE_DEFAULTS, maxConcurrentExternalBrowsers: 2, ...settings }) as typeof HYGIENE_DEFAULTS, 1000, undefined, useOf);
  const launch = (key: string) => async (): Promise<Fake> => {
    assert.ok(!running.has(key), `${key} runs twice in one folder`);
    running.add(key); started.push(key); most = Math.max(most, running.size);
    await sleep(startMs);
    const pages = new Set<Page>(), context = Object.assign(new EventEmitter(), { pages: () => [...pages], browser: () => undefined }) as unknown as BrowserContext;
    return {
      context, close: async () => { await sleep(closeMs); running.delete(key); },
      open: async () => {
        const page = Object.assign(new EventEmitter(), { isClosed: () => !pages.has(page) }) as unknown as Page;
        pages.add(page); (context as unknown as EventEmitter).emit('page', page);
        close.set(key, () => { pages.delete(page); (page as unknown as EventEmitter).emit('close'); });
        return page;
      }
    };
  };
  return { pool, started, running, most: () => most, open: (key: string, options?: OpenOptions) => pool.open(key, launch(key), browser => browser.open(), options), hold: (key: string) => pool.hold(key, launch(key)), close: (key: string) => close.get(key)!() };
}
const busy = (check: (error: WaymarkError) => boolean = () => true) => (error: unknown) => error instanceof WaymarkError && error.code === 'ENGINE_BUSY' && check(error);

test('#223 two browsers, five profiles, two workers that change the profile after every page: 50 pages, no refusal', async () => {
  for (const externalBrowserIdleMs of [0, 8000]) {
    const { pool, open, close, most, started } = rig({ externalBrowserIdleMs });
    let next = 0;
    // The browser of the page before is still closing, or idling, when the next one is asked for.
    const worker = async () => { while (next < 50) { const key = `p${next++ % 5}:edge`; await open(key); await sleep(1); close(key); } };
    await Promise.all([worker(), worker()]);
    assert.equal(most(), 2, 'never more than the limit');
    assert.ok(started.length > 5);
    await pool.closeProfile();
  }
});

test('#223 one profile is stuck: the others take turns on the slot that is left, in the order they came', async () => {
  const { pool, open, close, started } = rig();
  await open('stuck:edge');
  await open('a:edge');
  const turns = ['b:edge', 'c:edge', 'd:edge'].map(key => open(key).then(async () => { await sleep(2); close(key); }));
  // One that is open already does not stand in line for itself.
  await open('stuck:edge');
  await sleep(10);
  assert.deepEqual(started, ['stuck:edge', 'a:edge']);
  close('a:edge');
  await Promise.all(turns);
  assert.deepEqual(started, ['stuck:edge', 'a:edge', 'b:edge', 'c:edge', 'd:edge']);
  await pool.closeProfile();
});

test('#223 a call that is cancelled, runs out of time or lost its task leaves the line, and nothing starts for it later', async () => {
  const { pool, open, close, started } = rig({ maxConcurrentExternalBrowsers: 1 });
  await open('a:edge');
  const cancel = new AbortController(), waits: string[] = [];
  const cancelled = withCallSignal(cancel.signal, () => open('b:edge', { queued: () => { waits.push('in'); return () => waits.push('out'); } }));
  // A second call for the same browser goes on waiting when the first one leaves.
  const both = new AbortController(), first = withCallSignal(both.signal, () => open('c:edge')), second = withCallSignal(new AbortController().signal, () => open('c:edge'));
  const late = withDeadline({ deadlineMs: 150 }, () => open('d:edge'));
  let stopped = false;
  const ended = open('e:edge', { still: () => { if (stopped) throw new WaymarkError('TASK_STOPPED', 'This task ended.'); } });
  cancel.abort(); both.abort();
  await assert.rejects(cancelled, busy(error => error.data.reason === 'caller_gone'));
  await assert.rejects(first, busy(error => error.data.reason === 'caller_gone'));
  assert.deepEqual(waits, ['in', 'out']);
  await assert.rejects(late, busy(error => error.data.reason === 'external_browser_slots' && Number(error.data.waitedMs) < 150), 'it hears who has the browser before its own deadline');
  stopped = true;
  const answer = assert.rejects(ended, { code: 'TASK_STOPPED' });
  close('a:edge');
  await second; await sleep(10); close('c:edge');
  await answer; await sleep(30);
  assert.deepEqual(started, ['a:edge', 'c:edge']);
  await pool.closeProfile();
});

test('#223 the end of the wait names who has the browsers, since when, and when to try again; not to who may not know', async () => {
  const use: Record<string, SlotUse> = { a: { profile: 'a', engine: 'edge', tabs: 2, doing: 'an agent call is running', by: 'Codex, nightly', idleMs: 3000, yours: true } };
  const { pool, open } = rig({ externalBrowserWaitMs: 40 }, { useOf: key => use[key.split(':')[0]] });
  await open('a:edge'); await open('secret:chrome');
  await assert.rejects(open('c:edge'), busy(error => {
    assert.match(error.message, /All 2 external browsers .* a \(edge\): open since .*Z, 2 tabs, an agent call is running, used by Codex, nightly \(you\), last used 3 s ago; a profile you have no access to: open since/);
    assert.doesNotMatch(error.message + JSON.stringify(error.data), /secret/);
    const { holders, retryAfterMs, maxConcurrentExternalBrowsers } = error.data as { holders: Array<{ since: string; profile?: string }>; retryAfterMs: number; maxConcurrentExternalBrowsers: number };
    assert.deepEqual([holders.length, holders[0].profile, retryAfterMs, maxConcurrentExternalBrowsers], [2, 'a', HYGIENE_DEFAULTS.busyRetryAfterMs, 2]);
    assert.ok(Date.now() - Date.parse(holders[0].since) < 10_000);
    // The limit is a setting; a computer that was slow a moment ago has nothing to do with it.
    const strain = new HostStrain({ memoryHardRatio: 0.9, retryAfterMs: 1 });
    void strain.note(20_000);
    assert.equal(strain.explain(error, strain.now() - 100), error);
    return true;
  }));
  await pool.closeProfile();
});

test('#223 two calls that each keep a browser and want another one: both get an answer, and the line is free again', async () => {
  const { pool, open, close, started } = rig({ externalBrowserWaitMs: 60 });
  const holder = async (mine: string, other: string) => { await open(mine); await sleep(5); await open(other); };
  const results = await Promise.allSettled([holder('a:edge', 'c:edge'), holder('b:edge', 'd:edge')]);
  assert.deepEqual(results.map(result => result.status === 'rejected' && (result.reason as WaymarkError).code), ['ENGINE_BUSY', 'ENGINE_BUSY']);
  close('a:edge');
  await open('e:edge');
  assert.deepEqual(started, ['a:edge', 'b:edge', 'e:edge']);
  await pool.closeProfile();
});

test('#223 the launch belongs to who waits for it, not to the call that made room', async () => {
  const { pool, open, close } = rig({ maxConcurrentExternalBrowsers: 1 });
  await open('a:edge');
  let seen: AbortSignal | undefined;
  const mine = new AbortController();
  const opened = withCallSignal(mine.signal, () => pool.open('b:edge', async () => {
    seen = callSignal();
    return { context: Object.assign(new EventEmitter(), { pages: () => [], browser: () => undefined }) as unknown as BrowserContext, close: async () => undefined, open: async () => ({}) as Page };
  }, browser => browser.open()));
  const closer = new AbortController();
  withCallSignal(closer.signal, () => close('a:edge'));
  await opened;
  closer.abort();
  assert.equal(seen?.aborted, false);
  await pool.closeProfile();
});

test('#223 a browser that is taken over runs already and never waits; closing Waymark sends the line home', async () => {
  const { pool, open, hold, started } = rig({ maxConcurrentExternalBrowsers: 1 });
  await open('a:edge');
  const kept = await hold('b:edge');
  assert.ok(kept);
  const waiting = open('c:edge');
  await sleep(5);
  pool.drain(() => new WaymarkError('BROWSER_DEGRADED', 'Waymark is closing.'));
  await assert.rejects(waiting, { code: 'BROWSER_DEGRADED' });
  await pool.closeProfile();
  assert.deepEqual(started, ['a:edge', 'b:edge']);
});
