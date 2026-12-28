// What clicking into the Waymark window costs while many agent tabs work (issue #21).
//
//   node benchmarks/concurrency/bench.mjs --app <built checkout> [--agents 30] [--click-every 3] [--seconds 60] [--pace 0] [--seed-mb 0] [--focused] [--out result.json]
//
// Starts that checkout's desktop app on a temporary data directory and a free port, opens one tab per agent (each its
// own MCP session), lets all of them work on a local site at once (they navigate, snapshot and read; every third one, or
// every --click-every'th, also clicks and fills), and meanwhile measures
//   - how long each kind of call takes its agent, failed calls included, and whether every click and every filled text
//     arrived in the right tab,
//   - event-loop lag of the main process (perf_hooks, 10 ms timer, the timer's own period subtracted; "idle" is the same
//     reading before the agents start, which on Windows is mostly the system timer),
//   - tab switches, to the view being made visible in the main process: from the window's own tab-switch call, and from
//     a mouse press on the tab, which also waits for whatever the window is busy with,
//   - how busy the window's own renderer and the /home page are (share of time in tasks; near 100 the window is frozen),
//   - GET /api/summary,
//   - private memory of the app's main process and renderers.
// The app is observed through its Node inspector and the window's DevTools target only, so both sides of a comparison
// run unmodified. --pace gives every turn of an agent at least that many ms, so that both sides do the same work.
// --profile and --window-profile write CPU profiles of the main process and of the window.
// For recorded results use run.mjs beside this file (README.md): a matrix with clean processes, and an archive.
// --seed-mb starts from a ledger of that size and 500 finished tasks, as after days of use.
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const arg = (name, fallback) => { const at = process.argv.indexOf(`--${name}`); return at < 0 ? fallback : process.argv[at + 1]; };
const appDir = resolve(arg('app', '.'));
const AGENTS = Number(arg('agents', 30)), CLICK_EVERY = Number(arg('click-every', 3)), SECONDS = Number(arg('seconds', 60)), SEED_MB = Number(arg('seed-mb', 0)), PACE = Number(arg('pace', 0)), FOCUSED = process.argv.includes('--focused'), SWITCH_CAP_MS = 10_000;
const electron = createRequire(import.meta.url)('electron');
const data = mkdtempSync(join(tmpdir(), 'waymark-bench-'));
const listen = server => new Promise(done => server.listen(0, '127.0.0.1', () => done(server.address().port)));
const freePort = async () => { const s = createServer(); const port = await listen(s); await new Promise(done => s.close(done)); return port; };
const percentile = (values, q) => { const s = [...values].sort((a, b) => a - b); return s.length ? Math.round(s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))] * 10) / 10 : null; };

/* ---------- the site the agents work on: an ordinary page, some DOM and a little script ---------- */
const rows = Array.from({ length: 250 }, (_, i) => `<tr><td>${i}</td><td><a href="/p?x=${i}">Record ${i}</a></td><td>${'lorem ipsum dolor sit amet '.repeat(4)}</td></tr>`).join('');
const site = createServer((req, res) => {
  if (req.url.startsWith('/app.js')) { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end('for (let i = 0, t = performance.now(); performance.now() - t < 15; i++) document.title = document.title;'); return; }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><title>Bench ${req.url}</title><script src="/app.js?${Math.random()}"></script><h1>${req.url}</h1><button id="b" onclick="this.nextElementSibling.textContent='done '+Date.now()">Run</button><p>idle</p><input aria-label="Name"><table>${rows}</table>`);
});
const sitePort = await listen(site);

function seedLedger(auditDir, taskDir) {
  if (!SEED_MB) return;
  mkdirSync(auditDir, { recursive: true }); mkdirSync(taskDir, { recursive: true });
  const out = createWriteStream(join(auditDir, 'events.jsonl'));
  const actions = [['mcp.call', 'info'], ['navigate', 'success'], ['read', 'success'], ['tabs.list', 'info']];
  const span = 2.5 * 86400_000, total = Math.round(SEED_MB * 1e6 / 850), end = Date.now() - 3600_000;
  for (let i = 0; i < total; i++) {
    const [action, status] = actions[i % actions.length];
    out.write(JSON.stringify({
      id: randomUUID(), sequence: i + 1, timestamp: new Date(end - span + span * i / total).toISOString(), pageId: i % 49 + 1, profile: `reader-${i % 49}`, action, status, durationMs: 900,
      before: { url: `https://example.test/a/${i}`, title: 'Article before' }, after: { url: `https://example.test/a/${i + 1}`, title: 'Article after' },
      ...(action === 'mcp.call' ? { detail: { tool: 'read', ok: true, durationMs: 900, requestChars: 120, responseChars: 4000, args: { page: 3, format: 'text' } } } : { detail: { textLength: 4000, sourceLength: 9000, note: 'x'.repeat(260) } }),
      session: 'seed', run: 'seed', actor: { agent: 'codex', source: 'mcp-client', session: `s${i % 49}`, transport: 'mcp-session', taskId: 'seed0000', client: { name: 'codex', version: '1.0.0' } }
    }) + '\n');
  }
  for (let i = 0; i < 500; i++) {
    const id = (0x10000000 + i).toString(16), at = new Date(end - i * 400_000).toISOString();
    writeFileSync(join(taskDir, `${id}.json`), JSON.stringify({ named: false, task: { id, name: `Browsing example.test ${i}`, client: { kind: 'codex', label: 'Codex' }, groupId: randomUUID(), profile: 'default', status: 'done', startedAt: at, lastActivityAt: at, endedAt: at, sites: ['https://example.test'], stats: { actions: 40, failed: 1, tokensEst: 20000, secondsSaved: 300 }, thumbnails: [] } }));
  }
  return new Promise(done => out.end(done));
}

/* ---------- a DevTools connection: the main process's inspector, or the window's page ---------- */
async function devtools(url) {
  const socket = new WebSocket(url);
  await new Promise((done, fail) => { socket.onopen = done; socket.onerror = () => fail(new Error(`no DevTools at ${url}`)); });
  const waiting = new Map();
  let next = 0;
  socket.onmessage = event => { const message = JSON.parse(event.data); waiting.get(message.id)?.(message); waiting.delete(message.id); };
  const send = async (method, params) => {
    const id = ++next;
    const answer = new Promise(done => waiting.set(id, done));
    socket.send(JSON.stringify({ id, method, params }));
    const { result, error } = await answer;
    if (error) throw new Error(error.message);
    return result;
  };
  return {
    send,
    async eval(expression, extra = {}) {
      const { result, exceptionDetails: failure } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, ...extra });
      if (failure) throw new Error(failure.exception?.description ?? failure.text);
      return result.value;
    },
    close: () => socket.close()
  };
}
/** Stops of 120 ms and more: [ms into the measurement, ms the event loop did not turn]. */
function watchStalls() {
  const stalls = [], from = performance.now();
  let last = from;
  const timer = setInterval(() => { const now = performance.now(); if (now - last > 140) stalls.push([Math.round(last - from), Math.round(now - last - 20)]); last = now; }, 20);
  return () => { clearInterval(timer); return stalls; };
}
async function until(check, label, ms = 90_000) {
  for (const deadline = Date.now() + ms; ;) {
    const value = await Promise.resolve(check()).catch(() => undefined);
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await sleep(100);
  }
}

const port = await freePort(), inspectPort = await freePort();
const base = `http://127.0.0.1:${port}`, userData = join(data, 'profile'), auditDir = join(data, 'audit'), taskDir = join(data, 'tasks');
await seedLedger(auditDir, taskDir);
writeFileSync(join(data, 'config.json'), JSON.stringify({
  settingsFile: join(data, 'settings.json'), taskDirectory: taskDir, server: { host: '127.0.0.1', port }, audit: { directory: auditDir, captureScreenshots: true },
  browser: { userDataDir: userData }, challenge: { ocrPrewarm: 'off' }
}));
const startedAt = Date.now();
const env = { ...process.env, WAYMARK_CONFIG: join(data, 'config.json'), WAYMARK_PORT: String(port), WAYMARK_INPROCESS: '1' };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(electron, [`--inspect=127.0.0.1:${inspectPort}`, join(appDir, 'dist/app/electron-main.js')], { cwd: appDir, env, stdio: 'ignore' });
const clients = [];
let running = true, failed = {}, steps = 0, callMs = {}, landed = { right: 0, wrong: [] };
const result = { app: appDir, commit: spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: appDir, encoding: 'utf8' }).stdout.trim(), agents: AGENTS, clickEvery: CLICK_EVERY, seconds: SECONDS, seedMb: SEED_MB };
try {
  await until(() => fetch(base + '/health').then(r => r.ok), 'the app to start', 240_000);
  result.healthyAfterMs = Date.now() - startedAt;
  const [{ webSocketDebuggerUrl }] = await until(() => fetch(`http://127.0.0.1:${inspectPort}/json/list`).then(r => r.json()), 'the main inspector');
  const main = await devtools(webSocketDebuggerUrl);
  const inMain = expression => main.eval(expression, { includeCommandLineAPI: true });
  await inMain(`globalThis.__bench = { electron: require('electron'), shown: [] };
    globalThis.__bench.lag = require('node:perf_hooks').monitorEventLoopDelay({ resolution: 10 });
    (() => { const { View } = __bench.electron, original = View.prototype.setVisible;
      View.prototype.setVisible = function (visible) { const answer = original.call(this, visible); if (visible && this.webContents) __bench.shown.push([this.webContents.id, performance.timeOrigin + performance.now()]); return answer; }; })(); 0`);
  const devtoolsPort = await until(() => existsSync(join(userData, 'DevToolsActivePort')) && readFileSync(join(userData, 'DevToolsActivePort'), 'utf8').split(/\r?\n/)[0], 'the DevTools port');
  const target = await until(() => fetch(`http://127.0.0.1:${devtoolsPort}/json/list`).then(r => r.json()).then(list => list.find(item => item.url.includes('agent-shell=1'))), 'the window');
  const shell = await devtools(target.webSocketDebuggerUrl);
  await until(() => shell.eval('Boolean(window.WaymarkShell?.state.online)'), 'the window to come online');
  // "A person is looking at it": the window reports itself focused, also on a machine without a visible desktop.
  if (FOCUSED) await inMain('for (const win of __bench.electron.BaseWindow.getAllWindows()) win.isFocused = () => true; 0');
  const tabs = () => shell.eval('agentShell.list().then(list => list.map(({ id, active, url }) => ({ id, active, url })))');
  const home = (await tabs()).find(tab => tab.url.includes('/home'))?.id;
  const lagMs = async () => Object.fromEntries(Object.entries(await inMain('({ p50: __bench.lag.percentile(50), p90: __bench.lag.percentile(90), p99: __bench.lag.percentile(99), max: __bench.lag.max })')).map(([key, ns]) => [key, Math.round(Math.max(0, ns / 1e6 - 10) * 10) / 10]));
  await sleep(5000); // past startup
  await inMain('__bench.lag.enable(); __bench.lag.reset(); 0');
  await sleep(5000);
  result.idleLagMs = await lagMs();

  // The window's clock and the main process's are a few ms apart: each is read against ours, over the quickest of 60 asks.
  const clock = async evaluate => {
    let best = { took: Infinity, offset: 0 };
    for (let i = 0; i < 60; i++) {
      const from = performance.now(), theirs = await evaluate('performance.timeOrigin + performance.now()'), to = performance.now();
      if (to - from < best.took) best = { took: to - from, offset: theirs - (performance.timeOrigin + (from + to) / 2) };
    }
    return best.offset;
  };
  const shellAhead = await clock(shell.eval), mainAhead = await clock(inMain);

  /* ---------- the agents ---------- */
  const agent = async index => {
    const client = new Client({ name: 'bench-agent', version: '1.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp')));
    clients.push(client);
    const call = async (name, args) => {
      const from = performance.now();
      const answer = await client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 }).finally(() => (callMs[args.kind ?? name] ??= []).push(performance.now() - from));
      const text = answer.content[0].text, body = JSON.parse(text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n[END_UNTRUSTED')));
      if (answer.isError) throw Object.assign(new Error(body.error), { code: body.code });
      return body;
    };
    const tab = await call('tabs', { action: 'new', url: `http://127.0.0.1:${sitePort}/agent-${index}` });
    return { call, page: tab.id ?? tab.page, index };
  };
  const openedAt = Date.now();
  const agents = await Promise.all(Array.from({ length: AGENTS }, async (_, i) => {
    for (let attempt = 0; ; attempt++) try { return await agent(i); } catch (error) { if (attempt > 20) throw error; await sleep(500 + Math.random() * 1500); }
  }));
  result.opensMs = Date.now() - openedAt;
  result.activeAfterOpens = (await tabs()).find(tab => tab.active)?.id === home ? '/home' : 'an agent tab';
  const work = async ({ call, page, index }) => {
    if (process.argv.includes('--stagger')) await sleep(Math.round(PACE * index / AGENTS));
    for (let turn = 0; running; turn++) {
      const next = Date.now() + PACE;
      try {
        await call('navigate', { page, url: `http://127.0.0.1:${sitePort}/agent-${index}?turn=${turn}` }); steps++;
        const { refs } = await call('snapshot', { page }); steps++;
        if (index % CLICK_EVERY === 0) {
          const ref = name => Object.entries(refs).find(([, item]) => item.name === name)?.[0];
          await call('act', { page, kind: 'click', ref: ref('Run') }); steps++;
          await call('act', { page, kind: 'fill', fields: [{ ref: ref('Name'), value: `a${index} t${turn}` }] }); steps++;
          const { result: seen } = await call('evaluate', { page, expression: '[location.pathname, document.querySelector("p").textContent.slice(0, 4), document.querySelector("input").value].join()' });
          if (seen === `/agent-${index},done,a${index} t${turn}`) landed.right++; else landed.wrong.push([index, turn, seen]);
        }
        await call('read', { page }); steps++;
        while (running && Date.now() < next) await sleep(50);
      } catch (error) { if (running) { const key = error.code ?? error.message.slice(0, 60); failed[key] = (failed[key] ?? 0) + 1; await sleep(300); } }
    }
  };
  const mb = (sample, type) => Math.round(sample.filter(([t]) => t === type).reduce((sum, [, kb]) => sum + kb, 0) / 1024);
  const processes = () => inMain(`__bench.electron.app.getAppMetrics().map(m => [m.type, m.memory.privateBytes])`);
  const memoryOf = sample => ({ browser: mb(sample, 'Browser'), renderers: mb(sample, 'Tab'), total: mb(sample, 'Browser') + mb(sample, 'Tab') });
  await sleep(3000);
  result.memoryOpenMb = memoryOf(await processes());
  // Tabs that are on screen in the strip: the ones a person could click. Switching among them does not scroll it.
  const onScreen = await shell.eval(`(() => { const view = document.querySelector('#tabs-viewport').getBoundingClientRect();
    return [...document.querySelectorAll('#tabs .tab')].map(tab => ({ id: Number(tab.dataset.id), box: tab.getBoundingClientRect() }))
      .filter(({ box }) => box.left >= view.left && box.left + 60 < view.right - 30).map(({ id, box }) => ({ id, x: box.left + 24, y: box.top + box.height / 2 })); })()`);
  result.tabsOnScreen = onScreen.length;
  await shell.send('Performance.enable');
  const consolePage = await devtools((await fetch(`http://127.0.0.1:${devtoolsPort}/json/list`).then(r => r.json())).find(item => item.url.includes('/home')).webSocketDebuggerUrl);
  await consolePage.send('Performance.enable');
  const taskMs = async page => (await page.send('Performance.getMetrics')).metrics.find(m => m.name === 'TaskDuration').value * 1000;
  const busyFrom = [Date.now(), await taskMs(shell), await taskMs(consolePage)];
  const working = agents.map(work);
  await sleep(5000); // past the first wave

  /* ---------- the measurements ---------- */
  steps = 0; failed = {}; callMs = {}; landed = { right: 0, wrong: [] };
  await inMain(`__bench.lag.reset(); __bench.stop = (${watchStalls})(); 0`);
  if (arg('window-profile')) { await shell.send('Profiler.enable'); await shell.send('Profiler.setSamplingInterval', { interval: 500 }); await shell.send('Profiler.start'); }
  if (arg('profile')) { await main.send('Profiler.enable'); await main.send('Profiler.setSamplingInterval', { interval: 1000 }); await main.send('Profiler.start'); }
  const control = watchStalls();
  const measureFrom = Date.now(), end = measureFrom + SECONDS * 1000;
  const switches = { ipc: [], visible: [], click: [] }, summary = [], memory = [];
  let unanswered = 0;
  const shownAt = async id => {
    for (const until = Math.min(end, Date.now() + SWITCH_CAP_MS); Date.now() < until; await sleep(10)) {
      const at = await inMain(`__bench.shown.find(([shown]) => ${id === undefined} || shown === ${id})?.[1] ?? null`);
      if (at !== null) return at;
    }
  };
  const switching = (async () => {
    let last, stuck = false;
    for (let i = 0; Date.now() < end - 1000; i++) {
      const others = onScreen.filter(tab => tab.id !== last), tab = others[Math.floor(Math.random() * others.length)];
      last = tab.id;
      await inMain('__bench.shown.length = 0; 0');
      if (i % 2 === 0 || stuck) {
        // A real mouse press on the tab, to the moment the main process shows a page. The strip may have moved meanwhile, so
        // any page counts, and the button is let go below the strip: a release on another tab's × would close it.
        const from = performance.timeOrigin + performance.now(), mouse = { x: tab.x, y: tab.y, button: 'left', clickCount: 1 };
        void shell.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...mouse }).then(() => shell.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...mouse, y: 400 })).catch(() => undefined);
        const at = await shownAt();
        if (at === undefined) unanswered++;
        if (at !== undefined) switches.click.push(Math.max(0, at - mainAhead - from));
      } else {
        const call = shell.eval(`(async () => { const now = () => performance.timeOrigin + performance.now(), from = now(); await agentShell.activate(${tab.id}); return [from, now()]; })()`).catch(() => undefined);
        const times = await Promise.race([call, sleep(SWITCH_CAP_MS)]);
        if (times) {
          const at = await shownAt(tab.id);
          switches.ipc.push(times[1] - times[0]);
          if (at !== undefined) switches.visible.push(Math.max(0, at - mainAhead - (times[0] - shellAhead)));
        } else { stuck = true; unanswered++; }
      }
      await sleep(600);
    }
  })();
  const polling = (async () => { while (Date.now() < end) { const t = performance.now(); await fetch(base + '/api/summary').then(r => r.text()); summary.push(performance.now() - t); await sleep(1000); } })();
  const sampling = (async () => { while (Date.now() < end) { memory.push(memoryOf(await processes())); await sleep(5000); } })();
  await Promise.all([switching, polling, sampling]);
  result.lagMs = await lagMs();
  result.stalls = await inMain('__bench.stop()');
  result.controlStalls = control(); // the same reading in this process, which does not share anything with the app
  const minutes = (Date.now() - measureFrom) / 60_000;
  result.stepsPerMinute = Math.round(steps / minutes);
  running = false;
  const windowMs = await taskMs(shell), windowTo = Date.now(); // a saturated window answers only once the load has ended
  result.windowBusyPercent = Math.round((windowMs - busyFrom[1]) / (windowTo - busyFrom[0]) * 100);
  result.homeBusyPercent = Math.round((await taskMs(consolePage) - busyFrom[2]) / (Date.now() - busyFrom[0]) * 100);
  if (arg('profile')) writeFileSync(arg('profile'), JSON.stringify((await main.send('Profiler.stop')).profile));
  if (arg('window-profile')) writeFileSync(arg('window-profile'), JSON.stringify((await shell.send('Profiler.stop')).profile));
  result.failed = failed;
  result.landed = landed;
  result.callMs = Object.fromEntries(Object.entries(callMs).map(([name, values]) => [name, [values.length, percentile(values, 0.5), percentile(values, 0.9)]]));
  const spread = values => ({ n: values.length, p50: percentile(values, 0.5), p90: percentile(values, 0.9), max: percentile(values, 1) });
  result.switchVisibleMs = spread(switches.visible);
  result.switchIpcMs = spread(switches.ipc);
  result.clickVisibleMs = spread(switches.click);
  result.switchesUnanswered = unanswered; // took more than 10 s: how much is not known, so they are in none of the times above
  result.summaryMs = spread(summary);
  result.paceMs = PACE;
  result.stagger = process.argv.includes('--stagger');
  result.memorySamples = memory;
  result.memoryMb = Object.fromEntries(['browser', 'renderers', 'total'].map(key => [key, percentile(memory.map(sample => sample[key]), 0.5)]));
  await Promise.race([Promise.allSettled(working), sleep(10_000)]);
  await sleep(10_000);
  result.memoryAfterMb = memoryOf(await processes());
  main.close(); shell.close(); consolePage.close();
} catch (error) {
  result.error = error instanceof Error ? error.stack : String(error);
} finally {
  running = false;
  for (const client of clients) void client.close().catch(() => undefined);
  if (child.exitCode === null) { if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); else child.kill('SIGKILL'); }
  site.closeAllConnections(); site.close();
  await sleep(1000);
  rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
const text = JSON.stringify(result);
console.log(text);
if (arg('out')) writeFileSync(arg('out'), text + '\n');
process.exit(result.error ? 1 : 0);
