import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { Page } from 'playwright-core';
import { InputLanes } from '../src/browser/InputMutex.js';
import { emulatesFocus } from '../src/browser/input/focusEmulation.js';
import { inputTurn, type InputTabs } from '../src/browser/input/inputTurn.js';
import { meters, newMeter } from '../src/browser/session/inputMeter.js';

const hold = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** A page as a tab in another browser: what it was asked over DevTools, and how often it was brought to the front. */
function fakePage(answer: () => Promise<unknown> = async () => ({})) {
  const sessions: Array<EventEmitter & { detached: boolean; sent: string[] }> = [];
  const seen = { fronts: 0, sessions };
  const page = {
    bringToFront: async () => { seen.fronts++; },
    context: () => ({
      newCDPSession: async () => {
        const session = Object.assign(new EventEmitter(), {
          detached: false, sent: [] as string[],
          send: async (method: string) => { session.sent.push(method); return await answer(); },
          detach: async () => { session.detached = true; session.emit('close'); }
        });
        sessions.push(session);
        return session;
      }
    })
  };
  return { page: page as unknown as Page, seen };
}
const firefoxPage = () => {
  const made = fakePage(), refuse = async () => { throw new Error('CDP session is only available in Chromium'); };
  Object.assign(made.page, { context: () => ({ newCDPSession: refuse }) });
  return made;
};
const tabs = (extra: Partial<InputTabs> = {}): InputTabs => ({ inputLanes: new InputLanes(), externalEngines: { has: () => true }, clipboard: { manifest: { id: 'action.clipboard.virtual' } }, ...extra });

test('focus emulation: a page is asked once, and its session is kept', async () => {
  const { page, seen } = fakePage();
  assert.deepEqual(await Promise.all([emulatesFocus(page), emulatesFocus(page)]), [true, true]);
  assert.equal(await emulatesFocus(page), true);
  assert.equal(seen.sessions.length, 1);
  assert.deepEqual(seen.sessions[0].sent, ['Emulation.setFocusEmulationEnabled']);
  assert.equal(seen.sessions[0].detached, false, 'detaching it would turn the emulation off for the page');
});

test('focus emulation: it is turned on again when its session ended, and on a page that was made anew', async () => {
  const { page, seen } = fakePage();
  await emulatesFocus(page);
  seen.sessions[0].emit('close');
  assert.equal(await emulatesFocus(page), true);
  assert.equal(seen.sessions.length, 2);
  const rebuilt = fakePage();
  assert.equal(await emulatesFocus(rebuilt.page), true);
  assert.equal(rebuilt.seen.sessions.length, 1);
});

test('focus emulation: a refusal is remembered and leaves no session behind; it is asked again after a while', async t => {
  let works = false;
  const { page, seen } = fakePage(async () => { if (!works) throw new Error("'Emulation.setFocusEmulationEnabled' wasn't found"); });
  assert.equal(await emulatesFocus(page), false);
  assert.equal(await emulatesFocus(page), false);
  assert.equal(seen.sessions.length, 1, 'not asked before every act');
  assert.equal(seen.sessions[0].detached, true);
  works = true;
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 31_000);
  assert.equal(await emulatesFocus(page), true);
});

test('focus emulation: a page that answers late goes the shared way until it has answered', async () => {
  let answer!: () => void;
  const { page, seen } = fakePage(() => new Promise<void>(resolve => { answer = resolve; }));
  assert.equal(await emulatesFocus(page, 20), false);
  answer();
  assert.equal(await emulatesFocus(page, 20), true);
  assert.equal(seen.sessions.length, 1, 'the first request counted');
});

test('input turn: pages with focus emulation act at once and stay in the background, others take turns in front', async () => {
  for (const [make, atOnce, fronts] of [[fakePage, 4, 0], [firefoxPage, 1, 1], [() => fakePage(async () => { throw new Error('refused'); }), 1, 1]] as const) {
    const s = tabs(), pages = [1, 2, 3, 4].map(() => make());
    let running = 0, peak = 0;
    await Promise.all(pages.map(({ page }, i) => inputTurn(s, page, { page: i + 1, kind: 'fill' }, async takeFocus => {
      await takeFocus();
      peak = Math.max(peak, ++running);
      await hold(20);
      running--;
      return {};
    })));
    assert.equal(peak, atOnce);
    assert.deepEqual(pages.map(({ seen }) => seen.fronts), [fronts, fronts, fronts, fronts]);
  }
});

test('input turn: a page without focus emulation does not hold up the ones that have it', async () => {
  const s = tabs(), log: string[] = [];
  const act = (page: Page, id: number, ms: number, name: string) => inputTurn(s, page, { page: id, kind: 'type' }, async () => { await hold(ms); log.push(name); return {}; });
  await Promise.all([act(firefoxPage().page, 1, 80, 'firefox'), act(fakePage().page, 2, 10, 'chrome')]);
  assert.deepEqual(log, ['chrome', 'firefox']);
});

test("input turn: the desktop window's own tabs are neither asked for focus emulation nor given the focus", async () => {
  const { page, seen } = fakePage(), s = tabs({ driver: {}, externalEngines: { has: () => false } });
  await inputTurn(s, page, { page: 1, kind: 'click' }, async takeFocus => { await takeFocus(); return {}; });
  assert.deepEqual([seen.sessions.length, seen.fronts], [0, 0]);
});

test('input turn: the reply and the ledger name the lanes and the wait, and say nothing when there was none', async () => {
  const s = tabs({ clipboard: { manifest: { id: 'action.clipboard.system' } } });
  const run = async (id: number, kind: string, ms: number) => {
    const meter = newMeter();
    const reply = await meters.run(meter, () => inputTurn(s, fakePage().page, { page: id, kind, ref: 'e1' }, async () => { await hold(ms); return { scrolled: undefined }; }));
    return { reply, lock: (meter as { lock?: unknown }).lock as { lanes: string; waitedMs?: { clipboard?: number } } | undefined };
  };
  const [alone, first, second] = await Promise.all([run(1, 'click', 10), run(2, 'copy', 40), run(3, 'paste', 1)]);
  assert.deepEqual([alone.reply, alone.lock], [{ scrolled: undefined }, undefined]);
  assert.deepEqual([first.reply, first.lock], [{ scrolled: undefined }, { lanes: 'tab+clipboard' }]);
  assert.equal(second.lock!.lanes, 'tab+clipboard');
  assert.ok(second.lock!.waitedMs!.clipboard! >= 30);
  assert.deepEqual(second.reply.inputLock, second.lock);
});

test('input turn: an act that fails says in the ledger what it had waited for', async () => {
  const s = tabs(), { page } = fakePage(), meter = newMeter();
  const first = inputTurn(s, page, { page: 1, kind: 'fill' }, async () => { await hold(30); return {}; });
  await assert.rejects(meters.run(meter, () => inputTurn(s, page, { page: 1, kind: 'click' }, async () => { throw new Error('stale ref'); })), /stale ref/);
  await first;
  assert.ok((meter as unknown as { lock: { waitedMs: { tab: number } } }).lock.waitedMs.tab > 0);
});
