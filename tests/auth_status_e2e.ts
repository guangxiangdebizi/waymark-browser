import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppConfig } from '../src/types.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { WaymarkError, errorPayload } from '../src/errors.js';
import type { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { removeDir } from './fixtures/removeDir.js';

// auth_status (design E) against real Chrome and a local site whose session is the cookie `sid`, rotated on every
// request, next to a long-lived `logged_in=yes` that outlives it (GitHub's trap). The eight acceptance checks of
// design-E, numbered as there, then the same tool through Waymark's MCP endpoint.
const issued: string[] = [];
const valid = new Set<string>();
const requests: Array<{ path: string; cookie?: string; ua?: string }> = [];
const ACCOUNT = 'tester-acct-e2e';
const fixture = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://fixture');
  requests.push({ path: url.pathname, cookie: req.headers.cookie, ua: req.headers['user-agent'] });
  const sid = /(?:^|; )sid=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
  const issue = () => { const next = `sid-${issued.length + 1}-${Math.random().toString(16).slice(2, 10)}`; issued.push(next); valid.add(next); return next; };
  if (url.pathname === '/do-login') {
    res.writeHead(302, { location: '/account', 'set-cookie': [`sid=${issue()}; Path=/; HttpOnly`, 'logged_in=yes; Max-Age=31536000; Path=/'] });
    return res.end();
  }
  if (url.pathname === '/account') {
    if (!sid || !valid.has(sid)) { res.writeHead(302, { location: '/login?return_to=%2Faccount' }); return res.end(); }
    valid.delete(sid);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': `sid=${issue()}; Path=/; HttpOnly` });
    return res.end(`<!doctype html><meta name="user-login" content="${ACCOUNT}"><title>Account</title><h1>Account of tester</h1>`);
  }
  if (url.pathname === '/login') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<!doctype html><title>Sign in</title><form><input name="u"><input type="password" name="p"></form>'); }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<!doctype html><title>Home</title><h1>Home</h1>');
});
await new Promise<void>(r => fixture.listen(0, '127.0.0.1', r));
const site = `http://127.0.0.1:${(fixture.address() as { port: number }).port}`;
const probe = createServer();
await new Promise<void>(r => probe.listen(0, '127.0.0.1', r));
const port = (probe.address() as { port: number }).port;
await new Promise<void>(r => probe.close(() => r()));

const directory = mkdtempSync(join(tmpdir(), 'waymark-auth-e2e-'));
const config: AppConfig = {
  settingsFile: join(directory, 'settings.json'),
  server: { host: '127.0.0.1', port },
  browser: { executablePath: 'auto', userDataDir: join(directory, 'profile'), headless: true, settleMs: 20, readLimit: 10000, systemPasteSettleMs: 20,
    ambientMouse: { enabled: false, minPauseMs: 1000, maxPauseMs: 2000, marginPx: 40 }, mouse: { minSteps: 1, maxSteps: 2, minDelayMs: 1, maxDelayMs: 2 } },
  auth: { recipes: [{ site: '127.0.0.1', probe: { url: `${site}/account`, loggedIn: { status: 200 }, loggedOut: { redirectTo: '/login' } }, sessionCookies: ['sid'], account: { meta: 'user-login' } }] },
  capabilities: { pointer: 'action.pointer.bezier', keyboard: 'action.keyboard.fast', pacing: 'action.pacing.off', challengeOcr: 'challenge.ocr.ddddocr', clipboard: 'action.clipboard.virtual' },
  audit: { directory: join(directory, 'audit'), captureScreenshots: false },
  challenge: { pythonCommand: './.missing/python.exe', pythonFallback: '__missing_python__', timeoutMs: 1000, maxImageBytes: 1000000, maxOcrAttempts: 1, maxAiAttempts: 2, autoSubmit: true }
};
const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), createLocalCapabilities(config));
const results: unknown[] = [];
const check = async (input: Parameters<BrowserRuntime['authStatus']>[0]) => { const result = await runtime.authStatus(input); results.push(result); return result; };
const accountRequests = () => requests.filter(r => r.path === '/account').length;
/** The last request for /account (Chrome also asks for /favicon.ico in between). */
const lastAccount = () => requests.filter(r => r.path === '/account').at(-1)!;
let server: { close: () => Promise<void> } | undefined;
try {
  await runtime.launch();
  // Sign in in a tab, as a person would; a second tab shows another page.
  const tab = await runtime.tabs('new', undefined, `${site}/do-login`) as { id: number };
  const page = await runtime.getPage(tab.id);
  assert.match(await page.title(), /Account/);
  await runtime.tabs('new', undefined, `${site}/`);
  const tabsBefore = (await runtime.tabs('list') as Array<{ id: number; url: string; title: string }>).map(({ id, url, title }) => ({ id, url, title }));

  // 1. A valid sid: logged_in by the recipe.
  const before1 = accountRequests();
  const signedIn = await check({ sites: ['127.0.0.1'] });
  const one = signedIn.sites[0];
  assert.equal(one.state, 'logged_in', JSON.stringify(signedIn));
  assert.equal(one.method, 'probe:recipe');
  assert.equal(one.confidence, 'high');
  assert.equal(one.evidence, 'GET /account → 200');
  assert.equal(one.session?.cookie, 'sid');
  assert.equal(accountRequests(), before1 + 1, 'one GET');
  assert.equal(lastAccount().ua, await page.evaluate('navigator.userAgent'), 'the browser\'s own user agent');
  console.log('1. valid sid: logged_in by probe:recipe (GET /account → 200)');

  // 4. No tab moved: every tab has the address and title it had.
  const tabsAfter = (await runtime.tabs('list') as Array<{ id: number; url: string; title: string }>).map(({ id, url, title }) => ({ id, url, title }));
  assert.deepEqual(tabsAfter, tabsBefore);
  console.log('4. tabs list unchanged (addresses and titles)');

  // 5. The probe's request rotated sid; the browser got the new one, so the tab is still signed in.
  const probeSid = issued.at(-1)!;
  assert.equal((await page.context().cookies(`${site}/account`)).find(c => c.name === 'sid')?.value, probeSid, 'Set-Cookie written back');
  await runtime.navigateAction(tab.id, 'url', `${site}/account`);
  assert.match((await runtime.read(tab.id)).text, /Account of tester/);
  assert.match(lastAccount().cookie ?? '', new RegExp(`sid=${probeSid}`), 'the tab sent the sid the probe received');
  console.log('5. sid rotated by the probe was written back; the tab is still signed in');

  // 8. Within 60 s the answer is reused (no request); refresh asks again.
  const before8 = accountRequests();
  const again = await check({ sites: ['127.0.0.1'] });
  assert.equal(accountRequests(), before8, 'no request within 60 s');
  assert.equal(again.sites[0].cached, true);
  assert.equal(again.sites[0].state, 'logged_in');
  await check({ sites: ['127.0.0.1'], refresh: true });
  assert.equal(accountRequests(), before8 + 1, 'refresh:true asks the site');
  console.log('8. second call within 60 s answered from cache; refresh:true sent one request');

  // The account name only when asked, never in the ledger.
  const named = await check({ sites: ['127.0.0.1'], account: true, refresh: true });
  assert.equal(named.sites[0].account, ACCOUNT);
  assert.equal((await check({ sites: ['127.0.0.1'] })).sites[0].account, undefined);

  // Left out: recipe sites with cookies (only the fixture: Chrome has no github.com cookies here).
  const defaults = await check({});
  assert.deepEqual(defaults.sites.map(s => s.site), ['127.0.0.1']);

  // 6. mode "cookies": the site gets no request at all.
  const before6 = requests.length;
  const offline = await check({ sites: ['127.0.0.1'], mode: 'cookies' });
  assert.equal(requests.length, before6);
  assert.deepEqual([offline.sites[0].state, offline.sites[0].method, offline.sites[0].confidence], ['logged_in', 'cookies', 'low']);
  console.log('6. mode "cookies": 0 requests to the site');

  // 2. GitHub's trap: sid gone, logged_in=yes (a year long) still there. The site says signed out.
  await page.context().clearCookies({ name: 'sid' });
  const left = await page.context().cookies(`${site}/`);
  assert.deepEqual(left.map(c => c.name), ['logged_in']);
  assert.ok(left[0].expires > Date.now() / 1000 + 300 * 86400);
  const decoy = await check({ sites: ['127.0.0.1'], refresh: true });
  assert.equal(decoy.sites[0].state, 'logged_out', JSON.stringify(decoy));
  assert.equal(decoy.sites[0].evidence, 'GET /account → 302 /login');
  assert.equal(lastAccount().cookie, 'logged_in=yes', 'the probe sent the decoy and only the decoy');
  const decoyOffline = await check({ sites: ['127.0.0.1'], mode: 'cookies' });
  assert.equal(decoyOffline.sites[0].state, 'logged_out');
  console.log('2. only logged_in=yes left: logged_out (GET /account → 302 /login)');

  // 7. Paused by the user: PAUSED, and nothing is sent.
  const before7 = requests.length;
  runtime.setPaused(true);
  try {
    await assert.rejects(() => runtime.authStatus({ sites: ['127.0.0.1'], refresh: true }), (error: unknown) => error instanceof WaymarkError && error.code === 'PAUSED' && errorPayload(error).code === 'PAUSED');
  } finally { runtime.setPaused(false); }
  assert.equal(requests.length, before7);
  console.log('7. paused: PAUSED, no request');

  // 3. No cookie value in any result, nor in the ledger; the account name not in the ledger either.
  const serialized = JSON.stringify(results);
  await runtime.audit.flush();
  const ledger = readFileSync(join(config.audit.directory, 'events.jsonl'), 'utf8');
  assert.ok(issued.length >= 5);
  for (const value of issued) {
    assert.equal(serialized.includes(value), false, `${value} in a result`);
    assert.equal(ledger.includes(value), false, `${value} in the ledger`);
  }
  assert.equal(/"yes"|=yes/.test(serialized), false, 'the decoy value in a result');
  assert.equal(ledger.includes(ACCOUNT), false, 'the account name in the ledger');
  const entries = runtime.audit.list(200, event => event.action === 'auth.check');
  assert.ok(entries.length >= 8);
  for (const entry of entries) {
    assert.equal(typeof entry.durationMs, 'number');
    for (const item of (entry.detail as { sites: Array<Record<string, unknown>> }).sites) assert.deepEqual(Object.keys(item).sort().filter(key => key !== 'method'), ['site', 'state']);
  }
  console.log(`3. ${issued.length} sid values and the account name: in no result and not in the ledger`);

  // Through MCP: the tool is registered, answers like the runtime, PAUSED keeps its code, mcp.call counts sites only.
  const { startServer } = await import('../src/server.js');
  const challenges = { list: () => [], command: async () => [], prepare: () => undefined } as unknown as ChallengeBroker;
  server = await startServer(config, runtime, challenges);
  const call = async (args: Record<string, unknown>) => {
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-03-26', 'x-waymark-agent': 'codex', 'x-waymark-session': 'auth-e2e' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'auth_status', arguments: args } })
    });
    const text = await response.text();
    const data = (response.headers.get('content-type') ?? '').includes('event-stream') ? text.split('\n').find(line => line.startsWith('data:'))!.slice(5) : text;
    const reply = JSON.parse(data);
    const content: string = reply.result.content[0].text;
    return { isError: Boolean(reply.result.isError), body: JSON.parse(content.slice(content.indexOf('\n') + 1, content.lastIndexOf('\n[END_UNTRUSTED_PAGE_CONTENT'))) };
  };
  const viaMcp = await call({ sites: '127.0.0.1', refresh: true });
  assert.equal(viaMcp.isError, false, JSON.stringify(viaMcp.body));
  assert.equal(viaMcp.body.sites[0].state, 'logged_out');
  runtime.setPaused(true);
  try {
    const paused = await call({ sites: ['127.0.0.1'] });
    assert.equal(paused.isError, true);
    assert.equal(paused.body.code, 'PAUSED');
  } finally { runtime.setPaused(false); }
  const usage = await call({ sites: ['not a host'] });
  assert.equal(usage.body.code, 'USAGE');
  const mcpCalls = runtime.audit.list(50, event => event.action === 'mcp.call' && (event.detail as { tool?: string }).tool === 'auth_status');
  assert.ok(mcpCalls.length >= 3);
  for (const entry of mcpCalls) assert.equal((entry.detail as { args: { sites?: number } }).args.sites, 1, 'mcp.call keeps the number of sites, not the sites');
  console.log('MCP: auth_status registered; PAUSED and USAGE codes; mcp.call records only how many sites');
  console.log('AUTH STATUS E2E PASS: recipe probe, GitHub-style decoy, no secrets in results or ledger, tabs untouched, rotated session kept, offline mode silent, PAUSED, 60 s cache');
} finally {
  await server?.close();
  await runtime.close();
  fixture.close();
  removeDir(directory);
}
