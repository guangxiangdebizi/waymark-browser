import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import express from 'express';
import { AuditLog } from '../src/audit/AuditLog.js';
import type { Actor } from '../src/audit/Actor.js';
import { freeOnDisk, assertDiskRoom } from '../src/browser/hygiene/room.js';
import { placeResult } from '../src/browser/perception/evaluateResult.js';
import { SeenSecrets } from '../src/core/secrets/seenSecrets.js';
import { readBody } from '../src/http/requestBody.js';
import { normalizeWait } from '../src/mcp/normalize.js';
import { createToolWrapper, DEFAULT_TOOL_DEADLINE_MS, keptReplies, resolveToolDeadlineMs } from '../src/mcp/pipeline.js';
import { perceptionHarness } from './fixtures/perception.js';
import { removeDir } from './fixtures/removeDir.js';

// Issue #220: numbers in the tool list decided how much a caller may ask for, and refused a job that needed one document
// of a few million characters. What a call asks for is its own affair; what stops it is the state of this computer.

const CSP = "default-src 'none'; script-src 'self'";
async function browser(t: TestContext) {
  const rows = Array.from({ length: 6000 }, (_, n) => `<li>Printer ${n}</li>`).join('');
  const h = await perceptionHarness(({ url }) => url === '/strict' ? { html: '<title>Sheet</title><body>strict</body>', headers: { 'content-security-policy': CSP } } : { html: `<title>Sheet</title><body><ul>${rows}</ul></body>` },
    config => { config.browser.allowPageScripts = true; });
  // The harness gives every test a folder of its own; downloads belong there and not into the one of this checkout.
  (h.runtime as unknown as { s: { config: { downloads: object }; downloadStore?: unknown } }).s.config.downloads = { directory: join(h.dir, 'downloads') };
  t.after(() => h.close());
  return h;
}
type Harness = Awaited<ReturnType<typeof browser>>;
type Saved = { file: { id: string; name: string; path: string; bytes: number; sha256: string }; resultLength: number; result?: unknown; note?: string };
const actor = (extra: Partial<Actor> = {}): Actor => ({ agent: 'claude-code', session: 's1', sessionSource: 'mcp', transport: 'mcp', ...extra } as Actor);
const caller = (h: Harness, profile: 'full' | 'core') => createToolWrapper({ runtime: h.runtime, identities: {} as never, actorFor: () => actor(), profile });
const textOf = (reply: { content: Array<{ text?: string }> }) => JSON.parse(reply.content[0].text!.split('\n').slice(1, -2).join('\n')) as Record<string, any>;

test('#220: 5,000,000 characters come back whole when they are asked for, and in a file when that is asked for', { timeout: 120_000 }, async t => {
  const h = await browser(t), { id } = await h.open('/strict');
  // Characters of two, three and four bytes, with a pair on every boundary a part could have.
  const make = `Array.from({ length: 625000 }, (_, i) => '价格é' + '\\u{1F5A8}\\u{1F5A8}' + (i % 10)).join('')`, whole = Array.from({ length: 625000 }, (_, i) => '价格é' + '\u{1F5A8}\u{1F5A8}' + (i % 10)).join('');
  assert.equal(whole.length, 5_000_000);
  const tool = caller(h, 'full')('evaluate', async args => await h.runtime.evaluate(id, args.expression as string, args));
  const reply = textOf(await tool({ expression: make, maxChars: 20_000_000 }) as never);
  assert.equal(reply.result === whole, true, 'the same text');
  assert.equal(reply.resultLength, undefined, 'the reply is as it was for a small one');

  const saved = await h.runtime.evaluate(id, make, { save: true }) as Saved;
  assert.equal(saved.result, undefined);
  const bytes = readFileSync(saved.file.path);
  assert.equal(bytes.toString('utf8') === whole, true, 'the file holds the same text');
  assert.deepEqual([saved.file.bytes, saved.file.sha256, saved.file.name], [bytes.length, createHash('sha256').update(bytes).digest('hex'), 'evaluate.txt']);
  assert.ok(JSON.stringify(saved).length < 1000, 'and the reply stays small');
  assert.ok(saved.file.path.startsWith(join(h.dir, 'downloads')), 'the folder of downloads, wherever the owner put it');
  const listed = (await h.runtime.listDownloads()).find(record => record.id === saved.file.id);
  assert.deepEqual([listed?.url, listed?.profile, listed?.scan], ['waymark:evaluate', 'default', 'not-scanned'], 'under the rules for downloads');

  const rows = await h.runtime.evaluate(id, `(async () => ({ rows: Array.from({ length: 3 }, (_, i) => ({ i, name: '打印机' })) }))()`, { save: true }) as Saved;
  assert.equal(rows.file.name, 'evaluate.json');
  assert.deepEqual(JSON.parse(readFileSync(rows.file.path, 'utf8')), { rows: [0, 1, 2].map(i => ({ i, name: '打印机' })) });
  const half = await h.runtime.evaluate(id, `'\\ud83d'`, { save: true }) as Saved;
  assert.equal(JSON.parse(readFileSync(half.file.path, 'utf8')), '\ud83d', 'what UTF-8 has no form for goes as JSON');
});

test('#220: the value is the same whichever way it takes, and without maxChars a long one is refused as before', { timeout: 60_000 }, async t => {
  const h = await browser(t), { id } = await h.open('/strict');
  for (const script of ['1 + 1', '"text"', 'undefined', 'null', '[1, "a", null, { b: [true] }]', '(() => document.title)()', 'async () => ({ title: document.title })', 'var a = 2; a * 21', 'Promise.resolve([1])', 'new Date(0)', 'NaN']) {
    const usual = await h.runtime.evaluate(id, script) as Saved, parts = await h.runtime.evaluate(id, script, { maxChars: 20_000_000 }) as Saved;
    assert.deepEqual(JSON.parse(JSON.stringify(parts.result)), JSON.parse(JSON.stringify(usual.result)), script);
  }
  await assert.rejects(h.runtime.evaluate(id, 'nothing.here', { maxChars: 20_000_000 }), /nothing is not defined/);
  const refused = async (options?: object) => await h.runtime.evaluate(id, '"x".repeat(3000000)', options).then(() => undefined, error => error);
  const usual = await refused(), asked = await refused({ maxChars: 2_500_000 });
  assert.deepEqual([usual.code, usual.data.resultLength, usual.data.limit], ['RESULT_TOO_LARGE', 3_000_002, h.runtime.getConfig().browser.readLimit]);
  assert.deepEqual([asked.code, asked.data.resultLength, asked.data.limit], ['RESULT_TOO_LARGE', 3_000_002, 2_500_000]);
  assert.match(usual.message, /maxChars >= 3000002, or with save: true/);
  assert.ok(JSON.stringify(usual.data).length < 200, 'as small as before');
});

test('#220: a connection with a reply budget gets a long result in parts, and nothing is lost', { timeout: 60_000 }, async t => {
  const h = await browser(t), { id } = await h.open('/strict'), wrap = caller(h, 'core');
  const reply = textOf(await wrap('evaluate', async args => await h.runtime.evaluate(id, args.expression as string, args))({ expression: '"0123456789".repeat(300000)', maxChars: 20_000_000 }) as never);
  let text = reply.result as string, rest = reply.leftOut?.[0]?.rest as string | undefined;
  assert.ok(text.length < 24_000 && rest);
  while (rest) { const part = keptReplies.rest(rest, 'claude-code\0s1', 1_000_000) as Record<string, any>; text += part.text; rest = part.leftOut?.[0]?.rest; }
  assert.equal(text === '0123456789'.repeat(300_000), true);
});

test('#220: read puts all of a page in a file and shows its beginning', { timeout: 60_000 }, async t => {
  const h = await browser(t), { id } = await h.open('/');
  const { text, truncated, nextOffset, file, outcome, totalLength } = await h.runtime.read(id, undefined, 'text', { save: true }) as any;
  assert.deepEqual([outcome, text.length, truncated, nextOffset, file.name], ['content', 1000, true, 1000, 'page.txt']);
  const saved = readFileSync(file.path, 'utf8');
  assert.equal(saved.length, totalLength);
  assert.ok(saved.startsWith(text) && saved.includes('Printer 5999'));
  const html = await h.runtime.read(id, 50, 'html', { save: true }) as any;
  assert.deepEqual([html.text.length, html.file.name], [50, 'page.html']);
});

test('#220: free memory and disk decide, and the answer has the numbers', async () => {
  const chars = 100_000_000, options = { maxChars: chars };
  assert.deepEqual(await placeResult(chars, options, async () => ({ memoryMb: 8000 })), { to: 'reply' });
  const low = await placeResult(chars, options, async () => ({ memoryMb: 900 }));
  assert.equal(low.to, 'file', 'it does not fail, and Waymark stays up');
  assert.match((low as { note: string }).note, /100000000 characters takes about 1145 MB of memory and 900 MB are free/);
  assert.equal((await placeResult(5_000_000, { maxChars: 20_000_000 }, async () => ({ memoryMb: 500 }))).to, 'reply');

  const root = mkdtempSync(join(tmpdir(), 'wm-220-')), folder = join(root, 'not', 'yet', 'there');
  try {
    assert.ok(await freeOnDisk(folder) > 0, 'a folder still to be made is on the disk of its parent');
    await assertDiskRoom(folder, 1000);
    const full = await assertDiskRoom(folder, 900 * 1024 ** 2, async () => 200 * 1024 ** 2).then(() => undefined, error => error);
    assert.deepEqual([full.code, full.data.needBytes, full.data.freeBytes], ['RESULT_TOO_LARGE', 900 * 1024 ** 2, 200 * 1024 ** 2]);
    assert.match(full.message, /needs 900 MB .* has 200 MB free\. Nothing was written/);
    assert.equal(existsSync(folder), false);
  } finally { removeDir(root); }
});

test('#220: no file has a typed password, also where one part ends in the middle of it', async () => {
  const seen = new SeenSecrets(), secret = 'correct-horse-battery';
  seen.note(secret);
  const text = `${'a'.repeat(50)}${secret}${'b'.repeat(80)}\u{1F5A8}${secret}\u{1F5A8}`, want = text.replaceAll(secret, '[hidden]');
  for (const size of [1, 7, 60, 64, 1000]) {
    let got = '';
    for await (const part of seen.scrubParts(text.match(new RegExp(`[^]{1,${size}}`, 'g'))!, () => '[hidden]')) { assert.ok(part.isWellFormed?.() ?? true); got += part; }
    assert.equal(got, want, `parts of ${size}`);
  }
  let plain = '';
  for await (const part of new SeenSecrets().scrubParts(['a', 'b'], () => '')) plain += part;
  assert.equal(plain, 'ab');
});

test('#220: more steps, items, matches and time than the old ceilings', { timeout: 120_000 }, async t => {
  const h = await browser(t), { id } = await h.open('/');
  const batch = await h.runtime.batch({ page: id, steps: Array.from({ length: 40 }, () => ({ kind: 'wait' as const, ms: 0 })), budgetMs: 300_000 });
  assert.deepEqual([batch.ok, batch.completed], [true, 40]);
  const late = await h.runtime.batch({ page: id, steps: [{ kind: 'wait', ms: 600 }, { kind: 'wait', ms: 0 }], budgetMs: 500 });
  assert.match(late.steps.at(-1)!.error!, /budget exceeded \(500 ms\)\. budgetMs gives a batch more time/);
  const steps = Array.from({ length: 40 }, () => ({ kind: 'wait' as const, ms: 0 }));
  assert.equal((await h.runtime.manageScripts({ action: 'save', name: 'long', steps }) as any).script.steps.length, 40);
  assert.equal((await h.runtime.manageScripts({ action: 'run', name: 'long', page: id, budgetMs: 200_000 }) as any).completed, 40);
  const found = await h.runtime.extract(id, { each: 'li', fields: { name: '.' }, maxItems: 6000 });
  assert.equal(found.items.length, 6000);
  assert.equal(normalizeWait({ ms: 45_000 }).value, 45_000, 'a wait was cut to 30 s and still said it had matched');
});

test('#220: a call gets the time it asks for, and the usual limit when it asks for less', () => {
  const extra = 15_000;
  assert.equal(resolveToolDeadlineMs('evaluate', { timeoutMs: 600_000 }), 600_000 + extra);
  assert.equal(resolveToolDeadlineMs('navigate', { readyWhen: { timeoutMs: 200_000 } }), 200_000 + extra);
  assert.equal(resolveToolDeadlineMs('act', { expect: { timeoutMs: 180_000 } }), 180_000 + extra);
  assert.equal(resolveToolDeadlineMs('batch', { budgetMs: 3_600_000 }), 3_600_000 + extra, 'an hour');
  assert.equal(resolveToolDeadlineMs('wait', { for: 'time', value: 240_000 }), 240_000 + extra);
  assert.equal(resolveToolDeadlineMs('read', { scrolls: 500 }), 500 * 4000 + extra, 'a long list has the time its scrolls take');
  assert.equal(resolveToolDeadlineMs('evaluate', { timeoutMs: 5000 }), DEFAULT_TOOL_DEADLINE_MS);
  assert.equal(resolveToolDeadlineMs('evaluate', { timeoutMs: 1e12 }), 2 ** 31 - 1, 'the longest timer there is; a longer one would fire at once');
});

test('#220: a tool call may be as large as the free memory allows; everything else keeps the usual size', async t => {
  let memoryMb = 4000;
  const app = express();
  app.use(readBody(async () => ({ memoryMb })));
  app.post(['/mcp', '/api/settings'], (req, res) => { res.json({ got: req.body.text.length }); });
  app.use((error: { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(error.status ?? 500).json({ refused: true }); });
  const server = createServer(app);
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const send = async (path: string, chars: number) => { const answer = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'x'.repeat(chars) }) }); return { status: answer.status, body: await answer.json() as any }; };
  assert.deepEqual(await send('/mcp', 3_000_000), { status: 200, body: { got: 3_000_000 } });
  assert.equal((await send('/api/settings', 3_000_000)).status, 413);
  memoryMb = 24;
  assert.equal((await send('/mcp', 500_000)).status, 200, 'an ordinary call always fits');
  const refused = await send('/mcp', 3_000_000);
  assert.equal(refused.status, 413);
  assert.match(refused.body.error.message, /larger than the 2 MB that the 24 MB of free memory/);
});

test('#220: the ledger gives as many entries as are asked for, not only those still in memory', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wm-220-')), audit = new AuditLog(root);
  t.after(async () => { await audit.flush(); removeDir(root); });
  for (let n = 0; n < 1500; n++) audit.record({ action: 'click', status: 'success', detail: { n } });
  await audit.flush();
  const all = await audit.latest(5000, event => event.action === 'click');
  assert.deepEqual([all.length, (all[0].detail as any).n, (all.at(-1)!.detail as any).n], [1500, 1499, 0], 'the newest first');
  assert.equal((await audit.latest(10)).length, 10);
});

test('#220: a file that cannot be finished leaves nothing behind', async t => {
  const h = await browser(t), folder = join(h.dir, 'downloads');
  await assert.rejects(h.runtime.downloads.save({ name: 'a.txt', contentType: 'text/plain', source: 'evaluate', bytes: (async function* () { yield Buffer.from('a'); throw new Error('the tab closed'); })() }), /the tab closed/);
  assert.deepEqual(existsSync(folder) ? readdirSync(folder) : [], []);
});
