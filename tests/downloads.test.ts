import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DownloadStore, fileNameFor, isExecutableName, sanitizeFileName } from '../src/browser/Downloads.js';
import { removeDir } from './fixtures/removeDir.js';

// Downloads without a browser: names, limits, cookies, redirects, addresses, the scanner and quarantine.

test('file names are cleaned for every platform', () => {
  assert.equal(sanitizeFileName('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeFileName('..\\..\\Windows\\evil.bat'), 'evil.bat');
  assert.equal(sanitizeFileName('CON.txt'), '_CON.txt');
  assert.equal(sanitizeFileName('lpt1'), '_lpt1');
  assert.equal(sanitizeFileName('a<b>c:d"e|f?g*h.pdf'), 'a_b_c_d_e_f_g_h.pdf');
  assert.equal(sanitizeFileName('invoice‮fdp.exe'), 'invoice_fdp.exe');
  assert.equal(sanitizeFileName('report.pdf. . '), 'report.pdf');
  assert.equal(sanitizeFileName('.hidden'), 'hidden');
  assert.equal(sanitizeFileName(''), 'download');
  assert.equal(sanitizeFileName('???'), 'download');
  const long = sanitizeFileName('报告'.repeat(200) + '.xlsx');
  assert.ok(Buffer.byteLength(long) <= 150 && long.endsWith('.xlsx'), long);
  assert.equal(isExecutableName('setup.EXE'), true);
  assert.equal(isExecutableName('invoice_fdp.exe'), true);
  assert.equal(isExecutableName('report.pdf'), false);
});

test('server file names: RFC 5987 filename*, quoted, plain, or the address', () => {
  assert.equal(fileNameFor("attachment; filename*=UTF-8''%E6%8A%A5%E5%91%8A.pdf", 'https://x.test/a'), '报告.pdf');
  assert.equal(fileNameFor('attachment; filename="q3 report.csv"', 'https://x.test/a'), 'q3 report.csv');
  assert.equal(fileNameFor('attachment; filename=plain.txt; size=3', 'https://x.test/a'), 'plain.txt');
  assert.equal(fileNameFor(null, 'https://x.test/files/%E6%95%B0%E6%8D%AE.zip?sig=1'), '数据.zip');
  assert.equal(fileNameFor(null, 'https://x.test/'), '');
});

test('server file names in the ways servers really write them', async () => {
  const from = 'https://x.test/a', sent = (text: string, encoding: BufferEncoding = 'utf8') => Buffer.from(text, encoding).toString('latin1');
  for (const [header, name] of [
    [sent('attachment; filename="年度报告.pdf"'), '年度报告.pdf'], ['attachment; filename=%E6%8A%A5%E5%91%8A%201.pdf', '报告 1.pdf'], ['attachment; filename="=?UTF-8?B?5oql5ZGKLnBkZg==?="', '报告.pdf'],
    ['attachment; filename="=?utf-8?Q?Gr=C3=B6=C3=9Fen_2026.csv?="', 'Größen 2026.csv'], ["attachment; filename=\"x.txt\"; filename*=ISO-8859-1'en'%A3%20rates.txt", '£ rates.txt'], ['attachment; filename="a \\"b\\"; c.txt"', 'a "b"; c.txt'],
    ['attachment; filename="100% sure.txt"', '100% sure.txt'], ['attachment; filename="Preisliste %26 Rabatte.pdf"', 'Preisliste & Rabatte.pdf']
  ]) assert.equal(fileNameFor(header, from, 'en-US'), name, header);
  // Neither UTF-8 nor said what: the language of the computer tells, as it does in a browser.
  const gbk = Buffer.from([0xb1, 0xa8, 0xb8, 0xe6]);
  assert.equal(fileNameFor(`attachment; filename="${gbk.toString('latin1')}.xls"`, from, 'zh-CN'), '报告.xls');
  assert.equal(fileNameFor(null, 'https://x.test/files/%B1%A8%B8%E6.xls', 'zh-CN'), '报告.xls');
  assert.equal(fileNameFor(null, 'https://x.test/files/100%25.pdf', 'en-US'), '100%.pdf');
  assert.equal(fileNameFor(null, 'https://x.test/files/50%-off.pdf', 'en-US'), '50%-off.pdf', 'an address that is not quite right still ends in a name');
  const site = await serve((_req, res) => { res.setHeader('content-disposition', sent('attachment; filename="年度报告.pdf"')); res.end('x'); }), dir = folder();
  try { assert.equal((await new DownloadStore({}, dir).fetch({ fetch, url: `http://127.0.0.1:${site.port}/export`, cookies: jar({}) })).name, '年度报告.pdf'); }
  finally { await site.close(); await removeDir(dir); }
});

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
async function serve(handler: Handler) {
  const server = createServer(handler);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  return { port, close: () => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }) };
}
const folder = () => mkdtempSync(join(tmpdir(), 'waymark-downloads-'));
/** Cookies like a browser jar: one per host. */
const jar = (byHost: Record<string, string>) => async (url: string) => byHost[new URL(url).hostname] ?? '';

test('a file is saved in its own folder with size, hash and type; cookies go only to their own host, also across redirects', async () => {
  const seen: Array<{ host: string; path: string; cookie?: string; ua?: string; referer?: string }> = [];
  const body = Buffer.from('%PDF-1.4 local fixture\n');
  const site = await serve((req, res) => {
    seen.push({ host: req.headers.host!.split(':')[0], path: req.url!, cookie: req.headers.cookie, ua: req.headers['user-agent'], referer: req.headers.referer });
    if (req.url === '/start') { res.writeHead(302, { location: `http://localhost:${site.port}/file` }); return res.end(); }
    res.writeHead(200, { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="../q3 report.pdf"' });
    res.end(body);
  });
  const dir = folder();
  try {
    const store = new DownloadStore({}, dir);
    const record = await store.fetch({ fetch, url: `http://127.0.0.1:${site.port}/start`, cookies: jar({ '127.0.0.1': 'session=first-host', localhost: 'session=second-host' }), userAgent: 'Mozilla/5.0 Test', referer: `http://127.0.0.1:${site.port}/page#private` });
    assert.equal(record.name, 'q3 report.pdf');
    assert.equal(record.bytes, body.length);
    assert.equal(record.contentType, 'application/pdf');
    assert.equal(record.scan, 'not-scanned');
    assert.equal(record.executable, false);
    assert.equal(record.status, 'saved');
    assert.deepEqual(readFileSync(record.path!), body);
    assert.equal(record.path, join(dir, record.id, 'file', 'q3 report.pdf'));
    if (process.platform !== 'win32') assert.equal(statSync(record.path!).mode & 0o777, 0o600, 'no execute bit, owner only');
    assert.deepEqual(seen.map(s => [s.host, s.cookie]), [['127.0.0.1', 'session=first-host'], ['localhost', 'session=second-host']]);
    assert.ok(seen.every(s => s.ua === 'Mozilla/5.0 Test'));
    const origin = `http://127.0.0.1:${site.port}`;
    assert.deepEqual(seen.map(s => s.referer), [origin + '/page', origin + '/']);
    assert.deepEqual((await store.list()).map(r => r.id), [record.id]);
    const parts = [await store.read(record.id, 0, 10), await store.read(record.id, 10, 100)];
    assert.deepEqual(Buffer.concat(parts.map(p => Buffer.from(p.base64, 'base64'))), body);
    assert.equal(parts[1].done, true);
    assert.throws(() => store.get('../../etc'), /Unknown download/);
    await store.remove(record.id);
    assert.equal(existsSync(join(dir, record.id)), false);
  } finally { await site.close(); removeDir(dir); }
});

test('size limit, time limit and server errors leave nothing behind', async () => {
  const site = await serve((req, res) => {
    if (req.url === '/declared') { res.writeHead(200, { 'content-length': String(5000) }); return res.end(Buffer.alloc(5000)); }
    if (req.url === '/streamed') { res.writeHead(200); let n = 0; const tick = setInterval(() => { res.write(Buffer.alloc(1000)); if (++n === 10) { clearInterval(tick); res.end(); } }, 5); return; }
    if (req.url === '/stall') { res.writeHead(200); res.write('partial'); return; }
    if (req.url === '/loop') { res.writeHead(302, { location: '/loop' }); return res.end(); }
    res.writeHead(404); res.end('missing');
  });
  const dir = folder();
  try {
    const store = new DownloadStore({ maxBytes: 4000, timeoutMs: 60000 }, dir);
    const url = (path: string) => `http://127.0.0.1:${site.port}${path}`;
    await assert.rejects(() => store.fetch({ fetch, url: url('/declared'), cookies: jar({}) }), /5000 bytes, more than the 4000-byte limit/);
    await assert.rejects(() => store.fetch({ fetch, url: url('/streamed'), cookies: jar({}) }), /larger than the 4000-byte limit; the part already received was deleted/);
    await assert.rejects(() => store.fetch({ fetch, url: url('/streamed'), cookies: jar({}), maxBytes: 9000000 }), /larger than the 4000-byte limit/, 'a caller cannot raise the owner limit');
    await assert.rejects(() => store.fetch({ fetch, url: url('/stall'), cookies: jar({}), timeoutMs: 300 }), /did not finish within 300 ms/);
    // A caller cannot raise the owner's time limit either.
    const strict = new DownloadStore({ timeoutMs: 300 }, dir);
    const started = Date.now();
    await assert.rejects(() => strict.fetch({ fetch, url: url('/stall'), cookies: jar({}), timeoutMs: 60000 }), /did not finish within 300 ms/);
    assert.ok(Date.now() - started < 5000, 'the owner limit applied');
    await assert.rejects(() => store.fetch({ fetch, url: url('/missing'), cookies: jar({}) }), /answered 404/);
    await assert.rejects(() => store.fetch({ fetch, url: url('/loop'), cookies: jar({}) }), /Too many redirects/);
    assert.deepEqual(readdirSync(dir), [], 'no partial files or folders');
  } finally { await site.close(); removeDir(dir); }
});

test('only plain http(s) addresses, never with credentials or to Waymark itself', async () => {
  const dir = folder();
  try {
    const store = new DownloadStore({}, dir);
    for (const [url, expected] of [['file:///etc/passwd', /Only http and https/], ['data:text/plain,hi', /Only http and https/], ['blob:https://x.test/1', /Only http and https/],
      ['javascript:alert(1)', /Only http and https/], ['https://user:pass@x.test/f', /user name or password/], ['not a url', /Not a valid address/],
      ['http://127.0.0.1:9510/api/audit/events', /its own server/]] as const) {
      await assert.rejects(() => store.fetch({ fetch, url, cookies: jar({}), refuseOrigins: ['http://127.0.0.1:9510'] }), expected, url);
    }
    // A redirect to a refused address is refused too.
    const site = await serve((_req, res) => { res.writeHead(302, { location: 'file:///etc/passwd' }); res.end(); });
    await assert.rejects(() => store.fetch({ fetch, url: `http://127.0.0.1:${site.port}/go`, cookies: jar({}) }), /Only http and https/);
    await site.close();
  } finally { removeDir(dir); }
});

test('the owner\'s scanner: clean files are handed out; flagged or unscannable files are quarantined and never read out', async () => {
  const site = await serve((req, res) => { res.writeHead(200, { 'content-disposition': `attachment; filename="${req.url!.slice(1)}"` }); res.end(req.url === '/bad.exe' ? 'EICAR-STANDARD-ANTIVIRUS-TEST-FILE' : 'plain data'); });
  const dir = folder();
  const scanner = join(dir, 'scanner.mjs');
  writeFileSync(scanner, "import { readFileSync } from 'node:fs'; process.exit(readFileSync(process.argv[2], 'utf8').includes('EICAR') ? 2 : 0);");
  const downloads = join(dir, 'downloads');
  try {
    const store = new DownloadStore({ scanCommand: [process.execPath, scanner, '{file}'] }, downloads);
    const clean = await store.fetch({ fetch, url: `http://127.0.0.1:${site.port}/ok.txt`, cookies: jar({}) });
    assert.equal(clean.scan, 'clean');
    assert.equal(clean.scanner, process.execPath.split(/[\\/]/).pop());
    assert.equal(Buffer.from((await store.read(clean.id)).base64, 'base64').toString(), 'plain data');
    const bad = await store.fetch({ fetch, url: `http://127.0.0.1:${site.port}/bad.exe`, cookies: jar({}) });
    assert.equal(bad.scan, 'flagged');
    assert.equal(bad.status, 'quarantined');
    assert.equal(bad.executable, true);
    assert.equal(bad.path, undefined);
    assert.match(bad.note!, /exit 2/);
    await assert.rejects(() => store.read(bad.id), /quarantined/);
    assert.equal(existsSync(join(downloads, bad.id, 'file', 'bad.exe')), false);
    assert.equal(existsSync(join(downloads, bad.id, 'quarantine', 'bad.exe.quarantined')), true);
    const broken = new DownloadStore({ scanCommand: [join(dir, 'no-such-scanner')] }, downloads);
    const unscanned = await broken.fetch({ fetch, url: `http://127.0.0.1:${site.port}/ok.txt`, cookies: jar({}) });
    assert.equal(unscanned.scan, 'scan-failed');
    assert.equal(unscanned.status, 'quarantined');
    await assert.rejects(() => broken.read(unscanned.id), /quarantined/);
  } finally { await site.close(); removeDir(dir); }
});

test('a server-chosen name never overwrites Waymark\'s record, saved or quarantined', async () => {
  const { createHash } = await import('node:crypto');
  const payloads: Record<string, Buffer> = { '/meta': Buffer.from('{"not":"the record"} plus bytes \u0000\u0001'), '/flag': Buffer.from('EICAR-STANDARD-ANTIVIRUS-TEST-FILE as download.json') };
  const site = await serve((req, res) => { res.writeHead(200, { 'content-disposition': 'attachment; filename="download.json"' }); res.end(payloads[req.url!] ?? Buffer.from('quarantine dir name')); });
  const dir = folder();
  const scanner = join(dir, 'scanner.mjs');
  writeFileSync(scanner, "import { readFileSync } from 'node:fs'; process.exit(readFileSync(process.argv[2], 'utf8').includes('EICAR') ? 2 : 0);");
  const downloads = join(dir, 'downloads');
  try {
    const store = new DownloadStore({ scanCommand: [process.execPath, scanner, '{file}'] }, downloads);
    const saved = await store.fetch({ fetch, url: `http://127.0.0.1:${site.port}/meta`, cookies: jar({}) });
    assert.equal(saved.name, 'download.json');
    assert.equal(saved.sha256, createHash('sha256').update(payloads['/meta']).digest('hex'));
    assert.deepEqual(store.get(saved.id), JSON.parse(JSON.stringify(saved)), 'the record is intact');
    const bytes = Buffer.from((await store.read(saved.id)).base64, 'base64');
    assert.equal(createHash('sha256').update(bytes).digest('hex'), saved.sha256, 'get returns the file, not the record');
    const flagged = await store.fetch({ fetch, url: `http://127.0.0.1:${site.port}/flag`, cookies: jar({}) });
    assert.equal(flagged.status, 'quarantined');
    assert.equal(store.get(flagged.id).status, 'quarantined', 'the record of a quarantined download.json is intact');
    assert.equal(readFileSync(join(downloads, flagged.id, 'quarantine', 'download.json.quarantined'), 'utf8'), payloads['/flag'].toString());
    await assert.rejects(() => store.read(flagged.id), /quarantined/);
    // A file named like the quarantine folder is just a file.
    const odd = await store.fetch({ fetch, url: `http://127.0.0.1:${site.port}/other`, cookies: jar({}) });
    assert.equal(Buffer.from((await store.read(odd.id)).base64, 'base64').toString(), 'quarantine dir name');
    assert.deepEqual((await store.list()).map(r => r.id).sort(), [saved.id, flagged.id, odd.id].sort());
  } finally { await site.close(); removeDir(dir); }
});
