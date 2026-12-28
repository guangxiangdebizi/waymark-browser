import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { browserPidOf } from '../src/browser/engine/ownedProcess.js';
import { closedMessage } from '../src/browser/PageRef.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';
import { callSignal, withCallSignal } from '../src/core/callSignal.js';
import { withDeadline } from '../src/core/deadline.js';
import { WaymarkError } from '../src/errors.js';
import { host } from '../src/platform.js';
import { installed, netRuntime } from './fixtures/netRuntime.js';
import { removeDir } from './fixtures/removeDir.js';

// #283: how long a caller waits for the browser to come back, and how long bringing it back may take, are two things.
const fakeContext = () => Object.assign(new EventEmitter(), { pages: () => [], browser: () => undefined, close: async () => undefined }) as never;

/** Server mode with a browser that `start` stands for; the first one is lost at once. */
function lostBrowser(t: TestContext, start: (n: number) => Promise<unknown>, inside: (lose: () => void) => void = lose => lose()) {
  const root = mkdtempSync(join(tmpdir(), 'wm-283-')), config = loadConfig('server', { quiet: true });
  t.after(() => removeDir(root));
  config.settingsFile = join(root, 'settings.json');
  Object.assign(config.browser, { userDataDir: join(root, 'profile') });
  config.browser.ambientMouse.enabled = false;
  config.audit = { directory: join(root, 'audit') };
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), createLocalCapabilities(config));
  const { s, conn } = runtime as unknown as { s: any; conn: any };
  let starts = 0;
  conn.launchServerChromium = async () => { await start(++starts); return { context: fakeContext(), executablePath: '' }; };
  s.context = fakeContext();
  inside(() => conn.connectionLost(s.context));
  return { s, launch: () => conn.launch() as Promise<void>, starts: () => starts };
}
const degraded = async (work: Promise<unknown>) => {
  const error = await work.then(() => assert.fail('it should have been refused'), (e: unknown) => e) as WaymarkError;
  assert.equal(error.code, 'BROWSER_DEGRADED', error.message);
  return error;
};
/** Lets what was woken by a tick run to its next wait. */
const turns = async () => { for (let i = 0; i < 30; i++) await new Promise(done => setImmediate(done)); };

test('a browser that takes 25 seconds to start is back after one try, and callers hear in time when to come again (#283)', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const { s, launch, starts } = lostBrowser(t, () => new Promise(done => setTimeout(done, 25_000)));
  await turns();
  const first = degraded(launch());
  t.mock.timers.tick(14_800); await turns();
  const refused = await first;
  assert.deepEqual([refused.data.retryAfterMs, refused.data.mayHaveTakenEffect, Boolean(s.connectionFailed)], [1000, false, true]);
  t.mock.timers.tick(1000); await turns();
  // The one that does as it was told waits inside its call and gets the browser.
  const second = launch();
  t.mock.timers.tick(9300); await turns();
  await second;
  assert.deepEqual([starts(), s.connectionFailed], [1, undefined]);
});

test('a caller with less time than the start is told the reason and not that its time is over (#283)', async t => {
  const { launch } = lostBrowser(t, () => new Promise(done => setTimeout(done, 900)));
  const refused = await degraded(withDeadline({ deadlineMs: 500 }, launch));
  assert.equal(refused.data.retryAfterMs, 1000);
  assert.match(refused.message, /Nothing was sent/);
  await withDeadline({ deadlineMs: 5000 }, launch);
});

test('after a try that failed the caller hears when the next one begins (#283)', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const { s, launch, starts } = lostBrowser(t, async n => { if (n === 1) await new Promise(() => undefined); });
  await turns();
  // The folder of the last browser, the start itself and the tabs, each with the time it has at a first start.
  t.mock.timers.tick(94_800); await turns();
  assert.match(s.connectionFailed, /recovery exceeded/);
  t.mock.timers.tick(10_000);
  const refused = await degraded(launch());
  assert.equal(refused.data.retryAfterMs, 20_000);
  assert.match(refused.message, /in 20 s/);
  t.mock.timers.tick(20_000); await turns();
  await launch();
  assert.equal(starts(), 2);
});

test('bringing the browser back does not depend on the call that had opened it (#283)', async t => {
  const given = new AbortController();
  given.abort();
  let signal: AbortSignal | undefined = given.signal;
  // The events of a connection come in the context of the call that made it.
  const { launch } = lostBrowser(t, async () => { signal = callSignal(); }, lose => withCallSignal(given.signal, lose));
  await launch();
  assert.equal(signal, undefined);
});

test('#307: disconnect before page close parks missing server targets without replay', async t => {
  let lose!: () => void;
  const { s, launch } = lostBrowser(t, async () => undefined, run => { lose = run; });
  const context = s.context;
  const page = Object.assign(new EventEmitter(), { context: () => context, url: () => 'https://example.test/', isClosed: () => true });
  s.pages.set(42, page);
  s.pageProfiles.set(42, 'default');
  lose();
  await launch();
  assert.equal(s.parked.get(42)?.url, page.url());
  assert.equal(s.tombstones.has(42), false);
});

for (const profile of ['default', 'anon']) test(`what waits for a browser that ended hears it at once, and the next call has a new one (${profile}, #283)`, { timeout: 120_000, skip: !installed.length }, async t => {
  const site = createServer((req, res) => { if (req.url === '/silent') return; res.setHeader('content-type', 'text/html'); res.end('<!doctype html><title>there</title><button>Go</button>'); });
  await new Promise<void>(done => site.listen(0, '127.0.0.1', done));
  t.after(() => { site.closeAllConnections(); site.close(); });
  const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}`, { runtime, open } = await netRuntime(t);
  const page = await open(`${url}/`, profile), pid = browserPidOf(runtime.livePage(page)!.context())!;
  const outcome = async (work: Promise<unknown>) => { const error = await work.then(() => undefined, (e: unknown) => e) as WaymarkError | undefined; return { code: error?.code, data: error?.data, message: error?.message, at: Date.now() }; };
  const waits = [outcome(runtime.wait(page, { kind: 'text', value: 'never there', timeout: 60_000 })), outcome(runtime.navigateAction(page, 'url', `${url}/silent`, { deadlineMs: 60_000 }))];
  await new Promise(done => setTimeout(done, 700));
  const from = Date.now();
  // It says no when a child was gone before its turn came.
  await host.killProcessTree(pid).catch(() => undefined);
  const [waited, sent] = await Promise.all(waits);
  for (const [name, one] of Object.entries({ waited, sent })) {
    assert.equal(one.code, 'CONNECTION_LOST', `${name}: ${one.message}`);
    assert.ok(one.at - from < 5000, `${name} took ${one.at - from} ms`);
  }
  assert.equal(sent.data?.mayHaveTakenEffect, true, 'the request had left');
  const later = await outcome(runtime.wait(page, { kind: 'time', value: 1 }));
  assert.equal(later.code, undefined, later.message);
  assert.equal(runtime.livePage(page)?.url(), url + '/');
  const again = await open(`${url}/`, profile);
  assert.equal(await runtime.livePage(again)!.title(), 'there');
});

test('why a tab went with its browser is said in words (#283)', () => {
  assert.match(closedMessage({ page: 4, closedAt: new Date().toISOString(), closedBy: { kind: 'crash', cause: 'browser_ended' } }), /Tab 4 was closed because its browser ended 0 s ago/);
});
