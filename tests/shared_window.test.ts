// #338: the Waymarks of a computer are one window on the desktop. The one that was asked for last has it, at the place
// where the one before had it, and that one works on out of sight.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import express from 'express';
import { InstanceWatch } from '../src/app/instanceWatch.js';
import { placeOn, SharedWindow } from '../src/app/sharedWindow.js';
import { WindowPresence } from '../src/app/windowPresence.js';
import { openInstance, stateOf } from '../src/core/instances.js';
import { attachInstancesApi } from '../src/http/instancesApi.js';
import { attachWindowApi } from '../src/http/windowApi.js';
import { FakeWindow } from './fixtures/fakeWindow.js';
import { freeLoopbackPort } from './fixtures/freePort.js';
import { removeDir } from './fixtures/removeDir.js';

const SCREEN = { x: 0, y: 0, width: 1920, height: 1040 };
const settle = () => new Promise(done => setTimeout(done, 20));

interface One { port: number; window: FakeWindow; presence: WindowPresence; close(): void }
/** Several Waymarks of one computer that reach each other as over their ports. A person starts the ones in `byHand`. */
function computer(ports: number[], { byHand = [] as number[], areas = [SCREEN], unseen = [] as number[] } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'wm-338-')), all = new Map<number, One>();
  const install = (port: number) => { mkdirSync(join(home, 'instances', String(port)), { recursive: true }); writeFileSync(join(home, 'instances', String(port), 'config.json'), '{}'); };
  function make(port: number, manual: boolean): One {
    const window = new FakeWindow(), data = mkdtempSync(join(home, 'data-'));
    const shared = new SharedWindow({ port, home, areas: () => areas, onScreen: async () => !unseen.includes(port), tell: async (to, path, body) => {
      const other = all.get(to);
      if (!other || other.window.destroyed) return undefined;
      if (path === '/api/window/show') { other.presence.bringForward(); return { ok: true, window: true }; }
      const { at, port: from } = body as { at: number; port: number };
      return { ok: true, ...other.presence.yields(at, from) };
    } });
    const presence = new WindowPresence({ window: () => window as never, folder: data, env: manual ? {} : { WAYMARK_ROLLOUT_BACKGROUND: '1' }, away: window.away, shared, explain: () => undefined });
    shared.follow(window as never);
    const close = () => { let stays = false; presence.close({ preventDefault: () => { stays = true; } }); if (!stays) { window.destroyed = true; window.visible = false; } };
    return { port, window, presence, close };
  }
  const run = async (port: number, manual = byHand.includes(port)) => { const one = make(port, manual); all.set(port, one); one.presence.begin(); await settle(); return one; };
  /** The ports whose window a person sees. */
  const seen = () => [...all.values()].filter(({ presence }) => presence.shown()).map(({ port }) => port);
  for (const port of ports) install(port);
  return { home, all, run, seen, install, end: () => removeDir(home) };
}

test('#338: whichever Waymark is asked for has the one window, where the last one had it', async () => {
  const pc = computer([9541, 9563, 9588]);
  try {
    const [one, two, three] = [await pc.run(9541), await pc.run(9563), await pc.run(9588)];
    assert.deepEqual(pc.seen(), [], 'started by themselves they show nothing');
    one.presence.bringForward();
    await settle();
    one.window.setBounds({ x: 300, y: 80, width: 1200, height: 800 });
    await new Promise(done => setTimeout(done, 450));
    two.presence.bringForward();
    await settle();
    assert.deepEqual([pc.seen(), two.window.bounds], [[9563], { x: 300, y: 80, width: 1200, height: 800 }]);
    two.window.maximize();
    await new Promise(done => setTimeout(done, 450));
    three.presence.bringForward();
    await settle();
    assert.deepEqual([pc.seen(), three.window.maximized, three.window.bounds.width], [[9588], true, 1200]);
    three.window.unmaximize();
    await new Promise(done => setTimeout(done, 450));
    two.presence.bringForward();
    await settle();
    assert.deepEqual([pc.seen(), two.window.maximized], [[9563], false]);

    // Its button on the taskbar would be a second one.
    two.window.minimize();
    one.presence.bringForward();
    await settle();
    assert.deepEqual([pc.seen(), two.window.minimized], [[9541], false]);
    one.close();
    await settle();
    assert.deepEqual([pc.seen(), [...pc.all.values()].map(({ window }) => window.destroyed)], [[], [false, false, false]], 'closing the window ends none of them');
  } finally { pc.end(); }
});

test('#338: closing the window ends the Waymark a person started, and the one of theirs that was under it is there again', async () => {
  const pc = computer([9541, 9563, 9588], { byHand: [9541, 9588] });
  try {
    const one = await pc.run(9541), engine = await pc.run(9563);
    assert.deepEqual(pc.seen(), [9541]);
    engine.presence.bringForward();
    await settle();
    const three = await pc.run(9588);
    assert.deepEqual(pc.seen(), [9588]);
    three.close();
    await settle();
    assert.deepEqual([three.window.destroyed, pc.seen()], [true, [9541]], 'not left behind unseen');
    engine.presence.bringForward();
    await settle();
    engine.close();
    await settle();
    assert.deepEqual([engine.window.destroyed, pc.seen()], [false, [9541]]);
    one.close();
    await settle();
    assert.deepEqual([one.window.destroyed, pc.seen()], [true, []], 'nobody is left whom a person started');
  } finally { pc.end(); }
});

test('#338: of several that a person started, each closed window uncovers the one before it', async () => {
  const pc = computer([9541, 9563, 9588], { byHand: [9541, 9563, 9588] });
  try {
    for (const port of [9588, 9541, 9563]) await pc.run(port);
    const order: number[][] = [];
    for (const port of [9563, 9541, 9588]) { order.push(pc.seen()); pc.all.get(port)!.close(); await settle(); }
    assert.deepEqual([order, pc.seen()], [[[9563], [9541], [9588]], []]);
  } finally { pc.end(); }
});

test('#338: two that come at the same moment do not send each other away, and one that starts makes room as well', async () => {
  const pc = computer([9541, 9563], { byHand: [9541, 9563] });
  try {
    const now = Date.now, at = now();
    Date.now = () => at;
    try {
      const [one, two] = [await pc.run(9541), await pc.run(9563)];
      one.presence.bringForward(); two.presence.bringForward();
      one.presence.bringForward(); two.presence.bringForward();
      await settle();
    } finally { Date.now = now; }
    assert.equal(pc.seen().length, 1);
    // While its window is not there yet another one is asked for.
    const late = new FakeWindow(), folder = mkdtempSync(join(pc.home, 'late-'));
    const starting = new WindowPresence({ window: () => late as never, folder, env: {}, away: late.away, shared: new SharedWindow({ port: 9541, home: pc.home, areas: () => [SCREEN], onScreen: async () => true }), explain: () => undefined });
    assert.deepEqual(starting.yields(Date.now(), 9563), { back: 9541 });
    starting.begin();
    assert.deepEqual([late.did, starting.shown()], [['put away'], false]);
  } finally { pc.end(); }
});

test('#338: a Waymark of a test or a trial has no part in the window: it takes no place, keeps none, and nobody makes room for it', async () => {
  const pc = computer([9541], { byHand: [9541, 9700] });
  try {
    const one = await pc.run(9541), trial = await pc.run(9700);
    assert.deepEqual(pc.seen(), [9541, 9700]);
    trial.window.setBounds({ x: 5, y: 5, width: 900, height: 600 });
    await new Promise(done => setTimeout(done, 450));
    assert.equal((JSON.parse(readFileSync(join(pc.home, 'window.json'), 'utf8')) as { x: number }).x, 100);
    one.presence.bringForward();
    await settle();
    assert.deepEqual(pc.seen(), [9541, 9700]);
    const alone = computer([], { byHand: [9700] });
    try { await alone.run(9700); assert.equal(existsSync(join(alone.home, 'window.json')), false); } finally { alone.end(); }
  } finally { pc.end(); }
});

test('#338: a Waymark whose windows nobody can see, as one started over a remote shell, sends no window away', async () => {
  const pc = computer([9541, 9588], { byHand: [9541, 9588], unseen: [9588] });
  try {
    const one = await pc.run(9541), remote = await pc.run(9588);
    assert.deepEqual([one.presence.shown(), one.window.did.includes('put away')], [true, false]);
    remote.window.setBounds({ x: 1, y: 1, width: 900, height: 600 });
    remote.presence.bringForward();
    await settle();
    assert.equal(one.presence.shown(), true);
  } finally { pc.end(); }
});

test('#338: the place is kept as it was, and moves to a screen that is there when its own is gone', () => {
  const kept = { x: 2000, y: 50, width: 1200, height: 800, maximized: false }, second = { x: 1920, y: 0, width: 1920, height: 1040 };
  assert.deepEqual(placeOn([SCREEN, second], kept), kept);
  assert.deepEqual(placeOn([SCREEN], kept), { x: 360, y: 120, width: 1200, height: 800, maximized: false });
  assert.deepEqual(placeOn([{ x: 0, y: 0, width: 1024, height: 700 }], { ...kept, maximized: true }), { x: 0, y: 0, width: 1024, height: 700, maximized: true });
  assert.deepEqual(placeOn([SCREEN], { ...kept, x: -900 }), { ...kept, x: -900 }, 'half beside the screen is where the person put it');
  assert.equal(placeOn([SCREEN], { ...kept, y: 1030 })!.y, 120, 'its title bar was out of reach');
  for (const wrong of [undefined, {}, { ...kept, width: 0 }, { ...kept, x: 'left' as never }, { ...kept, y: Number.NaN }]) assert.equal(placeOn([SCREEN], wrong), undefined);
});

async function serve(attach: (app: express.Express) => void): Promise<{ port: number; server: Server }> {
  const app = express();
  app.use(express.json());
  attach(app);
  const server = await new Promise<Server>(done => { const listening = app.listen(0, '127.0.0.1', () => done(listening)); });
  return { server, port: (server.address() as AddressInfo).port };
}
const post = async (port: number, path: string, body: object, headers: Record<string, string>) => { const answer = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }); return { status: answer.status, body: await answer.json() as Record<string, unknown> }; };
const LOCAL = { 'x-waymark-local-settings': '1' };

test('#338: only a program of this computer shows the window or takes its place, and a server says that it has none', async () => {
  const calls: unknown[] = [], runtime = { audit: { record: () => undefined } } as never;
  const { server, port } = await serve(app => attachWindowApi(app, { host: '127.0.0.1', port: 1 }, { focusWindow: section => { calls.push(['show', section]); }, yieldWindow: (at, from) => { calls.push(['yield', at, from]); return { back: 9541 }; } }, runtime));
  const plain = await serve(app => attachWindowApi(app, { host: '127.0.0.1', port: 1 }, {}, runtime));
  const unseen = await serve(app => attachWindowApi(app, { host: '127.0.0.1', port: 1 }, { focusWindow: () => { calls.push('nobody sees it'); }, onScreen: async () => false }, runtime));
  try {
    assert.deepEqual(await post(port, '/api/window/show', {}, LOCAL), { status: 200, body: { ok: true, window: true } });
    await post(port, '/api/window/show', { section: 'schedules' }, LOCAL);
    assert.deepEqual(await post(port, '/api/window/yield', { at: 5, port: 9563 }, LOCAL), { status: 200, body: { ok: true, back: 9541 } });
    assert.deepEqual(await post(port, '/api/window/yield', { at: 'now' }, LOCAL), { status: 200, body: { ok: true } });
    assert.deepEqual(calls, [['show', undefined], ['show', 'schedules'], ['yield', 5, 9563]]);
    for (const path of ['/api/window/show', '/api/window/yield']) {
      assert.equal((await post(port, path, { at: 5, port: 1 }, {})).status, 403);
      assert.equal((await post(port, path, { at: 5, port: 1 }, { ...LOCAL, origin: 'http://127.0.0.1:9563' })).status, 403, 'not a page either');
    }
    assert.equal(calls.length, 3);
    assert.deepEqual([(await post(plain.port, '/api/window/show', {}, LOCAL)).body, (await post(plain.port, '/api/window/yield', { at: 5, port: 1 }, LOCAL)).body], [{ ok: true, window: false }, { ok: true }]);
    assert.deepEqual([(await post(unseen.port, '/api/window/show', {}, LOCAL)).body, calls.length], [{ ok: true, window: false }, 3], 'nobody could see it');
  } finally { for (const one of [server, plain.server, unseen.server]) { one.closeAllConnections(); one.close(); } }
});

test('another one is started from the folder of any account, also one with letters of another alphabet', { skip: process.platform !== 'win32' }, async () => {
  const home = join(mkdtempSync(join(tmpdir(), 'wm-338-')), 'Jörg 陈星宇 & Co'), port = await freeLoopbackPort(), folder = join(home, 'instances', String(port));
  mkdirSync(folder, { recursive: true });
  // As write_launch_script (cli/src/waymark_browser/instance_files.py) begins one.
  writeFileSync(join(folder, 'launch.cmd'), ['@echo off', 'setlocal DisableDelayedExpansion', 'chcp 65001 >nul', `cd /d "${folder}"`, `echo started> "${join(folder, 'startup.log')}"`, ''].join('\r\n'));
  try {
    assert.equal(await openInstance(port, undefined, home), 'starting');
    for (let left = 100; left && !existsSync(join(folder, 'startup.log')); left--) await new Promise(done => setTimeout(done, 100));
    assert.match(readFileSync(join(folder, 'startup.log'), 'utf8'), /started/);
  } finally { await removeDir(join(home, '..')); }
});

test('#475: opening one that an updater has closed starts nothing: the release from before would take the data it is copying', { skip: process.platform !== 'win32' }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'wm-475-')), port = await freeLoopbackPort(), folder = join(home, 'instances', String(port)), started: string[] = [];
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'launch.cmd'), '');
  const open = () => openInstance(port, undefined, home, at => { started.push(at); });
  const code = 'import sys\nfrom pathlib import Path\nsys.path.insert(0, "cli/src")\nfrom waymark_browser import instance_files\nwith instance_files.switching(Path(sys.argv[1])):\n    print("held", flush=True)\n    sys.stdin.read()';
  const updater = spawn(process.env.WAYMARK_PYTHON || 'python', ['-c', code, folder], { stdio: ['pipe', 'pipe', 'inherit'] }), ended = once(updater, 'exit');
  try {
    await once(updater.stdout, 'data');
    assert.deepEqual([await open(), (await stateOf(port, home)).state, started], ['updating', 'updating', []]);
    updater.stdin.end();
    await ended;
    assert.deepEqual([(await stateOf(port, home)).state, await open(), started], ['stopped', 'starting', [folder]], 'its lock file stays and says nothing any more');
  } finally { updater.kill(); await removeDir(home); }
});

test('#475: the window waits for an update as long as it takes, and only then for the start', async () => {
  const page = { WaymarkI18n: { t: (text: string) => text, th: (text: string) => text }, AgentLabels: { esc: String } } as Record<string, any>;
  let now = 0;
  runInNewContext(readFileSync('src/app/shell/instance-rows.js', 'utf8'), { window: page, Date: { now: () => now }, setTimeout: (next: () => void, ms: number) => { now += ms; setImmediate(next); } });
  const run = async (states: string[], answers: string[]) => {
    const said: string[] = [], asked = [...answers];
    await page.WaymarkInstanceRows.show({ port: 7 }, { open: async () => asked.shift(), list: async () => [{ port: 7, state: states.length > 1 ? states.shift() : states[0] }], say: (text: string) => { said.push(text); }, visit: () => { said.push('visit'); } });
    return { said, left: asked.length, seconds: Math.round(now / 1000) };
  };
  const long = await run([...Array(200).fill('updating'), 'running'], ['updating', 'shown']);
  assert.deepEqual([long.said, long.left, long.seconds > 290], [['“{0}”正在更新，更新完就打开…', ''], 0, true]);
  assert.deepEqual((await run(['updating', 'stopped', 'running'], ['updating', 'starting', 'shown'])).said, ['“{0}”正在更新，更新完就打开…', '正在启动“{0}”…', ''], 'the updater left it down: it is started');
  assert.deepEqual((await run(['stopped'], ['starting'])).said, ['正在启动“{0}”…', '“{0}”没有启动成功。']);
});

test('#338: opening another one: its window comes, one that does not run is started, one without a window is left to its console', async () => {
  const home = mkdtempSync(join(tmpdir(), 'wm-338-')), started: string[] = [], asked: unknown[] = [];
  const health = { ok: true, access: 'legacy-loopback', version: '0.39.0' };
  const other = (window: boolean | undefined, state = health) => serve(app => {
    app.get('/health', (_q, r) => { r.json(state); });
    app.get('/api/instances/counts', (_q, r) => { r.json({ waiting: 0, running: 0 }); });
    if (window !== undefined) app.post('/api/window/show', (q, r) => { asked.push(q.body); r.json({ ok: true, window }); });
  });
  const [desktop, plain, older, busy] = [await other(true), await other(false), await other(undefined), await other(true, { ...health, ok: false })];
  const foreign = createServer((_q, r) => r.end('{}')); // another program took the port
  await new Promise<void>(done => foreign.listen(0, '127.0.0.1', done));
  const open = (port: number, section?: string) => openInstance(port, section, home, folder => { started.push(folder); });
  try {
    assert.deepEqual([await open(desktop.port), await open(desktop.port, 'schedules'), await open(plain.port), await open(older.port), await open(busy.port)], ['shown', 'shown', 'console', 'console', 'starting']);
    assert.deepEqual(asked, [{}, { section: 'schedules' }, {}]);
    const dead = await freeLoopbackPort(), folder = join(home, 'instances', String(dead));
    assert.equal(await open(dead), 'missing');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'launch.cmd'), '');
    assert.equal(await open(dead), process.platform === 'win32' ? 'starting' : 'missing');
    assert.deepEqual(started, process.platform === 'win32' ? [folder] : []);
    assert.equal(await open((foreign.address() as AddressInfo).port), 'missing');

    // Over HTTP: only from the window, only one of this computer, and written down.
    const audit: Array<{ action: string; detail: object }> = [];
    let shown = true;
    const self = await serve(app => attachInstancesApi(app, { audit: { record: (event: never) => { audit.push(event); } } as never, port: q => q.socket.localPort!, counted: { tasks: { active: () => [] }, help: { list: () => [] }, plans: () => [], requests: () => [] }, home, shown: () => shown }));
    try {
      const path = (port: number) => `/api/instances/${port}/open`, inside = { 'x-waymark-window': '1' };
      for (const port of [self.port, desktop.port]) { mkdirSync(join(home, 'instances', String(port)), { recursive: true }); writeFileSync(join(home, 'instances', String(port), 'config.json'), '{}'); }
      assert.equal((await post(self.port, path(desktop.port), {}, {})).status, 403, 'a phone would not see it come');
      assert.equal((await post(self.port, path(older.port), {}, inside)).status, 404);
      assert.deepEqual(await post(self.port, path(desktop.port), {}, inside), { status: 200, body: { port: desktop.port, opened: 'shown' } });
      assert.deepEqual(audit.map(({ action, detail }) => [action, detail]), [['window.instance', { port: desktop.port, opened: 'shown' }]]);
      const list = async (headers: Record<string, string>) => await (await fetch(`http://127.0.0.1:${self.port}/api/instances`, { headers })).json() as { items?: unknown[]; window?: boolean; away?: boolean };
      assert.deepEqual([(await list(inside)).window, (await list({})).window], [true, undefined]);
      shown = false;
      assert.deepEqual(await list(inside), { away: true });
      assert.equal((await list({})).items!.length, 3, 'a phone still sees them');
    } finally { self.server.closeAllConnections(); self.server.close(); }
  } finally {
    for (const server of [desktop.server, plain.server, older.server, busy.server, foreign]) { server.closeAllConnections(); server.close(); }
    removeDir(home);
  }
});

test('#338: a window that is away asks nobody about the others; once it is there it says what it finds, and only what is new', async () => {
  let shown = false, asked = 0;
  const sent: unknown[][] = [], items = [{ port: 1, self: true }, { port: 2, waiting: 1 }];
  const watch = new InstanceWatch({ shown: () => shown, list: async () => { asked++; return { items }; }, send: found => { sent.push(found); } });
  try {
    await watch.look();
    assert.deepEqual([asked, sent], [0, []]);
    shown = true;
    await watch.look();
    await watch.look();
    assert.deepEqual([asked, sent.length], [2, 1]);
    await watch.look(true);
    assert.equal(sent.length, 2, 'the page was loaded anew');
  } finally { watch.stop(); }
  const failing = new InstanceWatch({ shown: () => true, list: async () => { throw new Error('starting'); }, send: () => { throw new Error('nothing to say'); } });
  await failing.look();
  failing.stop();
});
