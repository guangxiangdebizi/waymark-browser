import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';
import { removeDir } from './fixtures/removeDir.js';

const BODY = Buffer.from('{"resultCount":1,"note":"file-content-9c1"}');
const page = (title: string) => `<!doctype html><title>${title}</title><body><p>${`Text of ${title}. `.repeat(20)}</p></body>`;

async function withRuntime(work: (kit: { runtime: BrowserRuntime; site: string; dir: string; hits: string[]; config: ReturnType<typeof loadConfig>; ledger: () => Promise<string> }) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-84-')), hits: string[] = [];
  // Also the proxy of the profile "proxied": requests for http://files.example.test/ arrive here with the whole address.
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://127.0.0.1');
    if (url.pathname !== '/favicon.ico') hits.push(url.pathname);
    const file = (name: string, body: Buffer) => { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'content-disposition': `attachment; filename="${name}"` }); res.end(body); };
    if (url.pathname === '/lookup') return file('1.txt', BODY);
    if (url.pathname === '/signed-in') return (req.headers.cookie ?? '').includes('session=ok') ? file('mine.json', BODY) : (res.writeHead(403), res.end('no'));
    if (url.pathname === '/moved') { res.writeHead(302, { location: '/lookup' }); return res.end(); }
    if (url.pathname === '/big') return file('big.bin', Buffer.alloc(200_000, 1));
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'session=ok; HttpOnly; Path=/' });
    res.end(page(url.pathname));
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const site = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  // A copy: checked profiles are remembered per config object.
  const config = { ...loadConfig('server', { quiet: true }) };
  Object.assign(config.browser, { headless: true, userDataDir: join(dir, 'profile'), restoreWorkspace: false, settleMs: 20 });
  config.browser.ambientMouse.enabled = false;
  config.settingsFile = join(dir, 'settings.json');
  config.audit.directory = join(dir, 'audit');
  config.audit.captureScreenshots = false;
  config.challenge.ocrPrewarm = 'off';
  config.downloads = { directory: join(dir, 'downloads'), maxBytes: 100_000 };
  config.network = { ...config.network, checkEgress: false } as typeof config.network;
  config.profiles = { proxied: { proxy: site } };
  const audit = new AuditLog(config.audit.directory);
  const runtime = new BrowserRuntime(config, audit, await createCapabilities(config));
  const ledger = async () => {
    await audit.flush();
    return readdirSync(config.audit.directory, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile() && entry.name.endsWith('.jsonl')).map(entry => readFileSync(join(entry.parentPath, entry.name), 'utf8')).join('\n');
  };
  try { await work({ runtime, site, dir, hits, config, ledger }); }
  finally {
    await runtime.close();
    server.closeAllConnections();
    server.close();
    try { removeDir(dir); } catch { /* Windows may still hold the closed browser's files */ }
  }
}

test('#84: navigate and tabs new on an attachment save it as a download and keep the tab usable', async () => {
  await withRuntime(async ({ runtime, site, dir, ledger }) => {
    const { id } = await runtime.tabs('new', undefined, `${site}/home`) as { id: number };
    const tab = await runtime.getPage(id);
    for (const [path, name] of [['/lookup?id=1&country=jp', '1.txt'], ['/signed-in', 'mine.json'], ['/moved', '1.txt']] as const) {
      const result = await runtime.navigateAction(id, 'url', `${site}${path}`) as any;
      assert.deepEqual([result.outcome, result.filename, result.bytes, result.committed, result.url], ['download', name, BODY.length, false, `${site}/home`], path);
      assert.equal(result.download.sha256, createHash('sha256').update(BODY).digest('hex'));
      assert.equal(result.download.scan, 'not-scanned');
      assert.ok(result.download.path.startsWith(join(dir, 'downloads')), result.download.path);
      assert.equal(Buffer.from((await runtime.readDownload(result.downloadId)).base64, 'base64').toString(), BODY.toString());
    }
    // The tab still is what it was, for a read too, and goes on working.
    assert.equal(tab.url(), `${site}/home`);
    const read = await runtime.read(id, 2000, 'text') as any;
    assert.deepEqual([read.outcome, read.requested], ['content', `${site}/home`]);
    assert.equal((await runtime.navigateAction(id, 'url', `${site}/next`) as any).title, '/next');

    const opened = await runtime.tabs('new', undefined, `${site}/lookup`) as any;
    assert.deepEqual([opened.outcome, opened.filename, opened.url], ['download', '1.txt', 'about:blank']);
    assert.equal((await runtime.navigateAction(opened.id, 'url', `${site}/after`) as any).title, '/after');

    // read with an address must not pass the previous page off as the file.
    const typed = await runtime.read(id, 2000, 'text', { url: `${site}/lookup` }) as any;
    assert.deepEqual([typed.outcome, typed.text, typed.filename], ['download', '', '1.txt']);
    assert.equal((await runtime.listDownloads()).length, 5);

    const lines = await ledger();
    assert.ok(!lines.includes('file-content-9c1') && !lines.includes('session=ok'), 'no file content or cookie in the ledger');
    assert.ok(!/"action":"navigate"[^\n]*"status":"failure"/.test(lines), 'no navigation is recorded as failed');
  });
});

test('#84: the owner\'s limits hold: an oversized file is not saved, a flagged one is quarantined, neither fails the navigation', async () => {
  await withRuntime(async ({ runtime, site, dir, config }) => {
    const { id } = await runtime.tabs('new', undefined, `${site}/home`) as { id: number };
    const big = await runtime.navigateAction(id, 'url', `${site}/big`) as any;
    assert.deepEqual([big.outcome, big.filename, big.downloadId, big.download.status], ['download', 'big.bin', undefined, 'not_saved']);
    assert.match(big.download.error, /100000-byte limit/);
    assert.match(big.hint, /download \{"page"/);
    assert.ok(!existsSync(join(dir, 'downloads')) || !readdirSync(join(dir, 'downloads')).length, 'nothing is left behind');

    config.downloads!.scanCommand = [process.execPath, '-e', 'process.exit(1)'];
    const flagged = await runtime.navigateAction(id, 'url', `${site}/lookup`) as any;
    assert.deepEqual([flagged.outcome, flagged.download.status, flagged.download.scan, flagged.download.path], ['download', 'quarantined', 'flagged', undefined]);
    await assert.rejects(runtime.readDownload(flagged.downloadId), /quarantined/);
  });
});

test('#84: a download is not a failed navigation for the egress, and a proxied profile does not fetch around its proxy', async () => {
  await withRuntime(async ({ runtime, hits }) => {
    const { id } = await runtime.tabs('new', undefined, 'http://files.example.test/home', { profile: 'proxied' }) as { id: number };
    for (let i = 0; i < 4; i++) {
      const result = await runtime.navigateAction(id, 'url', 'http://files.example.test/lookup') as any;
      assert.deepEqual([result.outcome, result.download.status, result.url], ['download', 'not_saved', 'http://files.example.test/home']);
      assert.match(result.download.error, /proxy/i);
    }
    assert.equal(hits.filter(path => path === '/lookup').length, 4, 'only the browser asked, through the proxy');
    const health = runtime.egressHealth.profileHealth('proxied');
    assert.deepEqual([health.state, health.samples, health.successRate, health.byLayer.page, health.consecutiveEgressFailures], ['closed', 5, 1, 0, 0]);
  });
});
