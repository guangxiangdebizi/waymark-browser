import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import electron from 'electron';
import { chromium, type Browser } from 'playwright-core';
import { desktopEnv } from '../src/app/desktopEnv.js';

async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as { port: number }).port;
}
const directory = mkdtempSync(join(tmpdir(), 'wm-host-login-'));
const fixture = createServer((_req, res) => res.end('<!doctype html><button onclick="this.innerText=123">Continue</button>'));
const site = 'http://127.0.0.1:' + await listen(fixture);
const probe = createServer(), port = await listen(probe);
await new Promise<void>(resolve => probe.close(() => resolve()));
const base = 'http://127.0.0.1:' + port;
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const profile = join(directory, 'profile'), config = join(directory, 'config.json');
writeFileSync(config, JSON.stringify({
  server: { port }, settingsFile: join(directory, 'settings.json'), browser: { userDataDir: profile },
  audit: { directory: join(directory, 'audit') }, network: { checkEgress: false },
  taskDirectory: join(directory, 'tasks'), challenge: { ocrPrewarm: 'off' }, proxy: { default: 'direct' }
}));
const child = spawn(electron as unknown as string, [resolve('dist/app/electron-main.js')], {
  stdio: 'ignore', windowsHide: true, env: desktopEnv({
    WAYMARK_PORT: String(port), WAYMARK_CONFIG: config, WAYMARK_INPROCESS: '1',
    WAYMARK_HANDBACK_PUBLIC_KEY: publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  })
});
let browser: Browser | undefined, serial = 0;
async function post(path: string, body: object, headers = {}) {
  return fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
}
async function mcp(name: string, args: object) {
  const response = await post('/mcp', { jsonrpc: '2.0', id: ++serial, method: 'tools/call', params: { name, arguments: args } },
    { accept: 'application/json, text/event-stream', 'x-waymark-client': 'cli/0.9-test', 'x-waymark-session': 'host-login-test' });
  const data = (await response.text()).split('\n').find(line => line.startsWith('data:'));
  assert(data);
  const output = JSON.parse(data.slice(5)).result;
  const text = output.content[0].text;
  const result = JSON.parse(text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n[END_UNTRUSTED')));
  if (output.isError) throw new Error(result.error);
  return result;
}
function envelope(claim: object) {
  const payload = Buffer.from(JSON.stringify({ issuedAt: Date.now(), ...claim })).toString('base64url');
  const signature = sign(null, Buffer.from('waymark.host-login.v1.' + payload), privateKey).toString('base64url');
  return { payload, signature };
}
const endpoint = '/api/host-login';
async function send(claim: object, expected = 200) {
  const response = await post(endpoint, envelope(claim));
  assert.equal(response.status, expected);
  if (expected === 200) return response.json();
}
const handle = () => randomBytes(32).toString('hex');
try {
  const deadline = Date.now() + 90000;
  while (!await fetch(base + '/health').then(r => r.ok, () => false)) {
    if (Date.now() > deadline || child.exitCode !== null) throw new Error('Desktop failed to start');
    await sleep(200);
  }
  const debug = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split(/\r?\n/)[0];
  browser = await chromium.connectOverCDP('http://127.0.0.1:' + debug);
  const shell = browser.contexts()[0].pages().find(p => p.url().includes('agent-shell=1'))!;
  const { instance } = await fetch(base + endpoint).then(r => r.json());
  const tab = await mcp('tabs', { action: 'new', url: site });
  const page = tab.id;
  await mcp('tabs', { action: 'active', page });
  const original = { instance, task: tab.taskId, page, owner: handle(), conversation: handle(), flow: randomUUID() };
  const open = { ...original, op: 'open' };
  const waiting = (id: string, timeoutMs = 0) => mcp('await_human_help', { id, timeoutMs });
  const done = (id: string, cmd: string) => shell.locator('[data-help-cmd="' + cmd + '"][data-help="' + id + '"]:visible').first();
  assert.equal((await post(endpoint, open)).status, 403);
  const signed = envelope(open);
  assert.equal((await post(endpoint, { ...signed, payload: signed.payload + 'A' })).status, 403);
  await send({ ...open, kind: 'approval' }, 403);
  await send({ ...open, issuedAt: Date.now() - 90000 }, 403);
  const [one, two] = await Promise.all([send(open), send(open)]);
  assert.equal(one.request, two.request);
  const request = one.request;
  const complete = { ...original, request, op: 'return', event: handle(), intent: 'owner-explicit-handback' };
  for (const mismatch of [{ owner: handle() }, { conversation: handle() }, { task: 'eeeeeeee' }, { request: randomUUID() },
    { page: 4567 }, { instance: randomUUID() }, { flow: randomUUID() }]) await send({ ...complete, ...mismatch }, 409);
  await send({ ...complete, intent: 'quoted' }, 403);
  assert.equal((await post('/api/human-help/' + request + '/resolve', {})).status, 403);
  await done(request, 'claim').click();
  assert.equal((await waiting(request, 25)).status, 'pending');
  const wake = waiting(request, 8000);
  const [response, duplicate] = await Promise.all([send(complete), send(complete)]);
  assert.deepEqual(response, duplicate);
  assert.equal(response.ready, false);
  const returned = await wake;
  assert.equal(returned.status, 'resolved');
  assert.equal(returned.accountCheck, 'required');
  assert(![original.owner, original.conversation, complete.event, response.receipt].some(x => JSON.stringify(returned).includes(x)));
  await done(request, 'resolve').waitFor({ state: 'hidden' });
  const verify = { ...original, op: 'verify', request, receipt: response.receipt, read: 'fresh', account: 'expected', signedIn: true };
  await send({ ...verify, account: 'wrong' }, 403);
  await send({ ...verify, signedIn: false }, 403);
  await send({ ...verify, receipt: randomUUID() }, 409);
  const snapshot = await mcp('snapshot', { page });
  const ref = (Object.values(snapshot.refs) as { ref: string; name: string }[]).find(item => item.name === 'Continue')!.ref;
  const click = () => mcp('act', { kind: 'click', ref, page });
  await assert.rejects(click(), /host must re-check/);
  assert.equal((await send(verify)).ready, true);
  assert.equal((await send(verify)).ready, true);
  await click();
  assert.match((await mcp('read', { page })).text, /123/);
  for (const cmd of ['cancel', 'resolve']) {
    const flow = randomUUID(), { request } = await send({ ...open, flow });
    const next = { ...complete, flow, request, event: handle() };
    await send({ ...next, event: complete.event }, 409);
    await done(request, cmd).click();
    const desktop = await waiting(request, 5000);
    assert.equal(desktop.status, cmd === 'cancel' ? 'cancelled' : 'resolved');
    assert.equal((await send(next)).status, desktop.status);
  }
  console.log('PASS: signed login, wait, desktop Done/cancel, concurrent retries, cross-binding, verification gate, MCP click');
} finally {
  await browser?.close().catch(() => {});
  if (child.exitCode === null) child.kill();
  fixture.close();
}
