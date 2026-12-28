import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test, { mock } from 'node:test';
import type { Page } from 'playwright-core';
import { DialogBroker, type DialogTabs } from '../src/browser/dialogs/DialogBroker.js';
import type { DialogAnswer, DialogKind, DialogPlace, DialogRequest, DialogSurface } from '../src/browser/dialogs/dialogTypes.js';
import { loadConfig } from '../src/config.js';

// Issue #161. The broker on its own, on a fake browser context: with a surface as in the desktop app, without one as on
// the Chrome engine. Real windows and native boxes are counted in tests/page_dialogs_electron_e2e.ts.

const flush = async () => { for (let i = 0; i < 12; i++) await new Promise(done => setImmediate(done)); };
const AGENT: DialogPlace = { owner: 'agent', foreground: false };
const OWN: DialogPlace = { owner: 'user', foreground: true };

function setup(place?: DialogPlace) {
  const context = new EventEmitter();
  const page = { context: () => context, url: () => 'https://shop.site.test/cart?token=abc' } as unknown as Page;
  const events: Array<{ pageId?: number; action: string; actor: { agent: string }; detail: Record<string, any> }> = [];
  const config = loadConfig('server', { form: './config/default.json', quiet: true });
  const prompts: Array<{ request: DialogRequest; signal: AbortSignal; reply: (answer?: DialogAnswer) => void }> = [];
  let released = 0;
  const surface: DialogSurface = {
    place: () => place,
    ask: (_id, request, signal) => new Promise(resolve => { signal.addEventListener('abort', () => resolve(undefined)); prompts.push({ request, signal, reply: resolve }); }),
    release: () => { released++; }
  };
  const tabs = {
    config, tabOwnership: new Map(), observedAt: new Map([[1, Date.now()]]), ids: new WeakMap([[page, 1]]), shellIds: new Map(place ? [[1, 71]] : []),
    busyPages: new Set<number>(), waiting: new Set<number>(), takeover: new Set<string>(), tabTakeovers: new Set<number>(), paused: false,
    externalEngines: { has: () => false }, targetIdOf: async () => undefined, ...(place ? { driver: { dialogs: surface } } : {}),
    audit: { record: (event: any) => { events.push(event); return { ...event, timestamp: '2026-01-01T00:00:00.000Z' }; } }
  };
  const broker = new DialogBroker(tabs as unknown as DialogTabs);
  broker.attach(page);
  broker.attach(page);
  /** A dialog the page opens; `answers` collects what DevTools was told. */
  const open = async (kind: DialogKind, message = 'Delete it?', defaultValue = '') => {
    const answers: Array<[boolean, string?]> = [];
    const dialog = {
      page: () => page, type: () => kind, message: () => message, defaultValue: () => defaultValue,
      accept: async (text?: string) => { answers.push(text === undefined ? [true] : [true, text]); }, dismiss: async () => { answers.push([false]); }
    };
    context.emit('dialog', dialog);
    await flush();
    return { dialog, answers };
  };
  return { context, tabs, broker, events, prompts, open, released: () => released };
}

for (const [engine, place] of [['desktop window', AGENT], ['Chrome engine', undefined]] as const) {
  test(`#161: an agent's dialog is answered at once, recorded once and told once (${engine})`, async () => {
    const { open, events, broker, prompts } = setup(place);
    assert.deepEqual((await open('alert', 'Saved')).answers, [[true]]);
    assert.deepEqual((await open('confirm', 'x'.repeat(5000))).answers, [[false]]);
    assert.deepEqual((await open('prompt', 'Name?', 'Ann')).answers, [[false]]);
    assert.equal(prompts.length, 0, 'nobody is asked');
    assert.deepEqual(events.map(e => [e.pageId, e.action, e.detail.type, e.detail.answer, e.detail.by]), [
      [1, 'page.dialog', 'alert', 'accepted', 'policy'], [1, 'page.dialog', 'confirm', 'dismissed', 'policy'], [1, 'page.dialog', 'prompt', 'dismissed', 'policy']]);
    assert.equal(events[1].detail.message.length, 201, 'a long message is cut');
    assert.equal(events[0].detail.origin, 'https://shop.site.test', 'the address keeps no path or query');
    assert.deepEqual(broker.notice(1).dialogs?.map(d => [d.type, d.message.slice(0, 5), d.answer]), [['alert', 'Saved', 'accepted'], ['confirm', 'xxxxx', 'dismissed'], ['prompt', 'Name?', 'dismissed']]);
    assert.deepEqual(broker.notice(1), {}, 'the next result does not repeat it');
  });
}

test('#161: leaving a page is allowed for an agent on the Chrome engine', async () => {
  const { open, events } = setup();
  assert.deepEqual((await open('beforeunload', '')).answers, [[true]]);
  assert.deepEqual(events.map(e => e.detail.answer), ['accepted']);
});

test('#161: a person at their own tab gives the answer; the text they typed is not recorded', async () => {
  const { open, events, prompts } = setup(OWN);
  const { answers } = await open('prompt', 'Your name?', 'Ann');
  assert.deepEqual(answers, [], 'the page waits for the person');
  assert.deepEqual([prompts[0].request.kind, prompts[0].request.message, prompts[0].request.defaultValue, prompts[0].request.origin], ['prompt', 'Your name?', 'Ann', 'shop.site.test']);
  prompts[0].reply({ accept: true, text: 'Beatrix Kiddo' });
  await flush();
  assert.deepEqual(answers, [[true, 'Beatrix Kiddo']]);
  assert.deepEqual([events.length, events[0].detail.by, events[0].detail.answer, events[0].detail.textLength], [1, 'user', 'accepted', 13]);
  assert.ok(!JSON.stringify(events).includes('Beatrix'));
});

test('#161: an agent call does not answer a question the person is looking at', async () => {
  const { open, broker, prompts } = setup(OWN);
  const { answers } = await open('confirm', 'Delete the report?');
  assert.throws(() => broker.enter(1), (error: any) => error.code === 'HUMAN_TAKEOVER' && /Delete the report/.test(error.message));
  assert.deepEqual(answers, []);
  prompts[0].reply({ accept: false });
  await flush();
  assert.deepEqual(answers, [[false]]);
  broker.enter(1);
});

test('#161: nobody is asked on a background tab, or while an agent works on the tab', async () => {
  const back = setup({ owner: 'user', foreground: false });
  assert.deepEqual((await back.open('confirm')).answers, [[false]]);
  const busy = setup(OWN);
  busy.tabs.busyPages.add(1);
  assert.deepEqual((await busy.open('confirm')).answers, [[false]]);
  assert.equal(back.prompts.length + busy.prompts.length, 0);
});

test('#161: on an agent tab the person took up after its agent left, they are asked until the agent is back', async () => {
  const { tabs, open, broker, prompts } = setup({ owner: 'agent', foreground: true });
  tabs.tabOwnership.set(1, { touched: true });
  assert.deepEqual((await open('confirm')).answers, [[false]], 'its agent is still around');
  tabs.observedAt.set(1, Date.now() - 24 * 3600_000);
  const { answers } = await open('confirm');
  assert.equal(prompts.length, 1);
  broker.enter(1);
  await flush();
  assert.deepEqual(answers, [[false]], 'the returning agent is not refused and the page goes on');
});

test('#161: a dialog that closed by itself, or whose tab or connection went, takes its prompt down', async () => {
  for (const end of ['closed', 'forget', 'lost'] as const) {
    const { context, open, broker, events, prompts, released } = setup(OWN);
    const { dialog, answers } = await open('confirm');
    if (end === 'closed') context.emit('dialogclosed', dialog);
    else if (end === 'forget') broker.forget(1);
    else broker.connectionLost();
    await flush();
    assert.ok(prompts[0].signal.aborted, end);
    assert.deepEqual([answers, events.map(e => e.detail.answer)], [[], ['closed']], end);
    assert.equal(released(), end === 'lost' ? 1 : 0);
  }
});

test('#161: a person can silence a page that keeps asking', async () => {
  const { open, prompts } = setup(OWN);
  for (let i = 0; i < 3; i++) { await open('alert', `Again ${i}`); prompts[i].reply({ accept: true, ...(i === 2 ? { mute: true } : {}) }); await flush(); }
  assert.deepEqual(prompts.map(p => p.request.repeated), [false, false, true]);
  assert.deepEqual((await open('confirm')).answers, [[false]]);
  assert.equal(prompts.length, 3);
});

test('#161: a page asking in a loop is slowed down and counted, not written line by line', async t => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  t.after(() => mock.timers.reset());
  const { open, events, broker } = setup(AGENT);
  for (let i = 0; i < 60; i++) assert.equal((await open('confirm', `n ${i}`)).answers.length, 1);
  for (let i = 0; i < 40; i++) {
    const { answers } = await open('confirm', 'loop');
    assert.equal(answers.length, 0, 'held back for a moment');
    mock.timers.tick(250);
    await flush();
    assert.deepEqual(answers, [[false]]);
  }
  assert.equal(events.length, 60);
  mock.timers.tick(60_000);
  assert.deepEqual([events.length, events[60].detail.repeated, events[60].detail.message], [61, 40, 'loop']);
  const { dialogs, dialogsDropped } = broker.notice(1);
  assert.deepEqual([dialogs?.length, dialogsDropped], [5, 55]);
});

test('#161: leaving a page in the desktop window: the agent may, a person is asked, their background tab stays', async () => {
  const { broker, tabs, events } = setup(OWN);
  assert.equal(broker.leaving(71, OWN), 'ask');
  assert.equal(events.length, 0, 'recorded when the person has answered');
  broker.left(71, { accept: true });
  assert.equal(broker.leaving(71, { owner: 'user', foreground: false }), 'stay');
  assert.equal(broker.leaving(71, AGENT), 'leave');
  tabs.busyPages.add(1);
  assert.equal(broker.leaving(71, OWN), 'leave', 'the agent acting on the tab navigates it');
  assert.deepEqual(events.map(e => [e.pageId, e.detail.answer, e.detail.by]), [[1, 'accepted', 'user'], [1, 'dismissed', 'policy'], [1, 'accepted', 'policy'], [1, 'accepted', 'policy']]);
});

test('#161: DevTools hears of an answered question before leaving too; it is closed there and not recorded twice', async () => {
  const { broker, open, events } = setup(OWN);
  broker.leaving(71, OWN);
  assert.deepEqual((await open('beforeunload', '')).answers, [[false]], 'the page was kept');
  broker.left(71, { accept: true });
  assert.deepEqual((await open('beforeunload', '')).answers, [[true]], 'and may now go');
  assert.equal(events.length, 1);
});
