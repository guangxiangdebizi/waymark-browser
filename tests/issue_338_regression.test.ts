// #338: the window is not the program. A start that no person made brings none, closing one that was called puts it away,
// and the windows of all Waymarks of a computer stand under one icon and say which one they are.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import express from 'express';
import { WindowName } from '../src/app/windowName.js';
import { WindowPresence } from '../src/app/windowPresence.js';
import { oneTaskbarIcon, WINDOWS_APP_ID, windowsAppUserModelId, windowsTaskbarDetails } from '../src/app/windowsTaskbar.js';
import { nameInstance } from '../src/core/instances.js';
import { arrangeWindows } from '../src/browser/WindowLayout.js';
import type { ConfirmDecision, ConfirmPort, ConfirmRequest } from '../src/core/safetyTypes.js';
import { attachLifecycleApi } from '../src/http/lifecycleApi.js';
import { PendingConfirmStore } from '../src/tasks/PendingConfirmStore.js';
import { FakeWindow } from './fixtures/fakeWindow.js';
import { removeDir } from './fixtures/removeDir.js';

const folder = () => mkdtempSync(join(tmpdir(), 'wm-338-'));

/** `away`: this system can put a window away without its pages noticing (offDesktop.ts). */
function start(data: string, env: Record<string, string> = {}, away = true) {
  const window = new FakeWindow(), told: string[] = [];
  const presence = new WindowPresence({ window: () => window as never, folder: data, env, ...(away ? { away: window.away } : {}), explain: () => { told.push('explained'); }, focusApp: () => { told.push('app in front'); }, used: () => { told.push('used'); } });
  /** Whether the close went through. */
  const close = () => { let prevented = false; const hidden = presence.close({ preventDefault: () => { prevented = true; } }); assert.equal(hidden, prevented); return !prevented; };
  return { presence, window, told, close };
}
const BY_ITSELF = { WAYMARK_ROLLOUT_BACKGROUND: '1' }, COMES = ['released', 'show', 'moveTop', 'focus'];

test('#338: a start by a person comes in front and ends with its window; one that nobody made shows nothing until it is asked', () => {
  const data = folder();
  try {
    const own = start(data);
    own.presence.begin();
    assert.deepEqual([own.window.did, own.told, own.presence.shown()], [COMES, ['used', 'app in front'], true]);
    assert.equal(own.close(), true, 'closing ends it, as ever');

    const quiet = start(data, BY_ITSELF);
    quiet.presence.begin();
    quiet.presence.begin();
    assert.deepEqual([quiet.window.did, quiet.presence.shown(), quiet.presence.outlivesWindow], [['put away'], false, true], 'once, at the start and when it has something to show');
    quiet.window.did = [];
    quiet.presence.bringForward();
    assert.deepEqual([quiet.window.did, quiet.presence.shown()], [COMES, true]);
    assert.equal(quiet.close(), false, 'what began without a window does not end with it');
    assert.deepEqual([quiet.window.did.at(-1), quiet.told], ['put away', ['used', 'explained']]);
    quiet.presence.bringForward();
    assert.equal(quiet.close(), false);
    assert.deepEqual(quiet.told, ['used', 'explained', 'used'], 'said once');
    quiet.presence.quits();
    assert.equal(quiet.window.did.at(-1), 'released', 'the window that holds it would take it along');
    assert.equal(quiet.close(), true, 'when Waymark ends, its window goes');

    // Waymark is started once more while the first start has made no window yet.
    const made = new FakeWindow();
    let there = false;
    const early = new WindowPresence({ window: () => there ? made as never : undefined, folder: data, env: BY_ITSELF, away: made.away, explain: () => undefined });
    early.bringForward();
    there = true;
    early.begin();
    assert.deepEqual([made.did, early.shown()], [COMES, true]);

    // It is asked for while its page loads: at once, since a window that was minimised by then never says that it is ready.
    const loading = start(data);
    loading.window.minimize();
    loading.presence.bringForward();
    assert.deepEqual([loading.presence.shown(), loading.window.did.slice(1)], [true, ['released', 'restore', 'show', 'moveTop', 'focus']]);
    loading.presence.begin();
    assert.equal(loading.window.did.length, 6, 'and not once more when it is ready');
  } finally { removeDir(data); }
});

test('#338: where a window cannot be put away without its pages noticing, every start has one and closing it ends Waymark', () => {
  const data = folder();
  try {
    for (const env of [BY_ITSELF, { ...BY_ITSELF, WAYMARK_START_WINDOW: 'none' }]) {
      const { presence, window, close } = start(data, env, false);
      presence.begin();
      assert.deepEqual([presence.start, window.did, presence.outlivesWindow], ['behind', ['showInactive'], false]);
      assert.deepEqual(presence.yields(Date.now(), 1), {}, 'and it stays when another one comes');
      assert.equal(close(), true);
    }
    // The data came from a computer where closing puts it away.
    writeFileSync(join(data, 'waymark-window.json'), '{"closing":"hides"}');
    assert.equal(start(data, BY_ITSELF, false).presence.outlivesWindow, false);
  } finally { removeDir(data); }
});

test('#347: the taskbar owner is logically minimised through yield, restore and update', () => {
  const data = folder();
  try {
    const { presence, window } = start(data);
    presence.begin();
    Object.assign(window.away, { minimized: true });
    assert.equal(presence.shown(), false);
    presence.returns();
    const after = start(data, BY_ITSELF);
    after.presence.begin();
    assert.equal(after.window.isMinimized(), true);
    presence.bringForward();
    assert.ok(window.did.includes('released'));
  } finally { removeDir(data); }
});

test('#338: a minimised window comes back, and a full-screen one leaves full screen before it is put away', () => {
  const data = folder();
  try {
    const { presence, window, close } = start(data, BY_ITSELF);
    presence.begin();
    presence.bringForward();
    window.minimize();
    assert.equal(presence.shown(), false);
    presence.bringForward();
    assert.deepEqual(window.did.slice(-5), ['released', 'restore', 'show', 'moveTop', 'focus']);
    window.full = true;
    assert.equal(close(), false);
    assert.deepEqual([window.full, window.did.at(-1)], [false, 'put away']);
    window.destroyed = true;
    presence.bringForward();
    assert.equal(presence.shown(), false);
  } finally { removeDir(data); }
});

test('#338: after a restart the window is as it was, without taking the focus, and closing it does what it did', () => {
  const data = folder();
  try {
    const own = start(data);
    own.presence.begin();
    own.presence.returns();
    const updated = start(data, BY_ITSELF);
    updated.presence.begin();
    assert.deepEqual([updated.window.did, updated.told], [['showInactive'], []]);
    assert.equal(updated.close(), true, 'a person had started it, so it still ends with its window');
    assert.deepEqual(readdirSync(data), [], 'good for one start');

    // Asked to close before its window has come: the one that was about to is there after it, and none where none was.
    start(data).presence.returns();
    assert.equal(start(data, BY_ITSELF).presence.start, 'behind');
    start(data, BY_ITSELF).presence.returns();
    assert.deepEqual(readdirSync(data), []);

    const quiet = start(data, BY_ITSELF);
    quiet.presence.begin();
    quiet.presence.returns();
    assert.deepEqual(readdirSync(data), [], 'no window, none afterwards');
    quiet.presence.bringForward();
    quiet.window.minimize();
    quiet.presence.returns();
    start(data, BY_ITSELF).presence.returns(); // and minimised is what it stays through the next one
    const again = start(data, BY_ITSELF);
    again.presence.begin();
    assert.deepEqual(again.window.did, ['minimize']);
    assert.equal(again.close(), false);

    writeFileSync(join(data, 'waymark-window.json'), '{"clos');
    const damaged = start(data, BY_ITSELF);
    damaged.presence.begin();
    assert.deepEqual([damaged.window.did, damaged.presence.outlivesWindow], [['showInactive'], false]);
    writeFileSync(join(data, 'waymark-window.json'), 'null');
    assert.equal(start(data).presence.start, 'front', 'a person who starts it gets it in front');
    assert.deepEqual(readdirSync(data), []);
  } finally { removeDir(data); }
});

test('#338: a start can say how its window comes', () => {
  const data = folder();
  try {
    assert.equal(start(data, { WAYMARK_START_WINDOW: 'none' }).presence.outlivesWindow, true);
    const behind = start(data, { ...BY_ITSELF, WAYMARK_START_WINDOW: 'behind' });
    behind.presence.begin();
    assert.deepEqual([behind.window.did, behind.presence.outlivesWindow], [['showInactive'], false]);
    assert.equal(start(data, { ...BY_ITSELF, WAYMARK_START_WINDOW: 'front' }).presence.start, 'front', 'chosen in the window of another one');
    assert.equal(start(data, { WAYMARK_START_WINDOW: 'somewhere' }).presence.start, 'front', 'an unknown word is none at all');
  } finally { removeDir(data); }
});

test('#338: only a restart that says so leaves the window for the next start, and only once it really closes', async () => {
  const data = folder(), calls: string[] = [];
  let busy = 1;
  const app = express();
  app.use(express.json());
  attachLifecycleApi(app, {
    config: { browser: { userDataDir: data } } as never, runtime: { busyCount: () => busy, setPaused: () => undefined, audit: { record: () => undefined } } as never,
    challenges: { list: () => [] }, help: { list: () => [] }, runningSchedules: () => 0, quit: () => calls.push('quit'), windowReturns: () => calls.push('returns')
  });
  const server = await new Promise<Server>(done => { const listening = app.listen(0, '127.0.0.1', () => done(listening)); });
  const quit = async (body: object) => (await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/restart/quit`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-waymark-local-settings': '1' }, body: JSON.stringify(body) })).status;
  try {
    assert.equal(await quit({ returns: true }), 409);
    assert.deepEqual(calls, []);
    busy = 0;
    assert.equal(await quit({ returns: true }), 200);
    assert.equal(await quit({}), 200, '`waymark stop` does not start it again');
    await new Promise(done => setTimeout(done, 50));
    assert.deepEqual(calls, ['returns', 'quit', 'quit']);
  } finally { server.closeAllConnections(); server.close(); removeDir(data); }
});

test('#338: the windows of the Waymarks of one computer are one icon on the taskbar, a test run and one with its own icon are not', () => {
  const ownId = 'Waymark.Browser.p9541.0a1b2c3d', base = { ownId, port: 9541, instances: [9525, 9541], installed: false, pinned: ['Chrome', 'Waymark.Browser.p9525.ffffffff'] };
  assert.equal(oneTaskbarIcon(base), true);
  assert.equal(oneTaskbarIcon({ ...base, instances: [9525] }), false, 'a test run');
  assert.equal(oneTaskbarIcon({ ...base, installed: true }), false);
  assert.equal(oneTaskbarIcon({ ...base, pinned: [ownId] }), false, 'a person pinned this one');

  const options = { platform: 'win32' as const, inProcess: true, execPath: 'C:\\waymark\\electron.exe', appRoot: 'C:\\waymark', port: 9541, configPath: 'C:\\instances\\9541\\config.json' };
  assert.equal(windowsTaskbarDetails({ ...options, withOthers: true })!.appId, WINDOWS_APP_ID);
  assert.equal(windowsTaskbarDetails(options)!.appId, windowsAppUserModelId(options));
  assert.match(windowsTaskbarDetails({ ...options, withOthers: true })!.relaunchCommand!, /--waymark-port=9541 .*9541/, 'its own entry still starts this one');
});

test('#338: the title of the window says which Waymark it is, once there are several', () => {
  const home = folder();
  try {
    const instance = (port: number) => { mkdirSync(join(home, 'instances', String(port)), { recursive: true }); writeFileSync(join(home, 'instances', String(port), 'config.json'), '{}'); };
    let now = 0;
    const name = new WindowName(9541, home, () => now), later = () => { now += 5000; return name.text(); };
    assert.equal(name.text(), 'Waymark', 'a test run');
    instance(9541);
    assert.equal(name.text(), 'Waymark', 'the folder is not looked at for every title');
    assert.equal(later(), 'Waymark', 'one alone');
    instance(9525);
    assert.equal(later(), 'Waymark :9541');
    nameInstance(9541, '抖音', home);
    assert.equal(later(), '抖音 · Waymark');
    assert.equal(new WindowName(9600, home).text(), 'Waymark', 'a test run beside them');
  } finally { removeDir(home); }
});

test('#338: arranging the windows leaves no room for one that is not on the desktop', async () => {
  const placed: Array<[number, number]> = [];
  const native = { list: () => [{ id: 1, kind: 'main' as const, focused: false, hidden: true as const }, { id: 2, kind: 'page' as const, focused: false }, { id: 3, kind: 'page' as const, focused: false }],
    workAreas: () => [{ x: 0, y: 0, width: 1200, height: 800 }], place: async (id: number, bounds: { x: number; y: number; width: number; height: number }) => { placed.push([id, bounds.width]); return bounds; }, attach: () => { throw new Error('unused'); } };
  assert.equal((await arrangeWindows([], 'columns', native)).arranged, 2);
  assert.deepEqual(placed, [[2, 600], [3, 600]]);
});

test('#338: a question that was asked while no window was there is in the window that comes, with the time that is left', async () => {
  let there = false, now = 1_000_000;
  const got: Array<{ request: ConfirmRequest; answer(decision: ConfirmDecision['decision']): void; gone(): boolean }> = [];
  const surface: ConfirmPort = { isAvailable: () => there, cancelConfirm: () => undefined, requestConfirm: (request, signal) => new Promise(done => got.push({ request, gone: () => signal!.aborted, answer: decision => done({ requestId: request.requestId, decision, decidedBy: 'pill' }) })) };
  const store = new PendingConfirmStore({ surface: () => surface, now: () => now });
  const ask = (requestId: string) => store.requestConfirm({ requestId, pageId: 1, summary: 'Publish', timeoutMs: 30_000 } as ConfirmRequest);
  const first = ask('a'), second = ask('b');
  store.offer();
  assert.equal(got.length, 0, 'there is no window yet');
  now += 12_000;
  there = true;
  store.offer(); store.offer();
  assert.deepEqual(got.map(({ request }) => [request.requestId, request.timeoutMs]), [['a', 18_000], ['b', 18_000]], 'each once');
  got[0].answer('allow');
  assert.equal((await first).decision, 'allow');
  // The window went: the question is open elsewhere, and in the next window.
  got[1].answer('unavailable');
  await new Promise(done => setImmediate(done));
  assert.equal(store.list().length, 1);
  store.offer();
  assert.equal(got.length, 3);
  store.decide('b', { decision: 'deny', decidedBy: 'console' });
  assert.deepEqual([(await second).decision, got[2].gone()], ['deny', true], 'answered at the console, it goes from the window');
});
