import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AuditLog } from '../src/audit/AuditLog.js';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { LoopGuard } from '../src/browser/actions/LoopGuard.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';
import { DEFAULT_SAFETY } from '../src/core/safetyTypes.js';
import type { WaymarkError } from '../src/errors.js';
import { removeDir } from './fixtures/removeDir.js';

const PAGES: Record<string, string> = {
  '/a': '<a id="to-b" href="/b">Go to B</a>',
  '/b': '<a id="to-a" href="/a">Go to A</a>',
  '/reload': '<button id="again" onclick="location.reload()">Again</button>'
};

/** Pages too short to scroll, so that no scroll in them makes progress. */
async function withRuntime(work: (kit: { runtime: BrowserRuntime; site: string }) => Promise<void>, engine: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-133-'));
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><title>${req.url}</title><body>${PAGES[req.url!] ?? `<p>Page ${req.url}</p>`}</body>`);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const site = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const config = { ...loadConfig('server', { quiet: true }) };
  Object.assign(config.browser, { headless: true, userDataDir: join(dir, 'profile'), restoreWorkspace: false, settleMs: 20 });
  config.browser.ambientMouse.enabled = false;
  config.settingsFile = join(dir, 'settings.json');
  config.audit.directory = join(dir, 'audit');
  config.audit.captureScreenshots = false;
  config.challenge.ocrPrewarm = 'off';
  config.network = { ...config.network, checkEgress: false } as typeof config.network;
  config.engine = { ...config.engine, ...engine } as typeof config.engine;
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), await createCapabilities(config));
  const reader: Actor = { agent: 'reader', source: 'declared', transport: 'mcp', session: 'reader' } as Actor;
  try { await runAs(reader, () => work({ runtime, site })); }
  finally {
    await runtime.close();
    server.closeAllConnections();
    server.close();
    try { removeDir(dir); } catch { /* files may still be held */ }
  }
}

const outcome = (work: Promise<unknown>) => work.then(() => 'ok', (error: WaymarkError) => error.data?.reason ? `${error.code}:${error.data.reason}` : `${error.code}: ${error.message}`);
const times = async (count: number, act: (index: number) => Promise<string>) => { const all: string[] = []; for (let i = 0; i < count; i++) all.push(await act(i)); return all; };
const ok = (count: number) => Array.from({ length: count }, () => 'ok');

async function readsManyPages({ runtime, site }: { runtime: BrowserRuntime; site: string }) {
  const { id: page } = await runtime.tabs('new', undefined, `${site}/0`) as { id: number };
  const scroll = () => outcome(runtime.act({ page, kind: 'scroll', amount: 300 }));
  assert.deepEqual(await times(6, async index => { await runtime.navigateAction(page, 'url', `${site}/page-${index}`); return await scroll(); }), ok(6), 'one scroll on each page');
  // The same address again is a new document too; within one document the fifth repeat is refused, and stays so.
  await runtime.navigateAction(page, 'reload');
  assert.deepEqual(await times(6, scroll), [...ok(4), 'LOOP_DETECTED:no_progress', 'LOOP_DETECTED:no_progress']);
  await runtime.navigateAction(page, 'url', `${site}/next`);
  assert.equal(await scroll(), 'ok', 'a refusal ends with its document');
}

test('#133: one scroll on each of six pages is no loop; five in one document are', async () => { await withRuntime(readsManyPages); });

test('#133: tabs on an engine shard count per document as well', { timeout: 120_000 }, async () => {
  await withRuntime(readsManyPages, { shards: 2, maxPagesPerShard: 4, workerTimeoutMs: 60_000 });
});

test('#133: a click that opens a document starts its scrolls from zero, and a dry run says the same', async () => {
  await withRuntime(async ({ runtime, site }) => {
    const { id: page } = await runtime.tabs('new', undefined, `${site}/a`) as { id: number };
    const scroll = { page, kind: 'scroll' as const, amount: 300 };
    const preview = async () => (await runtime.act({ ...scroll, dryRun: true }) as { loopCheck: { streak: number; wouldHalt: boolean } }).loopCheck;
    assert.deepEqual(await times(4, () => outcome(runtime.act(scroll))), ok(4));
    assert.deepEqual([(await preview()).streak, (await preview()).wouldHalt], [4, true]);
    await runtime.act({ page, kind: 'click', selector: '#to-b' });
    assert.deepEqual([(await preview()).streak, (await preview()).wouldHalt], [0, false]);
    assert.deepEqual(await times(5, () => outcome(runtime.act(scroll))), [...ok(4), 'LOOP_DETECTED:no_progress']);
    await runtime.navigateAction(page, 'url', `${site}/other`);
    assert.deepEqual([(await preview()).streak, (await preview()).wouldHalt], [0, false], 'a dry run before any write in the new document');
  });
});

test('#133: cycles between two pages, and a click that only loads the same page again, are still loops', async () => {
  await withRuntime(async ({ runtime, site }) => {
    const { id: page } = await runtime.tabs('new', undefined, `${site}/a`) as { id: number };
    const go = (index: number) => outcome(runtime.act({ page, kind: 'click', selector: index % 2 ? '#to-a' : '#to-b' }));
    assert.deepEqual(await times(7, go), [...ok(6), 'LOOP_DETECTED:oscillation']);
    const { id: other } = await runtime.tabs('new', undefined, `${site}/reload`) as { id: number };
    assert.deepEqual(await times(5, () => outcome(runtime.act({ page: other, kind: 'click', selector: '#again' }))), [...ok(4), 'LOOP_DETECTED:no_progress']);
  });
});

test('#133: LoopGuard keeps the streak when it cannot tell the document', () => {
  const guard = new LoopGuard(() => ({ ...DEFAULT_SAFETY, loopHaltAt: 4 }));
  const key = guard.bucketKey('s', 1), act = { page: 1, kind: 'scroll' as const };
  for (let i = 0; i < 4; i++) { guard.checkBefore(key, act, 1, 'one'); guard.recordOutcome(key, act, false, 'same', 'one'); }
  assert.throws(() => guard.checkBefore(key, act, 1, undefined), (error: WaymarkError) => error.data.reason === 'no_progress');
  assert.equal(guard.peek(key, guard.signatureOf(act), 'two').streak, 0);
  assert.throws(() => guard.checkBefore(key, act, 1, 'one'), (error: WaymarkError) => error.data.reason === 'no_progress', 'a look at another document changes nothing');
  assert.deepEqual(guard.checkBefore(key, act, 1, 'two'), {});
  assert.equal(guard.recordOutcome(key, act, false, 'same', 'two').streak, 1);
});
