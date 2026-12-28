import { refAt } from './fixtures/perception.js';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppConfig } from '../src/types.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { removeDir } from './fixtures/removeDir.js';

// Issue #6, second section, against real Chrome and local pages: read in parts and filtered, screenshots at a
// bounded width, fast input only on listed sites, page scripts only when allowed, and malformed refs failing at once.
const lines = Array.from({ length: 1200 }, (_, i) => `Line ${i + 1}: ${i % 97 === 0 ? 'Refund policy applies here' : 'ordinary text for reading'}`);
const fixture = createServer((req, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  if (req.url === '/long') return res.end(`<!doctype html><title>Long</title><body style="margin:0"><pre style="margin:0">${lines.join('\n')}</pre></body>`);
  if (req.url?.endsWith('/form')) return res.end('<!doctype html><title>Form</title><label>Name <input id="name"></label><p id="secret">s3cr3t-page-value</p>');
  res.statusCode = 404; res.end();
});
await new Promise<void>(r => fixture.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(fixture.address() as { port: number }).port}`;
const directory = mkdtempSync(join(tmpdir(), 'waymark-tools-'));
const config: AppConfig = {
  settingsFile: join(directory, 'settings.json'),
  server: { host: '127.0.0.1', port: 0 },
  browser: { executablePath: 'auto', userDataDir: join(directory, 'profile'), headless: true, settleMs: 20, inputRules: [{ origin: '*', tier: 'standard_web' }], readLimit: 1000, systemPasteSettleMs: 20,
    automationViewport: { width: 1280, height: 900 }, fastInputSites: ['/fast/'],
    ambientMouse: { enabled: false, minPauseMs: 1000, maxPauseMs: 2000, marginPx: 40 }, mouse: { minSteps: 1, maxSteps: 2, minDelayMs: 1, maxDelayMs: 2 } },
  capabilities: { pointer: 'action.pointer.bezier', keyboard: 'action.keyboard.human', pacing: 'action.pacing.off', challengeOcr: 'challenge.ocr.ddddocr', clipboard: 'action.clipboard.virtual' },
  audit: { directory: join(directory, 'audit'), captureScreenshots: false },
  challenge: { pythonCommand: './.missing/python.exe', pythonFallback: '__missing_python__', timeoutMs: 1000, maxImageBytes: 1000000, maxOcrAttempts: 1, maxAiAttempts: 2, autoSubmit: true }
};
const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), createLocalCapabilities(config));
const ledger = () => readFileSync(join(config.audit.directory, 'events.jsonl'), 'utf8');
try {
  await runtime.launch();
  const long = await runtime.tabs('new', undefined, `${base}/long`) as { id: number };
  const full = lines.join('\n');

  // read: parts that join up exactly, and grep with real line numbers.
  const first = await runtime.read(long.id);
  assert.equal(first.text, full.slice(0, 1000));
  assert.equal(first.truncated, true);
  assert.equal(first.nextOffset, 1000);
  const second = await runtime.read(long.id, 1000, 'text', { offset: first.nextOffset });
  assert.equal(second.text, full.slice(1000, 2000));
  assert.equal(second.offset, 1000);
  const tail = await runtime.read(long.id, 1000, 'text', { offset: full.length - 10 });
  assert.equal(tail.text, full.slice(-10));
  assert.equal(tail.truncated, false);
  assert.equal(tail.nextOffset, undefined);
  const grep = await runtime.read(long.id, undefined, 'text', { grep: 'refund POLICY' });
  const expected = lines.map((line, i) => ({ line, n: i + 1 })).filter(({ line }) => line.includes('Refund'));
  assert.equal(grep.matches, expected.length);
  assert.equal(grep.text, expected.map(({ line, n }) => `${n}: ${line}`).join('\n'));
  const regex = await runtime.read(long.id, undefined, 'text', { grep: '/^Line 1\\d{3}:/' });
  assert.equal(regex.matches, 201);   // lines 1000 to 1200
  await assert.rejects(() => runtime.read(long.id, undefined, 'text', { grep: '/(/' }), /Invalid grep pattern/);
  console.log(`read: parts join exactly (nextOffset), grep kept ${grep.matches} of ${lines.length} lines with their numbers`);

  // screenshot: a bounded width, png and jpeg, viewport and full page.
  const plain = await runtime.screenshot(long.id) as { width: number; height: number };
  assert.equal(plain.width, 1280);
  for (const options of [{ maxWidth: 600 }, { maxWidth: 600, format: 'jpeg' as const }, { maxWidth: 640, fullPage: true }]) {
    const shot = await runtime.screenshot(long.id, { ...options, inline: true }) as { width: number; height: number; base64: string; bytes: number; format: string; note?: string };
    assert.ok(shot.width <= options.maxWidth && shot.width >= options.maxWidth * 0.9, `${JSON.stringify(options)} gave ${shot.width}px`);
    assert.equal(shot.note, undefined);
    assert.equal(Buffer.from(shot.base64, 'base64').length, shot.bytes);
    if (!options.fullPage) assert.ok(Math.abs(shot.height - Math.round(900 * shot.width / 1280)) <= 2, `aspect ratio kept: ${shot.width}x${shot.height}`);
    else assert.ok(shot.height > shot.width, 'full page is taller than wide');
  }
  await assert.rejects(() => runtime.screenshot(long.id, { maxWidth: 5 }), /maxWidth must be/);
  console.log('screenshot: maxWidth 600/640 kept for png, jpeg and full page; aspect ratio kept');

  // Fast input only where listed; human typing everywhere else.
  const text = 'fast input check 0123456789 abcdefghij';
  const timing: Record<string, { ms: number; keyboard: string }> = {};
  for (const where of ['fast', 'slow']) {
    const tab = await runtime.tabs('new', undefined, `${base}/${where}/form`) as { id: number };
    await runtime.snapshot(tab.id);
    const ref = await refAt(await runtime.getPage(tab.id), '#name');
    const started = Date.now();
    await runtime.act({ page: tab.id, kind: 'type', ref: ref!, value: text });
    const event = runtime.audit.list(5, e => e.action === 'type' && e.pageId === tab.id && e.status === 'success')[0];
    timing[where] = { ms: Date.now() - started, keyboard: event.capabilities!.map(c => c.id).find(id => id.startsWith('action.keyboard'))! };
    assert.equal(await (await runtime.getPage(tab.id)).inputValue('#name'), text);
  }
  assert.equal(timing.fast.keyboard, 'action.keyboard.fast');
  assert.equal(timing.slow.keyboard, 'action.keyboard.human');
  assert.ok(timing.fast.ms * 2 < timing.slow.ms, JSON.stringify(timing));
  console.log(`fast input: ${timing.fast.ms} ms on a listed site, ${timing.slow.ms} ms (human) elsewhere`);

  // Page scripts: refused until allowed; never stored in the ledger, nor their results.
  const form = await runtime.tabs('new', undefined, `${base}/slow/form`) as { id: number };
  const script = 'document.querySelector("#secret").textContent + "-" + document.title';
  await assert.rejects(() => runtime.evaluate(form.id, script), /Page scripts are off.*allowPageScripts/);
  config.browser.allowPageScripts = true;
  const evaluated = await runtime.evaluate(form.id, script) as { result: string };
  assert.equal(evaluated.result, 's3cr3t-page-value-Form');
  const structured = await runtime.evaluate(form.id, '(async () => ({ links: document.links.length, inputs: [...document.querySelectorAll("input")].map(i => i.id) }))()') as { result: unknown };
  assert.deepEqual(structured.result, { links: 0, inputs: ['name'] });
  const largeScript = '({ text: "x".repeat(350000) })';
  let bigErr: { code?: string; data?: { truncated?: boolean; resultLength?: number; limit?: number } } | undefined;
  await assert.rejects(() => runtime.evaluate(form.id, largeScript), (err: any) => { bigErr = err; return err?.code === 'RESULT_TOO_LARGE'; });
  assert.equal(bigErr?.data?.truncated, true);
  assert.equal(bigErr?.data?.resultLength, 350011);
  assert.equal(bigErr?.data?.limit, 1000);
  assert.equal('resultJson' in (bigErr?.data ?? {}), false);
  const largeReply = await runtime.evaluate(form.id, largeScript, { maxChars: bigErr!.data!.resultLength }) as { result: unknown };
  assert.deepEqual(largeReply.result, { text: 'x'.repeat(350000) });
  await assert.rejects(() => runtime.evaluate(form.id, 'new Promise(() => {})', { timeoutMs: 300 }), /did not finish within 300 ms/);
  await assert.rejects(() => runtime.evaluate(form.id, 'throw new Error("boom")'), /boom/);
  await runtime.audit.flush();
  const stored = ledger();
  assert.equal(stored.includes('s3cr3t-page-value'), false, 'a script result was written to the ledger');
  assert.equal(stored.includes('querySelector("#secret")'), false, 'a script was written to the ledger');
  assert.ok(runtime.audit.list(20, e => e.action === 'evaluate' && e.status === 'success').every(e => typeof (e.detail as any).scriptHash === 'string'));
  console.log('page scripts: refused by default; when allowed they return JSON, reject oversized results without slicing JSON and time out; the ledger keeps lengths and hashes only');

  // A malformed ref fails before the step waits for anything, and leaves no started entry.
  const before = runtime.audit.list(500).length;
  const started = Date.now();
  await assert.rejects(() => runtime.act({ page: form.id, kind: 'fill', fields: [{ ref: 'e1=Tom', value: '' }] }), /Invalid ref "e1=Tom"/);
  assert.ok(Date.now() - started < 200, `took ${Date.now() - started} ms`);
  assert.equal(runtime.audit.list(500).length, before);
  console.log('AGENT TOOLS E2E PASS: read offset/grep + screenshot maxWidth + per-site fast input + opt-in page scripts + immediate ref errors');
} finally {
  await runtime.close();
  fixture.close();
  removeDir(directory);
}
