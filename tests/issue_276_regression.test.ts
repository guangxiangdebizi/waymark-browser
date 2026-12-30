import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import vm from 'node:vm';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';
import { WaymarkError } from '../src/errors.js';
import { createTranslator, languageCodes } from '../src/i18n.js';
import { createBrowserRunner } from '../src/schedules/browser.js';
import { FAILURES, failureText, PAGE_REFUSED, pageFailure, SITE_BROKEN, thrownFailure, type PageFailed } from '../src/schedules/failure.js';
import { planSchema, ScheduleError, type PagePlan, type Sample } from '../src/schedules/plan.js';
import { Scheduler } from '../src/schedules/scheduler.js';
import { ScheduleStore } from '../src/schedules/store.js';
import { Notifications } from '../src/tasks/Notifications.js';
import { removeDir } from './fixtures/removeDir.js';

// #276: a schedule that failed says whether the site, the address or this computer's own line was the reason.

test('#276: the way to the site gives each kind of failure a code and a sentence of its own', () => {
  const told = (facts: Parameters<typeof pageFailure>[0]) => { const failure = pageFailure(facts)!; return [failure.code, failure.message]; };
  assert.deepEqual(told({ httpStatus: 502 }), ['HTTP_502', 'The site answered 502: something is wrong on its side.']);
  assert.deepEqual(told({ httpStatus: 404 }), ['HTTP_404', 'The site answered 404 and did not give the page.']);
  assert.deepEqual(told({ layer: 'dns', netError: 'ERR_NAME_NOT_RESOLVED' }), ['NAME_NOT_RESOLVED', 'No server was found for this address. The address may be wrong, or the name service has a problem (ERR_NAME_NOT_RESOLVED).']);
  assert.deepEqual(told({ layer: 'connect', netError: 'ERR_INTERNET_DISCONNECTED' }), ['OFFLINE', 'This computer has no connection, so the page was not opened (ERR_INTERNET_DISCONNECTED).']);
  assert.deepEqual(told({ layer: 'connect', netError: 'ERR_CONNECTION_REFUSED' }), ['UNREACHABLE', 'The site could not be reached (ERR_CONNECTION_REFUSED).']);
  assert.equal(told({ layer: 'proxy', netError: 'ERR_PROXY_CONNECTION_FAILED' })[0], 'PROXY_FAILED');
  assert.equal(told({ layer: 'tls', netError: 'ERR_CERT_DATE_INVALID' })[0], 'TLS_FAILED');
  assert.equal(told({ layer: 'page', netError: 'ERR_FAILED' })[0], 'NOT_OPENED');
  assert.equal(pageFailure({ httpStatus: 200 }), undefined);
  assert.equal(thrownFailure(new WaymarkError('HOST_STARVED', 'slow', { layer: 'connect', netError: 'ERR_TIMED_OUT' })), undefined, 'a slow computer keeps its own name');
  assert.equal(thrownFailure(new WaymarkError('TIMEOUT', 'x', { layer: 'connect', netError: 'ERR_TIMED_OUT' }))?.code, 'UNREACHABLE');
});

test('#276: the console, the message and the record say the same, in every language', () => {
  for (const locale of languageCodes) {
    const I = createTranslator(locale), page: any = { WaymarkI18n: I, document: { addEventListener: () => undefined }, addEventListener: () => undefined, URL, Intl };
    page.window = page;
    for (const file of ['labels.js', 'patch.js', 'console-list.js', 'console-drafts.js', 'console-when.js', 'console-schedules.js']) vm.runInNewContext(readFileSync(`src/app/shell/${file}`, 'utf8'), page);
    if (locale !== 'zh-CN') for (const key of [...Object.values(FAILURES), SITE_BROKEN, PAGE_REFUSED]) assert.ok(I.has(key), `${locale}: ${key}`);
    for (const code of [...Object.keys(FAILURES), 'HTTP_502', 'HTTP_404']) {
      const run = { status: 'failed', code, netError: code.startsWith('HTTP') ? undefined : 'ERR_X', message: 'the words of the record' }, said = failureText(I.t, run);
      assert.ok(said && !/\{\d\}/.test(said), `${locale} ${code}`);
      assert.equal(page.WaymarkSchedules.why(run), said, `${locale} ${code}: src/schedules/failure.ts and console-schedules.js`);
    }
    assert.equal(page.WaymarkSchedules.why({ status: 'failed', message: 'the words of the record' }), 'the words of the record');
  }
});

const base = { enabled: true, time: '01:00', timezone: 'UTC', days: [1, 2, 3, 4, 5, 6, 7] }, HOUR = 3600_000, START = Date.parse('2026-12-21T00:30:00.000Z');
const hourly = planSchema.parse({ ...base, name: 'page', url: 'https://a.example/x', interval: { unit: 'hours', every: 1, anchor: '2026-12-21T00:00:00Z' } }) as PagePlan;

test('#276: the run keeps the code and what the browser said; a slow computer and one without a connection are not the schedule\'s fault', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-276-')), clock = { now: START };
  let error: Error | undefined;
  const store = new ScheduleStore(join(dir, 's.sqlite'), () => 'exit');
  const scheduler = new Scheduler(store, async (): Promise<Sample> => { if (error) throw error; return { title: 't', text: 'some text', url: 'https://a.example/x' }; }, undefined, () => true, () => clock.now, 60_000, { gapMs: 0, jitter: 0 });
  t.after(async () => { await scheduler.stop(); removeDir(dir); });
  const id = store.save(hourly, START);
  const next = async (thrown?: Error) => { error = thrown; clock.now += HOUR; scheduler.tick(); while (scheduler.running()) await new Promise(done => setTimeout(done, 5)); return store.history(id, 1)[0]; };
  const broken = await next(pageFailure({ httpStatus: 502 }));
  assert.deepEqual([broken.status, broken.code, broken.message, 'netError' in broken], ['failed', 'HTTP_502', 'The site answered 502: something is wrong on its side.', false]);
  const starved = await next(new WaymarkError('HOST_STARVED', 'too slow'));
  assert.deepEqual([starved.code, /This computer is overloaded; the page is not at fault\./.test(starved.message!)], ['HOST_STARVED', true]);
  for (let hour = 0; hour < 6; hour++) {
    const offline = await next(pageFailure({ layer: 'connect', netError: 'ERR_INTERNET_DISCONNECTED' }));
    assert.deepEqual([offline.status, offline.code, offline.netError], ['failed', 'OFFLINE', 'ERR_INTERNET_DISCONNECTED'], 'it is tried again every hour');
  }
  assert.equal((await next()).status, 'succeeded');
});

test('#276: the message on the phone is in the person\'s language and names the reason', async () => {
  const sent: string[] = [];
  for (const [locale, want] of [['zh-CN', '网站返回了 502：网站那边出了错。'], ['en', 'The site answered 502: something is wrong on its side.']]) {
    const it = new Notifications({ options: () => ({ channels: [{ name: 'me', type: 'generic', url: 'https://hook.example/' }] }) as never, notifier: () => ({ notify: async ({ lines }: { lines: string[] }) => { sent.push(...lines); return { ok: true }; } }) as never,
      audit: { record: () => undefined } as never, base: 'http://127.0.0.1:1', t: () => createTranslator(locale).t, taskOf: () => undefined, siteOf: () => undefined });
    it.onRun({ ...hourly, id: 'p' }, { run: 'r', at: '', status: 'failed', trigger: 'scheduled', code: 'HTTP_502', message: 'The site answered 502.' });
    it.flush(); await it.settled(); it.close();
    assert.ok(sent.at(-1)!.endsWith(want), sent.at(-1));
  }
});

async function lab(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-276-run-')), config = { ...loadConfig('server', { quiet: true }) };
  Object.assign(config.browser, { headless: true, userDataDir: join(dir, 'profile'), restoreWorkspace: false, settleMs: 20, showAgentPointer: false });
  config.browser.ambientMouse.enabled = false;
  Object.assign(config.audit, { directory: join(dir, 'audit'), captureScreenshots: false });
  Object.assign(config.challenge, { ocrPrewarm: 'off', maxOcrAttempts: 0 });
  config.network = { ...config.network, checkEgress: false } as typeof config.network;
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), createLocalCapabilities(config));
  const server = createServer((req, res) => { const status = Number(req.url!.slice(1)) || 200; res.writeHead(status, { 'content-type': 'text/html' }).end(`<!doctype html><title>Page</title><h1>${status === 200 ? 'Prices' : 'Internal Server Error'}</h1><p>The numbers of today, in words enough for a page.</p>`); });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(async () => { await runtime.close(); server.closeAllConnections(); server.close(); await removeDir(dir); });
  const collect = createBrowserRunner(runtime);
  return { runtime, origin: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    run: (url: string) => collect({ id: 'x', name: 'x', url }, new AbortController().signal).then(() => ['content'], (error: PageFailed) => { assert.ok(error instanceof ScheduleError, String(error)); return [error.code, error.netError]; }) };
}

test('#276: a site that is down, an address that does not exist and a computer without a connection are told apart by the browser', { timeout: 120_000 }, async t => {
  const { runtime, origin, run } = await lab(t);
  assert.deepEqual(await run(`${origin}/200`), ['content']);
  assert.deepEqual(await run(`${origin}/502`), ['HTTP_502', undefined]);
  assert.deepEqual(await run(`${origin}/500`), ['HTTP_500', undefined], 'the words of an error page are not what was wanted');
  assert.deepEqual(await run(`${origin}/404`), ['HTTP_404', undefined]);
  const gone = createServer(); await new Promise<void>(done => gone.listen(0, '127.0.0.1', done));
  const { port } = gone.address() as { port: number }; await new Promise(done => gone.close(done));
  assert.deepEqual(await run(`http://127.0.0.1:${port}/`), ['UNREACHABLE', 'ERR_CONNECTION_REFUSED']);
  const { id } = await runtime.tabs('new') as { id: number }, context = (await runtime.getPage(id)).context();
  // Some DNS proxies return their own 502 page even for .invalid. Inject the network error at the browser boundary.
  await context.route('http://no-such-host.invalid/**', route => route.abort('namenotresolved'));
  assert.deepEqual(await run('http://no-such-host.invalid/'), ['NAME_NOT_RESOLVED', 'ERR_NAME_NOT_RESOLVED']);
  await context.setOffline(true);
  assert.deepEqual(await run('http://127.0.0.1/'), ['OFFLINE', 'ERR_INTERNET_DISCONNECTED']);
});
