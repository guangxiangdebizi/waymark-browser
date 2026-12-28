import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppConfig } from '../src/types.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { removeDir } from './fixtures/removeDir.js';

// The download tool against real Chrome and a local site that hands files only to its signed-in session (an HttpOnly
// cookie the page cannot read): by link ref and by address, into the isolated folder, without the page running
// anything, refused while paused, and never with file content or cookies in the ledger.
const pdf = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(300000, 7), Buffer.from('\n%%EOF\n')]);
const requests: Array<{ path: string; cookie?: string; ua?: string }> = [];
const fixture = createServer((req, res) => {
  requests.push({ path: req.url!, cookie: req.headers.cookie, ua: req.headers['user-agent'] });
  const signedIn = /(^|; )session=s3ss10n-value/.test(req.headers.cookie ?? '');
  if (req.url === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'session=s3ss10n-value; HttpOnly; Path=/' });
    return res.end(`<!doctype html><title>Reports</title>
      <a id="report" href="/files/q3?format=pdf&amp;token=link-token-123">Q3 report</a>
      <a id="tool" href="/files/tool">Setup tool</a>
      <button id="make" onclick="window.made = true">Build file in page</button>
      <script>window.ran = 0; document.addEventListener('click', () => window.ran++);</script>`);
  }
  if (!signedIn) { res.writeHead(403); return res.end('sign in first'); }
  if (req.url!.startsWith('/files/q3')) { res.writeHead(200, { 'content-type': 'application/pdf', 'content-disposition': "attachment; filename*=UTF-8''Q3%20%E6%8A%A5%E5%91%8A.pdf" }); return res.end(pdf); }
  if (req.url === '/files/tool') { res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="..\\\\..\\\\setup.bat"' }); return res.end('@echo off\r\necho never run\r\n'); }
  if (req.url === '/files/big') { res.writeHead(200); return res.end(Buffer.alloc(2_000_000)); }
  res.writeHead(404); res.end();
});
await new Promise<void>(r => fixture.listen(0, '127.0.0.1', r));
const site = `http://127.0.0.1:${(fixture.address() as { port: number }).port}`;
const directory = mkdtempSync(join(tmpdir(), 'waymark-downloads-e2e-'));
const config: AppConfig = {
  settingsFile: join(directory, 'settings.json'),
  server: { host: '127.0.0.1', port: 0 },
  browser: { executablePath: 'auto', userDataDir: join(directory, 'profile'), headless: true, settleMs: 20, readLimit: 10000, systemPasteSettleMs: 20,
    ambientMouse: { enabled: false, minPauseMs: 1000, maxPauseMs: 2000, marginPx: 40 }, mouse: { minSteps: 1, maxSteps: 2, minDelayMs: 1, maxDelayMs: 2 } },
  downloads: { directory: join(directory, 'downloads'), maxBytes: 1_000_000 },
  capabilities: { pointer: 'action.pointer.bezier', keyboard: 'action.keyboard.fast', pacing: 'action.pacing.off', challengeOcr: 'challenge.ocr.ddddocr', clipboard: 'action.clipboard.virtual' },
  audit: { directory: join(directory, 'audit'), captureScreenshots: false },
  challenge: { pythonCommand: './.missing/python.exe', pythonFallback: '__missing_python__', timeoutMs: 1000, maxImageBytes: 1000000, maxOcrAttempts: 1, maxAiAttempts: 2, autoSubmit: true }
};
const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), createLocalCapabilities(config));
const agent: Actor = { agent: 'codex', source: 'declared', session: 'downloads', transport: 'mcp-http' };
try {
  await runtime.launch();
  const tab = await runtime.tabs('new', undefined, `${site}/`) as { id: number };
  const page = await runtime.getPage(tab.id);
  const snap = await runtime.snapshot(tab.id);
  const ref = (name: string) => Object.values(snap.refs).find(r => r.name === name)!.ref;
  const tabsBefore = (await runtime.tabs('list') as unknown[]).length;

  // By link ref: the link's address with the tab's HttpOnly session cookie and the browser's own user agent.
  const report = await runAs(agent, () => runtime.download(tab.id, { ref: ref('Q3 report'), inline: true }));
  assert.equal(report.status, 'saved');
  assert.equal(report.name, 'Q3 报告.pdf');
  assert.equal(report.bytes, pdf.length);
  assert.equal(report.contentType, 'application/pdf');
  assert.equal(report.scan, 'not-scanned');
  assert.deepEqual(readFileSync(report.path!), pdf);
  assert.ok(report.path!.startsWith(join(directory, 'downloads')), 'inside the downloads folder');
  assert.ok(Buffer.from(report.base64 ?? '', 'base64').equals(pdf), 'inline bytes (files up to 4 MB) are the file');
  const served = requests.filter(r => r.path.startsWith('/files/q3'));
  assert.equal(served.length, 1);
  assert.equal(served[0].cookie, 'session=s3ss10n-value');
  assert.equal(served[0].ua, await page.evaluate('navigator.userAgent'));
  assert.match(report.url, /token=\*\*\*/, 'the reported address is masked');
  // The page did not navigate, open a tab or see a click.
  assert.equal(page.url(), `${site}/`);
  assert.equal(await page.evaluate('window.ran'), 0);
  assert.equal((await runtime.tabs('list') as unknown[]).length, tabsBefore);
  console.log(`by ref: ${report.name}, ${report.bytes} bytes with the tab's HttpOnly cookie; the page was not touched`);

  // Inline bytes and reading in parts give the same file.
  const small = await runtime.download(tab.id, { url: '/files/tool', inline: true });
  assert.equal(small.name, 'setup.bat');
  assert.equal(small.executable, true);
  assert.equal(Buffer.from(small.base64!, 'base64').toString(), '@echo off\r\necho never run\r\n');
  const first = await runtime.readDownload(report.id, 0, 100000);
  const rest = await runtime.readDownload(report.id, 100000, 4 * 1024 * 1024);
  assert.deepEqual(Buffer.concat([Buffer.from(first.base64, 'base64'), Buffer.from(rest.base64, 'base64')]), pdf);
  assert.equal(rest.done, true);

  // Refusals: not a link, over the owner's limit, a blob address, and while the user has paused automation.
  await assert.rejects(() => runtime.download(tab.id, { ref: ref('Build file in page') }), /is not a link with an address/);
  await assert.rejects(() => runtime.download(tab.id, { url: '/files/big' }), /larger than the 1000000-byte limit|more than the 1000000-byte limit/);
  await assert.rejects(() => runtime.download(tab.id, { url: 'blob:' + site + '/x' }), /Only http and https/);
  await assert.rejects(() => runtime.download(tab.id, { url: '/files/tool', ref: 'e1' }), /either url .*, ref, or a target query/);
  runtime.setPaused(true);
  await assert.rejects(() => runtime.download(tab.id, { url: '/files/tool' }), /paused automation/);
  await assert.rejects(runtime.listDownloads(), /paused automation/);
  await assert.rejects(() => runtime.readDownload(report.id), /paused automation/);
  runtime.setPaused(false);
  assert.deepEqual((await runtime.listDownloads()).map(r => r.id).sort(), [report.id, small.id].sort());
  assert.deepEqual(readdirSync(join(directory, 'downloads')).sort(), [report.id, small.id].sort(), 'refused downloads left nothing behind');

  // The ledger: who downloaded what (masked address, name, size, hash, scan); never content, cookies or link tokens.
  const entry = runtime.audit.list(50, e => e.action === 'download' && e.status === 'success').find(e => (e.detail as any).id === report.id)!;
  assert.equal(entry.actor?.agent, 'codex');
  assert.equal((entry.detail as any).sha256, report.sha256);
  await runtime.audit.flush();
  const ledger = readFileSync(join(config.audit.directory, 'events.jsonl'), 'utf8');
  for (const secret of ['s3ss10n-value', 'link-token-123', 'never run', pdf.subarray(0, 200).toString('base64')]) assert.equal(ledger.includes(secret), false, `${secret} in the ledger`);
  // Not a link, over the limit, a blob address. Malformed calls and calls while paused are refused before they start, like other tools.
  assert.equal(runtime.audit.list(50, e => e.action === 'download' && e.status === 'failure').length, 3);

  await runtime.deleteDownload(small.id);
  assert.deepEqual((await runtime.listDownloads()).map(r => r.id), [report.id]);
  console.log('DOWNLOADS E2E PASS: by ref and url with the session cookie, isolated folder, limits, no page side effects, refused while paused, ledger without content or secrets');
} finally {
  await runtime.close();
  fixture.close();
  removeDir(directory);
}
