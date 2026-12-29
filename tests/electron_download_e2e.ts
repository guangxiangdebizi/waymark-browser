// Downloads in the production layout: Electron started directly with the runtime in its main process (as in
// tests/inprocess_e2e.ts), driven over MCP, on its own port, profile, ledger and downloads folder, against a local
// site that serves files only to its HttpOnly session cookie. The CLI brings the file to the caller and must get
// the same SHA-256; the page must not navigate; on Windows the file carries Zone.Identifier ZoneId=3.
// Run: npm run build && npx tsx tests/electron_download_e2e.ts   (extra Electron flags via WAYMARK_ELECTRON_ARGS,
// e.g. "--disable-gpu"; the CLI runs with WAYMARK_PYTHON, default python on Windows, python3 elsewhere).
import { desktopEnv } from '../src/app/desktopEnv.js';
import { loadConfig } from '../src/config.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import electronPath from 'electron';
import { removeDir } from './fixtures/removeDir.js';

const directory = mkdtempSync(join(tmpdir(), 'waymark-electron-download-'));
const payload = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.from(Array.from({ length: 200000 }, (_, i) => i % 251)), Buffer.from('\n%%EOF\n')]);
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const COOKIE = 'session=electron-s3ss10n';
const served: Array<{ path: string; cookie?: string }> = [];
const cdnRequests: Array<string | undefined> = [];
const fixture = createServer((req, res) => {
  if (req.url === 'http://assets.example.test/file.pdf') {
    cdnRequests.push(req.headers.referer);
    res.writeHead(200, { 'content-type': 'application/pdf' });
    return res.end(payload);
  }
  if (req.url === 'http://shop.example.test/search?q=private') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.write('<!doctype html><title>Search</title><body>' + 'header '.repeat(300));
    return setTimeout(() => res.end('<main>Results</main>'), 1000);
  }
  served.push({ path: req.url!, cookie: req.headers.cookie });
  if (req.url === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': `${COOKIE}; HttpOnly; Path=/` });
    return res.end('<!doctype html><title>Reports</title><a href="/files/q3?token=link-token-9">Q3 report</a><script>window.clicks = 0; document.addEventListener("click", () => window.clicks++);</script>');
  }
  if (!(req.headers.cookie ?? '').split('; ').includes(COOKIE)) { res.writeHead(403); return res.end('sign in first'); }
  res.writeHead(200, { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="q3-report.pdf"' });
  res.end(payload);
});
await new Promise<void>(done => fixture.listen(0, '127.0.0.1', done));
const site = `http://127.0.0.1:${(fixture.address() as { port: number }).port}/`;
const probe = createServer();
await new Promise<void>(done => probe.listen(0, '127.0.0.1', done));
const port = (probe.address() as { port: number }).port;
await new Promise<void>(done => probe.close(() => done()));
const config = loadConfig('desktop', { form: './config/electron.json', quiet: true });
Object.assign(config.server, { port });
config.network = { ...config.network, checkEgress: false };
config.profiles = { proxied: { proxy: site.slice(0, -1) } };
config.browser.allowPageScripts = true;
config.settingsFile = join(directory, 'settings.json');
config.browser.userDataDir = join(directory, 'profile');
config.browser.ambientMouse.enabled = false;
config.audit.directory = join(directory, 'audit');
config.downloads = { directory: join(directory, 'downloads') };
writeFileSync(join(directory, 'config.json'), JSON.stringify(config));
const base = `http://127.0.0.1:${port}`;
const extra = (process.env.WAYMARK_ELECTRON_ARGS ?? '').split(/\s+/).filter(Boolean);
const child = spawn(electronPath as unknown as string, [...extra, resolve('dist/app/electron-main.js')], { env: { ...desktopEnv(), WAYMARK_CONFIG: join(directory, 'config.json'), WAYMARK_INPROCESS: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
child.stdout.on('data', chunk => { log += chunk; });
child.stderr.on('data', chunk => { log += chunk; });
let id = 0;
async function call(name: string, args: unknown = {}) {
  const response = await fetch(base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-waymark-client': 'cli/0.9-test', 'x-waymark-session': 'electron-download' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) });
  const text = await response.text();
  const reply = JSON.parse(text.split('\n').find(line => line.startsWith('data:'))!.slice(5));
  const body: string = reply.result.content[0].text;
  const value = JSON.parse(body.slice(body.indexOf('\n') + 1, body.lastIndexOf('\n[END_UNTRUSTED')));
  if (reply.result.isError) throw new Error(value.error);
  return value;
}
const python = process.env.WAYMARK_PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3');
// Asynchronous: the fixture site runs in this process and must keep answering while the CLI (and Electron) use it.
const run = promisify(execFile);
const cli = async (...args: string[]) => (await run(python, ['-m', 'waymark_browser', '--url', base, '--agent', 'codex', ...args], { env: { ...process.env, PYTHONPATH: resolve('cli/src'), PYTHONIOENCODING: 'utf-8' }, encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024 })).stdout;
try {
  const started = Date.now();
  for (;;) {
    try { if ((await (await fetch(base + '/api/status')).json()).tabs >= 1) break; } catch { /* starting */ }
    if (Date.now() - started > 60000) throw new Error('in-process Waymark did not start:\n' + log);
    await new Promise(r => setTimeout(r, 200));
  }
  const tab = await call('tabs', { action: 'new', url: site });
  const snapshot = await call('snapshot', { page: tab.id });
  const link = (Object.values(snapshot.refs) as Array<{ ref: string; name: string }>).find(r => r.name === 'Q3 report')!.ref;
  const rows = (result: any) => [...result.mine, ...result.otherAgents, ...result.user];
  const tabsBefore = rows(await call('tabs', { action: 'list' })).length;

  // 1. MCP download by link ref, in the Electron app, with the tab's HttpOnly cookie.
  const record = await call('download', { page: tab.id, ref: link });
  assert.equal(record.status, 'saved', JSON.stringify(record));
  assert.equal(record.name, 'q3-report.pdf');
  assert.equal(record.bytes, payload.length);
  assert.equal(record.sha256, sha256(payload));
  assert.equal(record.scan, 'not-scanned');
  assert.ok(record.path.startsWith(join(directory, 'downloads')), record.path);
  assert.ok(readFileSync(record.path).equals(payload));
  const fileRequests = served.filter(s => s.path.startsWith('/files/'));
  assert.equal(fileRequests.length, 1);
  assert.ok(fileRequests[0].cookie?.split('; ').includes(COOKIE), `the HttpOnly cookie was sent: ${fileRequests[0].cookie}`);

  // 2. The page did not navigate or see a click, and no tab opened.
  const tabsAfter = rows(await call('tabs', { action: 'list' }));
  assert.equal(tabsAfter.length, tabsBefore);
  assert.equal(tabsAfter.find((t: any) => t.id === tab.id).url, site);
  const scripted = await call('read', { page: tab.id, format: 'html' });
  assert.match(scripted.text, /Q3 report/);

  // 3. Windows marks the file as from the internet, like browsers do.
  if (process.platform === 'win32') {
    const zone = readFileSync(`${record.path}:Zone.Identifier`, 'utf8');
    assert.match(zone, /ZoneId=3/);
    assert.match(zone, /HostUrl=http:\/\/127\.0\.0\.1:\d+\/files\/q3\?token=\*\*\*/);
    console.log('Zone.Identifier: ZoneId=3, HostUrl masked');
  } else console.log('Zone.Identifier: not applicable on this platform (Windows only)');

  // 4. The CLI brings the same bytes to the caller, by id and by a new download, checked by SHA-256.
  const here = join(directory, 'here');
  mkdirSync(here);
  await cli('downloads', 'get', record.id, '--out', here);
  assert.equal(sha256(readFileSync(join(here, 'q3-report.pdf'))), record.sha256);
  const second = await cli('--json', 'download', String(tab.id), link, '--out', join(here, 'again.pdf'));
  const secondRecord = JSON.parse(second);
  assert.equal(secondRecord.sha256, record.sha256);
  assert.equal(sha256(readFileSync(join(here, 'again.pdf'))), record.sha256);
  assert.match(await cli('downloads'), new RegExp(record.id));

  // 5. The ledger knows who downloaded what, never the cookie, the link token or the content.
  const events = await (await fetch(`${base}/api/audit/events?limit=200`)).json() as Array<{ action: string; status: string; actor?: { agent: string }; detail?: { id?: string; sha256?: string } }>;
  const downloads = events.filter(e => e.action === 'download' && e.status === 'success');
  assert.equal(downloads.length, 2);
  // The first request only names its CLI transport. Only the second declares --agent codex.
  const byId = new Map(downloads.map(e => [e.detail?.id, e.actor?.agent]));
  assert.equal(byId.size, 2);
  assert.equal(byId.get(record.id), 'waymark-cli');
  assert.equal(byId.get(secondRecord.id), 'codex');
  assert.ok(downloads.every(e => e.detail?.sha256 === record.sha256));
  const ledger = readFileSync(join(directory, 'audit', 'events.jsonl'), 'utf8');
  for (const secret of ['electron-s3ss10n', 'link-token-9', payload.subarray(0, 300).toString('base64')]) assert.equal(ledger.includes(secret), false, `${secret} in the ledger`);
  // One local forward proxy serves two distinct hosts. The header arrives a second before the results.
  const search = await call('tabs', { action: 'new', profile: 'proxied', url: 'about:blank' });
  await call('navigate', { page: search.id, url: 'http://shop.example.test/search?q=private', readyWhen: { readable: true } });
  const content = await call('evaluate', { page: search.id, expression: 'document.querySelector("main")?.textContent' });
  assert.equal(content.result, 'Results');
  const inline = await call('evaluate', { page: search.id, expression: '"x".repeat(350000)', maxChars: 350002 });
  assert.equal(inline.result.length, 350000);
  const cdn = await call('download', { page: search.id, url: 'http://assets.example.test/file.pdf' });
  assert.equal(cdn.sha256, sha256(payload));
  assert.deepEqual(cdnRequests, ['http://shop.example.test/']);
  console.log('Streaming readiness, 350k inline result and proxied cross-host download passed');
  console.log(`ELECTRON DOWNLOAD E2E PASS: in-process Electron (pid ${child.pid}), HttpOnly-cookie download by ref, CLI copy with the same sha256 ${record.sha256.slice(0, 12)}..., page not navigated, ledger without secrets, ${Date.now() - started} ms`);
} finally {
  child.kill();
  await new Promise(r => setTimeout(r, 1500));
  fixture.close();
  try { removeDir(directory); } catch { /* Windows may still hold the profile briefly */ }
  if (existsSync(directory)) console.log(`(left ${directory} for inspection)`);
}
