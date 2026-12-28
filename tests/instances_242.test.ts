import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { InstanceRow } from '../src/core/instances.js';
import { instanceNames, instancePorts, lookAt, nameInstance } from '../src/core/instances.js';
import { countsOf } from '../src/http/instancesApi.js';
import { accessServer } from './fixtures/accessServer.js';
import { freeLoopbackPort } from './fixtures/freePort.js';
import { removeDir } from './fixtures/removeDir.js';

// #242, step 1: the instances of this computer know of each other's state and of two numbers, and of nothing else.
const CONSOLE = { 'x-waymark-local-settings': 'console' };

test('#242 two instances on one computer: name, state and number waiting, no name, address or title; stopped is seen and not started', async () => {
  const home = mkdtempSync(join(tmpdir(), 'wm-242-')), before = process.env.WAYMARK_HOME;
  const [one, two] = [await accessServer(), await accessServer({ hooks: { humanHelp: () => undefined } })];
  let open = true;
  const ports = [one, two].map(({ base }) => Number(new URL(base).port));
  process.env.WAYMARK_HOME = home;
  try {
    const list = async (from: typeof one): Promise<InstanceRow[]> => (await from.send('/api/instances', { headers: CONSOLE })).body.items;
    assert.deepEqual((await list(one)).map(({ port, self, state }) => [port, self, state]), [[ports[0], true, 'running']], 'alone it knows of itself');

    // As scripts/upgrade_windows.py leaves them, and one that does not run.
    const dead = await freeLoopbackPort();
    for (const port of [...ports, dead]) { mkdirSync(join(home, 'instances', String(port)), { recursive: true }); writeFileSync(join(home, 'instances', String(port), 'config.json'), '{}'); }
    mkdirSync(join(home, 'instances', 'notes'));
    const named = await one.send(`/api/instances/${ports[1]}`, { headers: CONSOLE, body: { name: '  Work \n desk ' } });
    assert.deepEqual(named.body, { port: ports[1], name: 'Work desk' });

    // Something with a name, an address and a title happens in the other one, and one thing there waits for the person.
    await two.send('/api/profiles', { headers: CONSOLE, body: { name: 'secret-shop' } });
    const { value: tab } = await two.call(undefined, 'tabs', { action: 'new', url: 'https://very-private.test/orders' });
    const asked = await two.call(undefined, 'request_human_help', { kind: 'other', reason: 'Sign in to very-private.test', page: tab.id });
    assert.equal(asked.error, false, JSON.stringify(asked.value));
    const raw = await one.send('/api/instances', { headers: CONSOLE }), rows = Object.fromEntries((raw.body.items as InstanceRow[]).map(row => [row.port, row]));
    assert.deepEqual([rows[ports[1]].name, rows[ports[1]].state, rows[ports[1]].waiting, rows[ports[1]].running], ['Work desk', 'running', 1, 1]);
    assert.deepEqual(Object.keys(rows[ports[1]]).sort(), ['name', 'port', 'running', 'state', 'version', 'waiting']);
    assert.doesNotMatch(raw.text, /secret-shop|very-private|orders|Sign in/);
    assert.deepEqual(Object.keys((await two.send('/api/instances/counts')).body).sort(), ['running', 'waiting']);
    assert.deepEqual([rows[dead].state, rows[dead].waiting], ['stopped', undefined]);
    assert.equal((await list(two)).find(({ self }) => self)!.name, 'Work desk', 'a name counts for all consoles of this computer');

    // An access policy: the other one is not read without its right.
    assert.equal((await two.send('/api/access', { headers: CONSOLE, body: { mode: 'token' } })).status, 200);
    const locked = (await list(one)).find(({ port }) => port === ports[1])!;
    assert.deepEqual([locked.state, locked.waiting, locked.running], ['locked', undefined, undefined]);
    assert.equal((await two.send('/api/instances')).status, 401);

    const reached = await one.send(`/api/instances/${dead + 1}`, { headers: CONSOLE, body: { name: 'x' } });
    assert.equal(reached.status, 404, 'only what is known can be named');
    open = false;
    await two.close();
    process.env.WAYMARK_HOME = home; // closing a server of the fixture puts back what was there before it
    const from = Date.now(), gone = (await list(one)).find(({ port }) => port === ports[1])!;
    assert.deepEqual([gone.state, gone.name], ['stopped', 'Work desk']);
    assert.ok(Date.now() - from < 5000);
    assert.equal(existsSync(join(home, 'app.json')), false);
  } finally {
    if (open) await two.close();
    await one.close();
    if (before === undefined) delete process.env.WAYMARK_HOME; else process.env.WAYMARK_HOME = before;
    removeDir(home);
  }
});

test('#367 the one `waymark start` ran is in the list for as long as it runs, and one with a folder or a name also when it is stopped', async () => {
  const home = mkdtempSync(join(tmpdir(), 'wm-367-')), before = process.env.WAYMARK_HOME, one = await accessServer(), two = await accessServer();
  const [self, started] = [one, two].map(({ base }) => Number(new URL(base).port)), [folder, name] = [await freeLoopbackPort(), await freeLoopbackPort()];
  let open = true;
  process.env.WAYMARK_HOME = home;
  try {
    for (const port of [self, folder]) { mkdirSync(join(home, 'instances', String(port)), { recursive: true }); writeFileSync(join(home, 'instances', String(port), 'launch.cmd'), ''); }
    nameInstance(name, 'Shop', home);
    // Written by `waymark start` and taken away by `waymark stop`, which nobody ran.
    writeFileSync(join(home, 'app.json'), JSON.stringify({ pid: 1, url: `http://127.0.0.1:${started}` }));
    const list = async () => Object.fromEntries(((await one.send('/api/instances', { headers: CONSOLE })).body.items as InstanceRow[]).map(({ port, state }) => [port, state]));
    const stay = { [self]: 'running', [folder]: 'stopped', [name]: 'stopped' };
    assert.deepEqual(await list(), { ...stay, [started]: 'running' });
    open = false;
    await two.close();
    process.env.WAYMARK_HOME = home; // closing a server of the fixture puts back what was there before it
    assert.deepEqual(await list(), stay);
    assert.ok(instancePorts(home).includes(started), 'started again there, it is one of them');
  } finally {
    if (open) await two.close();
    await one.close();
    if (before === undefined) delete process.env.WAYMARK_HOME; else process.env.WAYMARK_HOME = before;
    removeDir(home);
  }
});

test('#242 a Waymark that is not among the instances of this computer, as one of a test, asks none of them', async () => {
  const asked: string[] = [], other = createServer((req, res) => { asked.push(req.url!); res.end('{}'); });
  await new Promise<void>(done => other.listen(0, '127.0.0.1', done));
  const real = (other.address() as AddressInfo).port, s = await accessServer(), self = Number(new URL(s.base).port);
  try {
    mkdirSync(join(s.home, 'instances', String(real)), { recursive: true });
    writeFileSync(join(s.home, 'instances', String(real), 'config.json'), '{}');
    const list = async () => ((await s.send('/api/instances', { headers: CONSOLE })).body.items as InstanceRow[]).map(({ port }) => port);
    assert.deepEqual([await list(), asked], [[self], []]);
    assert.equal((await s.send(`/api/instances/${real}`, { headers: CONSOLE, body: { name: 'x' } })).status, 404);
    // Given a name, it is one of them.
    assert.equal((await s.send(`/api/instances/${self}`, { headers: CONSOLE, body: { name: 'By hand' } })).status, 200);
    assert.deepEqual([(await list()).sort(), asked], [[self, real].sort(), ['/health']]);
  } finally { await s.close(); other.closeAllConnections(); other.close(); }
});

test('#242 what the others say is not trusted: another program, a silent port, an older release, more than was asked for', async () => {
  let answer: (path: string) => { status?: number; body?: unknown; hang?: true } = () => ({});
  const seen: Array<Record<string, unknown>> = [];
  const server = createServer((req, res) => { seen.push({ ...req.headers }); const { status = 200, body, hang } = answer(req.url!); if (!hang) { res.writeHead(status, { 'content-type': 'application/json', location: 'http://127.0.0.1:1/' }); res.end(JSON.stringify(body ?? {})); } });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  try {
    assert.deepEqual(await lookAt(port), { state: 'stopped' }, 'another program has the port');
    answer = path => path === '/health' ? { body: { ok: true, access: 'legacy-loopback', version: '0.36.0', account: 'me' } } : { status: 404 };
    assert.deepEqual(await lookAt(port), { state: 'running', version: '0.36.0' });
    answer = path => path === '/health' ? { body: { ok: true, access: 'legacy-loopback', version: '<b>x</b>' } } : { body: { waiting: 2.5, running: '7', titles: ['private'] } };
    assert.deepEqual(await lookAt(port), { state: 'running', waiting: 2, running: 0 });
    answer = () => ({ status: 503, body: { ok: false, starting: true, access: 'token', version: '0.37.0' } });
    assert.deepEqual(await lookAt(port), { state: 'starting', version: '0.37.0' });
    answer = () => ({ status: 302 });
    assert.deepEqual(await lookAt(port), { state: 'stopped' }, 'nobody is followed anywhere');
    answer = () => ({ hang: true });
    const from = Date.now();
    assert.deepEqual(await lookAt(port), { state: 'silent' });
    assert.ok(Date.now() - from < 4000);
    assert.ok(seen.every(headers => !headers.authorization && !headers.cookie), 'no token of either goes along');
  } finally { server.closeAllConnections(); server.close(); }
});

test('#242 names and ports: broken files, foreign folders and `waymark start`; the number is the one at Home', () => {
  const home = mkdtempSync(join(tmpdir(), 'wm-242-'));
  try {
    assert.deepEqual([instancePorts(join(home, 'none')), instanceNames(join(home, 'none'))], [[], {}]);
    writeFileSync(join(home, 'instance-names.json'), '{broken');
    writeFileSync(join(home, 'app.json'), JSON.stringify({ pid: 1, url: 'http://127.0.0.1:9510' }));
    for (const name of ['9570', '99999', 'x9', '9580']) mkdirSync(join(home, 'instances', name), { recursive: true });
    for (const name of ['9570', '99999']) writeFileSync(join(home, 'instances', name, 'launch.cmd'), '');
    assert.deepEqual(instancePorts(home), [9510, 9570]);
    nameInstance(9600, 'Shop', home);
    nameInstance(9570, 'x'.repeat(90), home);
    assert.deepEqual([instancePorts(home), instanceNames(home)[9570].length], [[9510, 9570, 9600], 40]);
    nameInstance(9600, ' ', home);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(home, 'instance-names.json'), 'utf8'))), ['9570']);
  } finally { removeDir(home); }
  const plan = (last: object, more = {}) => ({ enabled: true, last, ...more });
  assert.deepEqual(countsOf({
    tasks: { active: () => [{ status: 'working' }, { status: 'waiting_human' }] as never }, help: { list: () => [{ status: 'pending' }, { status: 'claimed' }, { status: 'resolved' }] as never },
    plans: () => [plan({ status: 'failed' }), plan({ status: 'interrupted' }), plan({ status: 'interrupted', code: 'STOPPED' }), plan({ status: 'failed' }, { seen: true }), plan({ status: 'failed' }, { enabled: false }), plan({ status: 'succeeded' }), { enabled: true }],
    requests: () => [{ status: 'pending' }, { status: 'declined' }]
  }), { waiting: 5, running: 2 });
});
