// `waymark demo --auto` against the real Electron app (production layout: runtime inside Electron's main process).
// The app runs on a random free port with its own profile, ledger and settings in a temporary directory, so it never
// touches another Waymark on this machine (9510 or any other). The demo is the Python CLI from cli/src, run as a user
// would run it; this script then reads the same ledger back over the cockpit API and checks what the demo claimed.
import { desktopEnv } from '../src/app/desktopEnv.js';
import { loadConfig } from '../src/config.js';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import electronPath from 'electron';

const directory = mkdtempSync(join(tmpdir(), 'waymark-demo-e2e-'));
const probe = createServer();
await new Promise<void>(done => probe.listen(0, '127.0.0.1', done));
const port = (probe.address() as { port: number }).port;
await new Promise<void>(done => probe.close(() => done()));
assert.notEqual(port, 9510);
const config = loadConfig('desktop', { form: './config/electron.json', quiet: true });
Object.assign(config.server, { port });
config.settingsFile = join(directory, 'settings.json');
config.browser.userDataDir = join(directory, 'profile');
config.audit.directory = join(directory, 'audit');
config.taskSettings!.tidyOnFinish = false;
writeFileSync(join(directory, 'config.json'), JSON.stringify(config));
const base = `http://127.0.0.1:${port}`;
const extra = (process.env.WAYMARK_ELECTRON_ARGS ?? '').split(/\s+/).filter(Boolean);
const child = spawn(electronPath as unknown as string, [...extra, resolve('dist/app/electron-main.js')], { env: { ...desktopEnv(), WAYMARK_CONFIG: join(directory, 'config.json'), WAYMARK_INPROCESS: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
child.stdout.on('data', chunk => { log += chunk; });
child.stderr.on('data', chunk => { log += chunk; });

const python = process.env.WAYMARK_PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3');
// No WAYMARK_AGENT and the like: the demo must be identified by its MCP clientInfo alone.
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(WAYMARK_(AGENT|SESSION|WINDOW|URL)|AI_AGENT|CLAUDECODE|CODEX_)/.test(key)));
// Asynchronous on purpose: a real fill takes about a minute, and a blocked event loop lets the server close fetch's
// kept-alive connections under it (ECONNRESET on the next cockpit call).
function demo(...args: string[]): Promise<{ code: number | null; out: string }> {
  return new Promise(done => {
    const run = spawn(python, ['-m', 'waymark_browser', 'demo', '--port', String(port), '--lang', 'en', ...args], {
      env: { ...cleanEnv, PYTHONPATH: resolve('cli/src'), PYTHONIOENCODING: 'utf-8', WAYMARK_HOME: join(directory, 'home') }, stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    run.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
    run.stderr.setEncoding('utf8').on('data', chunk => { out += chunk; });
    const timer = setTimeout(() => { out += '\n[demo_e2e: killed after 240 s]'; run.kill(); }, 240000);
    run.on('error', error => { clearTimeout(timer); done({ code: null, out: `${out}\n[demo_e2e: could not run ${python}: ${error.message}]` }); });
    run.on('close', code => { clearTimeout(timer); done({ code, out }); });
  });
}
// A separate, declared caller that reads the ticket back after the demo, so the field check does not rest on the demo.
let rpc = 0;
async function check(name: string, args: unknown) {
  const response = await fetch(base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-waymark-agent': 'demo-e2e-check' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpc, method: 'tools/call', params: { name, arguments: args } }) });
  const text = await response.text();
  const reply = JSON.parse(text.split('\n').find(line => line.startsWith('data:'))!.slice(5));
  const body: string = reply.result.content[0].text;
  const value = JSON.parse(body.slice(body.indexOf('\n') + 1, body.lastIndexOf('\n[END_UNTRUSTED')));
  if (reply.result.isError) throw new Error(value.error);
  return value;
}
const api = async (path: string, body?: unknown) => (await fetch(base + '/api/' + path, body === undefined ? undefined : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();

try {
  const started = Date.now();
  for (;;) {
    try { if ((await fetch(base + '/health')).ok) break; } catch { /* starting */ }
    if (Date.now() - started > 60000) throw new Error('Waymark did not start:\n' + log);
    await new Promise(r => setTimeout(r, 200));
  }

  // 1. A pause a person set is never taken over: the demo refuses to start and leaves it.
  await api('control', { paused: true });
  const refused = await demo('--auto');
  assert.equal(refused.code, 4, refused.out);
  assert.match(refused.out, /Resume AI/);
  assert.equal((await api('status')).paused, true, 'the demo left the pause alone');
  assert.equal((await api('audit/events?limit=50&agent=waymark-demo')).length, 0, 'nothing ran as waymark-demo');
  await api('control', { paused: false });

  // 2. The whole hand-over without a person.
  const run = await demo('--auto');
  console.log(run.out);
  assert.equal(run.code, 0, run.out);
  assert.match(run.out, /demo --auto: OK/);
  assert.equal((await api('status')).paused, false, 'automation is running again after the demo');

  // 3. Read the ledger back independently of the demo.
  const fills = (await api('audit/events?limit=50&agent=waymark-demo&action=fill')) as Array<any>;
  const fill = fills.find(event => event.status === 'success');
  assert.ok(fill, 'a successful fill by waymark-demo is in the ledger');
  assert.equal(fills.filter(event => event.status === 'success').length, 1, 'the write while paused never reached the page');
  assert.equal(fill.actor.source, 'mcp-client');
  assert.equal(fill.actor.client?.name, 'waymark-demo');
  assert.match(fill.basisSnapshotHash, /^[0-9a-f]{64}$/);
  assert.ok(run.out.includes(fill.basisSnapshotHash), 'the demo printed the hash the ledger holds');
  const snapshot = JSON.parse(readFileSync(join(directory, 'audit', 'snapshots', `${fill.basisSnapshotId}.json`), 'utf8'));
  assert.equal(createHash('sha256').update(snapshot.text).digest('hex'), fill.basisSnapshotHash, 'the stored snapshot hashes to the fill\'s basis');
  assert.match(snapshot.text, /Severity/);
  const refusals = ((await api('audit/events?limit=50&calls=1&agent=waymark-demo&action=mcp.call')) as Array<any>).filter(event => event.detail?.code === 'PAUSED');
  assert.equal(refusals.length, 1, 'the refused write is in the ledger once');
  const pauses = ((await api('audit/events?limit=50&action=settings.control')) as Array<any>).map(event => event.detail.paused).reverse();
  assert.deepEqual(pauses, [true, false, true, false], 'test pause/resume, then the demo\'s pause/restore');
  // 4. What is on the page now: the four fields as filled, severity High.
  const page = await check('snapshot', { page: fill.pageId });
  const line = (words: string) => {
    const found = String(page.text).split('\n').filter((text: string) => text.startsWith('[ref=') && text.toLowerCase().includes(words));
    assert.equal(found.length, 1, `one control named like "${words}" in:\n${page.text}`);
    return found[0];
  };
  const value = (words: string) => { const match = line(words).match(/ filled value=("(?:[^"\\]|\\.)*")/); assert.ok(match, `${words} is filled: ${line(words)}`); return JSON.parse(match![1]) as string; };
  assert.equal(value('title"'), 'Checkout total does not refresh after entering a coupon code');
  assert.match(value('steps to reproduce'), /^1\. Add any item to the cart\n2\. Go to checkout/);
  assert.equal(value('expected result'), 'The total drops by 10% immediately');
  assert.match(line('severity'), / selected="高 · High"/);
  const tree = await api('agents?days=1');
  assert.ok(tree.agents.some((agent: any) => agent.agent === 'waymark-demo'), 'the agent manager lists waymark-demo');
  console.log(`DEMO E2E PASS: port ${port}, fill ${fill.id}, snapshot ${fill.basisSnapshotId} sha256 ${fill.basisSnapshotHash}, ${Date.now() - started} ms`);
} finally {
  child.kill();
  await new Promise(r => setTimeout(r, 1500));
}
