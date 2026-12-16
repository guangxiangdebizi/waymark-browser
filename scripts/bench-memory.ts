import { desktopEnv } from '../src/app/desktopEnv.js';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

type Sample = {
  processes: Array<{type: string; workingSetKiB: number; privateKiB: number | null}>;
  main: NodeJS.MemoryUsage; webContents: number; tables: Record<string, number>;
  phase: string; elapsedMs: number;
};

const arg = (name: string) => process.argv.find(a => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=');
const commit = arg('revision') ?? execFileSync('git', ['-c', `safe.directory=${process.cwd().replaceAll('\\', '/')}`, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
assert.match(commit, /^[\w-]+$/);
const verifyCleanup = process.env.WAYMARK_BENCH_VERIFY_CLEANUP === '1' || process.argv.includes('--verify-cleanup');
const executable: string = (await import('electron')).default as unknown as string;
const listen = async (server: Server) => {
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  assert(address && typeof address !== 'string');
  assert.notEqual(address.port, 9510);
  return address.port;
};
const reserve = createServer();
const port = await listen(reserve);
const dir = mkdtempSync(join(tmpdir(), 'waymark-task-bench-'));
const config = join(dir, 'config.json');
const base = `http://127.0.0.1:${port}`;
const heavy = Array.from({ length: 5000 }, (_, n) => `<span>Fixture ${n}</span>`).join(' ');
const images = Array.from({ length: 4 }, (_, n) => `<img alt="" width="160" height="100" src="/image/${n}">`).join('');
const fixture = createServer((req, res) => {
  if (req.url?.startsWith('/image/')) {
    res.setHeader('content-type', 'image/svg+xml');
    res.end('<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="768"><rect width="1024" height="768" fill="#247"/></svg>');
    return;
  }
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(`<title>Memory fixture</title><button onclick="this.textContent='Counted'">Count</button><p>Fixture ready</p>${
    req.url?.startsWith('/heavy') ? `${images}<div>${heavy}</div><script>let ticks=0;setInterval(()=>ticks++,250)</script>` : ''}`);
});
const site = `http://127.0.0.1:${await listen(fixture)}`;
writeFileSync(config, JSON.stringify({
  server: { host: '127.0.0.1', port }, settingsFile: join(dir, 'settings.json'), taskDirectory: join(dir, 'tasks'),
  browser: { userDataDir: join(dir, 'profile'), ambientMouse: { enabled: false } },
  capabilities: { pacing: 'action.pacing.off' },
  audit: { directory: join(dir, 'audit') }, challenge: { ocrPrewarm: 'off' }
}));
await new Promise<void>(done => reserve.close(() => done()));
const env = { ...desktopEnv(), WAYMARK_CONFIG: config, WAYMARK_PORT: String(port), WAYMARK_INPROCESS: '1', WAYMARK_MEMORY_BENCH: '1' };
const child = spawn(executable, [resolve('dist/app/electron-main.js')], { env, stdio: ['ignore', 'ignore', 'inherit'] });
const closed = new Promise(done => { child.once('error', done); child.once('exit', done); });
const at = Date.now();
const samples: Sample[] = [];
const json = async (path: string, body?: unknown) => {
  const response = await fetch(base + path, { signal: AbortSignal.timeout(15000), ...(body === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  }) });
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  return await response.json();
};
const total = (s: Sample, name: 'workingSetKiB' | 'privateKiB') => s.processes.some(p => p[name] === null) ? null : s.processes.reduce((n, p) => n + p[name]!, 0);
const mib = (kib: number | null) => kib === null ? '-' : (kib / 1024).toFixed(1);
async function sample(phase: string) {
  const row: Sample = { ...await json('/api/memory/benchmark'), phase, elapsedMs: Date.now() - at };
  samples.push(row);
  console.log(`${phase}: ${mib(total(row, 'privateKiB'))} MiB private, ${row.webContents} WebContents, ${row.tables.refs} refs`);
  return row;
}
const clients = new Set<Client>();
async function task(n: number) {
  const client = new Client({ name: `codex-memory-${n}`, version: '1.0.0' });
  clients.add(client);
  const transport = new StreamableHTTPClientTransport(new URL(base + '/mcp'));
  await client.connect(transport);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: Array<{ text: string }> };
    const resultText = result.content[0].text;
    const end = resultText.lastIndexOf('\n[END_UNTRUSTED');
    const data = JSON.parse(end < 0 ? resultText : resultText.slice(resultText.indexOf('\n') + 1, end));
    assert(!result.isError, `${name}: ${JSON.stringify(data)}`);
    return data;
  };
  const { taskId } = await call('whoami');
  const pages: number[] = [];
  return { taskId, pages, call, async disconnect() {
    await transport.terminateSession();
    await client.close();
    clients.delete(client);
  } };
}
type Task = Awaited<ReturnType<typeof task>>;
async function open(t: Task, count: number) {
  for (let i = 0; i < count; i++) t.pages.push((await t.call('tabs', { action: 'new', url: `${site}/${i % 2 ? 'heavy' : 'light'}?i=${i}` })).id);
}
async function operate(t: Task) {
  for (const page of t.pages) {
    const snap = await t.call('snapshot', { page });
    const button = Object.values(snap.refs as Record<string, { name: string; ref: string }>).find(r => r.name === 'Count');
    assert(button);
    assert.match((await t.call('read', { page })).text, /Fixture ready/);
    assert.equal((await t.call('act', { page, kind: 'click', ref: button.ref })).ok, true);
  }
}
async function waitUntil(check: () => Promise<boolean>, ms = 15000) {
  const deadline = Date.now() + ms;
  while (!await check()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for fixture state');
    await sleep(250);
  }
}
const taskStatus = async (t: Task) => (await json(`/api/tasks/${t.taskId}`)).task.status;
const stopped = (t: Task) => json(`/api/tasks/${t.taskId}/stop`, {});

try {
  await waitUntil(async () => child.exitCode === null && await json('/api/status').then(s => s.tabs === 1, () => false), 60000);
  await sleep(3000);
  const idle = await sample('idle');
  const first = await task(1), second = await task(2);
  await open(first, 20);
  await open(second, 20);
  await sample('40-open');
  await operate(first);
  await operate(second);
  await sample('40-operated');
  await first.disconnect();
  await second.disconnect();
  await sample('40-disconnected');
  await sleep(60000);
  const disconnected60 = await sample('40-disconnected+60s');
  await waitUntil(async () => (await taskStatus(first)) === 'done' && (await taskStatus(second)) === 'done', 80000);
  await waitUntil(async () => (await json('/api/status')).tabs === idle.tables.pages);
  await sleep(2000);
  await sample('40-finished');
  // Before reconnect grace, the 60 s disconnect sample was already taken after cleanup.
  if (disconnected60.tables.pages > idle.tables.pages) {
    await sleep(58000);
    await sample('40-finished+60s');
  }
  const next = await task(3);
  await open(next, 10);
  await operate(next);
  await sample('10-operated');
  await stopped(next);
  await next.disconnect();
  await sleep(2000);
  await sample('10-finished');
  for (let i = 1; i <= 10; i++) {
    const cycle = await task(i + 3);
    await open(cycle, 10);
    await operate(cycle);
    await sample(`leak-${i}-live`);
    await stopped(cycle);
    await cycle.disconnect();
    await sleep(2000);
    const after = await sample(`leak-${i}-finished`);
    assert.equal(after.webContents, idle.webContents);
    for (const key of ['pages', 'ownership', 'refPages', 'refs', 'work', 'cdp', 'sessions']) assert.equal(after.tables[key], idle.tables[key], key);
    if (verifyCleanup) {
      for (const key of ['tasks', 'groups', 'bindings', 'recentPages', 'notices', 'hashes']) assert.equal(after.tables[key], idle.tables[key], key);
    }
  }
  mkdirSync('bench', { recursive: true });
  const heading = '| Phase | Working set MiB | Private MiB | Processes by type | Main RSS / heap / external MiB | WebContents | Tasks / tab owners / refs / hashes |';
  const rows = samples.map(s => {
    const types = Object.entries(s.processes.reduce<Record<string, number>>((r, p) => (r[p.type] = (r[p.type] ?? 0) + 1, r), {})).map(([t, n]) => `${t}: ${n}`).join(', ');
    return `| ${s.phase} | ${mib(total(s, 'workingSetKiB'))} | ${mib(total(s, 'privateKiB'))} | ${s.processes.length} (${types}) | ${[s.main.rss, s.main.heapUsed, s.main.external].map(n => mib(n / 1024)).join(' / ')} | ${s.webContents} | ${s.tables.tasks} / ${s.tables.ownership} / ${s.tables.refs} / ${s.tables.hashes} |`;
  });
  writeFileSync(`bench/memory-${commit}.json`, JSON.stringify({ commit, at: new Date(at).toISOString(), platform: process.platform, samples }, null, 2) + '\n');
  writeFileSync(`bench/memory-${commit}.md`, [`# Memory benchmark: ${commit}`, '', heading, '|---|---:|---:|---|---:|---:|---:|', ...rows, ''].join('\n'));
} finally {
  await Promise.allSettled([...clients].map(client => client.close()));
  fixture.close();
  if (child.exitCode === null && child.pid) {
    if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    else child.kill('SIGTERM');
  }
  await closed;
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
