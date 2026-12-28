import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import type { AppConfig } from '../src/types.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime, CONNECTION_LOST } from '../src/browser/BrowserRuntime.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import type { InputActor } from '../src/browser/InputActor.js';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { removeDir } from './fixtures/removeDir.js';

// Issue #6 item 10: "Electron page target not found" until a restart, after sleep/wake. Like the Electron app, the
// runtime attaches to a browser's own DevTools endpoint (here Chrome's, through a local TCP relay this test can cut
// or freeze). After a drop the runtime reconnects: tabs keep ids, refs and openers; a step cut off is reported, never
// repeated; a connection that stopped answering after a quiet spell is replaced.
const candidates = [process.env.WAYMARK_CHROME, '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter(Boolean) as string[];
const executable = candidates.find(path => existsSync(path));
if (!executable) throw new Error('No Chrome found; set WAYMARK_CHROME');

// The page reports, with its own clock, every pointer move it sees (/moved) and every click it counts (/clicked).
// Beacons reach this server directly, not through the relay, so cut() does not touch them.
let cutOnMove: (() => void) | undefined;
const moves: number[] = [];
const clicks: number[] = [];
const fixture = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://fixture');
  if (url.pathname === '/moved' || url.pathname === '/clicked') {
    (url.pathname === '/moved' ? moves : clicks).push(Number(url.searchParams.get('at')));
    if (url.pathname === '/moved' && cutOnMove) { const fire = cutOnMove; cutOnMove = undefined; fire(); }
    res.end();
    return;
  }
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end('<!doctype html><title>Counter</title><script>addEventListener(\'mousemove\', () => navigator.sendBeacon(\'/moved?at=\' + Date.now()), true)</script><button id="count" onclick="this.dataset.n = String(Number(this.dataset.n || 0) + 1); document.querySelector(\'#n\').textContent = this.dataset.n; navigator.sendBeacon(\'/clicked?at=\' + Date.now())" style="margin:200px 0 0 400px">Count</button> <span id="n">0</span>');
});
await new Promise<void>(r => fixture.listen(0, '127.0.0.1', r));
const site = `http://127.0.0.1:${(fixture.address() as { port: number }).port}/`;

const directory = mkdtempSync(join(tmpdir(), 'waymark-reconnect-'));
const profile = join(directory, 'chrome');
const chrome = spawn(executable, ['--headless=new', `--user-data-dir=${profile}`, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: 'ignore' });
const chromeExited = new Promise<void>(done => { chrome.once('exit', () => done()); chrome.once('error', () => done()); });
let devtools = '';
for (let i = 0; i < 200 && !devtools; i++) {
  const file = join(profile, 'DevToolsActivePort');
  if (existsSync(file)) { const [port, path] = readFileSync(file, 'utf8').split(/\r?\n/); if (port && path) devtools = `${port} ${path}`; }
  if (!devtools) await new Promise(r => setTimeout(r, 50));
}
const [chromePort, wsPath] = devtools.split(' ');
assert.ok(chromePort, 'Chrome DevTools endpoint did not come up');

// The relay: cut() drops every connection (like sleep); freeze() keeps them open but silent (half-open after wake).
const sockets = new Set<net.Socket>();
let frozen = false;
let stallMs = 0;
const relay = net.createServer(client => {
  const upstream = net.connect(Number(chromePort), '127.0.0.1');
  for (const socket of [client, upstream]) { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', () => undefined); }
  const forward = (from: net.Socket, to: net.Socket, connectionFrozen: () => boolean) => from.on('data', data => { if (!connectionFrozen()) to.write(data); });
  let mine = false;
  const isFrozen = () => mine;
  forward(client, upstream, isFrozen); forward(upstream, client, isFrozen);
  if (stallMs) {
    client.pause();
    setTimeout(() => client.resume(), stallMs);
    stallMs = 0;
  }
  // A connection made before freeze() stays frozen; new ones work.
  (client as any).freeze = () => { mine = true; };
});
await new Promise<void>(r => relay.listen(0, '127.0.0.1', r));
const endpoint = `ws://127.0.0.1:${(relay.address() as { port: number }).port}${wsPath}`;
const cut = () => { for (const socket of sockets) socket.destroy(); };
const freeze = () => { frozen = true; for (const socket of sockets) (socket as any).freeze?.(); };

let connects = 0;
const connect = async () => { connects++; const browser = await chromium.connectOverCDP(endpoint); return browser.contexts()[0]; };
const config: AppConfig = {
  // The relay is the desktop driver's own context. Server routing would put both tabs outside the relay.
  mode: 'desktop',
  profiles: { independent: { engine: 'chromium', proxy: 'direct' } },
  network: { checkEgress: false },
  settingsFile: join(directory, 'settings.json'),
  server: { host: '127.0.0.1', port: 0 },
  browser: { engine: 'electron', executablePath: 'auto', userDataDir: profile, headless: true, settleMs: 20, readLimit: 10000, systemPasteSettleMs: 20, connectionProbeAfterMs: 60000,
    ambientMouse: { enabled: false, minPauseMs: 1000, maxPauseMs: 2000, marginPx: 40 }, mouse: { minSteps: 2, maxSteps: 3, minDelayMs: 1, maxDelayMs: 2 } },
  capabilities: { pointer: 'action.pointer.bezier', keyboard: 'action.keyboard.fast', pacing: 'action.pacing.off', challengeOcr: 'challenge.ocr.ddddocr', clipboard: 'action.clipboard.virtual' },
  audit: { directory: join(directory, 'audit'), captureScreenshots: false },
  challenge: { pythonCommand: './.missing/python.exe', pythonFallback: '__missing_python__', timeoutMs: 1000, maxImageBytes: 1000000, maxOcrAttempts: 1, maxAiAttempts: 2, autoSubmit: true }
};
const capabilities = createLocalCapabilities(config);
const pointer = capabilities.get('action.pointer.bezier') as unknown as InputActor;
const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities, { context: await connect(), close: async () => undefined, reconnect: connect });
const agent: Actor = { agent: 'codex', source: 'declared', session: 'reconnect', transport: 'mcp-http' };
const count = async (id: number) => Number(await (await runtime.getPage(id)).textContent('#n'));
const waitFor = async (what: string, check: () => boolean, ms = 10000) => { const end = Date.now() + ms; while (!check()) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise(r => setTimeout(r, 25)); } };
const events = (action: string) => runtime.audit.list(500, e => e.action === action);
try {
  await runtime.launch();
  const tab = await runAs(agent, () => runtime.tabs('new', undefined, site)) as { id: number };
  const other = await runtime.tabs('new', undefined, site + '?other') as { id: number };
  const snap = await runtime.snapshot(tab.id);
  let button = Object.values(snap.refs).find(ref => ref.name === 'Count')!.ref;
  await runtime.act({ page: tab.id, kind: 'click', ref: button });
  assert.equal(await count(tab.id), 1);
  await new Promise(r => setTimeout(r, 300));   // target ids are looked up in the background

  // 1. Sleep: the connection drops. The next calls wait for the reconnect and find the same tabs.
  cut();
  await waitFor('the drop to be noticed', () => events('browser.disconnected').length === 1);
  const again = await runtime.snapshot(tab.id);
  assert.equal(again.pageId, tab.id);
  // Refs belong to the connection that gave them out (#103): the new look has new ones, and an old one never means anything else.
  const before = button;
  button = Object.values(again.refs).find(ref => ref.name === 'Count')!.ref;
  assert.ok(!Object.hasOwn(again.refs, before), 'no element got the number of an earlier one');
  await assert.rejects(runtime.act({ page: tab.id, kind: 'click', ref: before }), (error: any) => error.code === 'STALE_REF' || /snapshot/.test(error.message));
  await runtime.act({ page: tab.id, kind: 'click', ref: button });
  assert.equal(await count(tab.id), 2, 'one click, counted once');
  const listed = await runtime.tabs('list') as Array<{ id: number; url: string; openedBy?: { agent: string } }>;
  assert.equal(listed.find(t => t.id === tab.id)?.openedBy?.agent, 'codex', 'the opener survives');
  assert.ok(listed.some(t => t.id === other.id && t.url.endsWith('?other')));
  assert.equal(events('browser.reconnect').find(e => e.status === 'success')?.detail?.kept, listed.length);
  console.log(`dropped connection: reconnected (${connects - 1}x), ${listed.length} tabs kept their ids and openers`);

  // 2. A step running when the connection drops fails with a clear message, and is not repeated.
  // The drop has to land inside the click and before the press, on any machine. A fixed 250 ms timer did not do that:
  // the pointer actor keeps the settings object it was built with, so replacing config.browser.mouse never slowed it
  // (2-3 quick steps), and the work before the pointer moves (scroll into view, measure the box) waits for rendered
  // frames: well under 250 ms with a GPU (macOS, where the click landed before the cut), over 250 ms on software-
  // rendered runners (where the cut came before the pointer moved). So the page triggers the cut: the first pointer
  // move it sees means the click is reaching Chrome, and ~1 s of travel (set in place) is still left before the press.
  Object.assign(config.browser.mouse, { minSteps: 40, maxSteps: 40, minDelayMs: 25, maxDelayMs: 25 });
  pointer.place(await runtime.getPage(tab.id), { x: 10, y: 10 });   // start away from the button, so the page sees moves
  const movesFrom = moves.length, clicksFrom = clicks.length;
  let cutAt = 0;
  cutOnMove = () => { cutAt = Date.now(); cut(); };
  const stepStart = Date.now();
  const running = runtime.act({ page: tab.id, kind: 'click', ref: button });
  const settled = await running.then(() => 'finished without an error', (error: Error) => `failed: ${error.message.split('\n')[0]}`);
  cutOnMove = undefined;
  assert.ok(cutAt > 0, `the page reported the pointer moving and the connection was cut during the step (no cut; the step ${settled})`);
  await assert.rejects(running, (error: Error) => error.message.startsWith(CONNECTION_LOST) && /did not repeat the step/.test(error.message) && new RegExp(`snapshot of page ${tab.id}`).test(error.message));
  // A replay would press the button after the reconnect: wait for the reconnect, then longer than the whole travel.
  await runtime.getPage(tab.id);
  await new Promise(r => setTimeout(r, 1500));
  const counted = await count(tab.id);
  const stepClicks = clicks.slice(clicksFrom);
  const ms = (at: number) => `${at - stepStart} ms`;
  const timeline = `step started at 0 ms; first pointer move seen by the page at ${moves[movesFrom] ? ms(moves[movesFrom]) : '-'}; connection cut at ${ms(cutAt)}; clicks counted by the page at [${stepClicks.map(ms).join(', ')}]`;
  const verdict = stepClicks.some(at => at >= cutAt) ? 'a click reached the page after the cut, so the step was repeated after the reconnect'
    : stepClicks.length ? 'the click reached the page before the cut (test timing; nothing was repeated)' : 'no click reached the page';
  assert.equal(counted, 2, `the cut-off click was not repeated: ${verdict}; ${timeline}`);
  assert.equal(stepClicks.length, 0, `no click from the cut-off step reached the page: ${verdict}; ${timeline}`);
  Object.assign(config.browser.mouse, { minSteps: 2, maxSteps: 3, minDelayMs: 1, maxDelayMs: 2 });
  console.log(`step cut off by a drop: reported as possibly done, not repeated (cut ${ms(cutAt)} into the step, during pointer travel; no click reached the page)`);

  const independent = await runtime.tabs('new', undefined, site + '?external', { profile: 'independent' }) as { id: number };
  const externalPage = await runtime.getPage(independent.id);
  assert.equal(runtime.externalEngine(externalPage), 'chromium');

  // 3. A tab closed while the connection was down is gone afterwards; the others stay.
  cut();
  await waitFor('the second drop', () => events('browser.disconnected').length === 3);
  const direct = await chromium.connectOverCDP(`http://127.0.0.1:${chromePort}`);
  await direct.contexts()[0].pages().find(page => page.url().endsWith('?other'))!.close();
  await runtime.snapshot(tab.id);
  const afterClose = await runtime.tabs('list') as Array<{ id: number }>;
  assert.equal(afterClose.some(t => t.id === other.id), false);
  assert.ok(afterClose.some(t => t.id === tab.id));
  assert.ok(afterClose.some(t => t.id === independent.id));
  assert.equal(await runtime.getPage(independent.id), externalPage, 'the unrelated engine never disconnected');
  console.log('tab closed during the outage: removed on reconnect');

  // 4. After a quiet spell the connection is open but silent (wake from sleep): it is checked, found dead, replaced.
  config.browser.connectionProbeAfterMs = 200;
  await new Promise(r => setTimeout(r, 300));
  freeze();
  const started = Date.now();
  const probed = await runtime.snapshot(tab.id);
  button = Object.values(probed.refs).find(ref => ref.name === 'Count')!.ref;
  assert.equal(probed.pageId, tab.id);
  assert.ok(Date.now() - started < 15000);
  assert.equal(events('browser.unresponsive').length, 1);
  await runtime.act({ page: tab.id, kind: 'click', ref: button });
  assert.equal(await count(tab.id), 3);
  assert.equal(frozen, true);
  console.log(`silent connection after a quiet spell: detected in ${Date.now() - started} ms and replaced`);
  // A single call can time out without cancelling the recovery or pruning live siblings (#65).
  config.browser.connectionProbeAfterMs = 60000;
  stallMs = 20900; // just longer than a call waits
  cut();
  await waitFor('extended stall', () => events('browser.disconnected').length === 5);
  await assert.rejects(runtime.getPage(tab.id), { code: 'BROWSER_DEGRADED' });
  await waitFor('extended recovery', () => !runtime.isDegraded(), 20000);
  assert.equal(await count(tab.id), 3);
  assert.equal(await runtime.getPage(independent.id), externalPage);
  console.log('20.9 s CDP stall: original page ID and counter survived the client deadline');
  console.log('RECONNECT E2E PASS: drop + same ids/openers, new refs + cut-off step not repeated + closed tab removed + silent connection replaced');
  await direct.close().catch(() => undefined);
} finally {
  await runtime.close();
  cut();
  relay.close();
  fixture.close();
  if (chrome.pid && chrome.exitCode === null) {
    if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(chrome.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    else chrome.kill();
  }
  await chromeExited;
  // Chrome's helper processes can still be writing to the profile after the browser exits; a leftover temp folder
  // must not fail a run whose checks all passed.
  try { removeDir(directory); }
  catch (error) { console.warn(`temporary profile left behind: ${(error as Error).message}`); }
}
