import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppConfig } from '../src/types.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { reportShellTabEnd, setShellTargetResolver } from '../src/browser/TabEvents.js';
import type { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { startServer } from '../src/server.js';
import type { TaskStore } from '../src/tasks/TaskStore.js';
import { removeDir } from './fixtures/removeDir.js';

// Tracks A and B of the agent-precision work, against real Chrome through Waymark's MCP endpoint. Calls are stateless
// HTTP identified by X-Waymark-* headers, the way the CLI sends them. A: a page-less call goes to the session's own tab,
// lenient arguments, page/pageFrom in results. B: error codes with what to do next, closed tabs explained (who, when,
// what it showed), stale refs explained, and notices about a session's tabs riding on its next result.
const fixture = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://fixture');
  res.setHeader('content-type', 'text/html; charset=utf-8');
  const pages: Record<string, string> = {
    '/a': '<!doctype html><title>Page A</title><h1>Alpha</h1><a id="blank" target="_blank" href="/landing?from=a">Open landing</a><p id="later"></p><script>setTimeout(() => { document.querySelector("#later").textContent = "Arrived"; }, 600)</script>',
    '/b': `<!doctype html><title>Page B</title><h1>Bravo ${url.searchParams.get('x') ?? ''}</h1>`,
    '/form': '<!doctype html><title>Form</title><label>Name <input id="name"></label><label>Mail <input id="mail"></label><div><button id="kill">Kill me</button></div>',
    '/landing': `<!doctype html><title>Landing</title><h1>Landing ${url.searchParams.get('from') ?? ''}</h1>`
  };
  const page = pages[url.pathname];
  if (!page) { res.statusCode = 404; return res.end('not found'); }
  res.end(page);
});
await new Promise<void>(r => fixture.listen(0, '127.0.0.1', r));
const site = `http://127.0.0.1:${(fixture.address() as { port: number }).port}`;
const probe = createServer();
await new Promise<void>(r => probe.listen(0, '127.0.0.1', r));
const port = (probe.address() as { port: number }).port;
await new Promise<void>(r => probe.close(() => r()));

const directory = mkdtempSync(join(tmpdir(), 'waymark-target-'));
const config: AppConfig = {
  settingsFile: join(directory, 'settings.json'),
  server: { host: '127.0.0.1', port },
  browser: { executablePath: 'auto', userDataDir: join(directory, 'profile'), headless: true, settleMs: 20, readLimit: 10000, systemPasteSettleMs: 20,
    ambientMouse: { enabled: false, minPauseMs: 1000, maxPauseMs: 2000, marginPx: 40 }, mouse: { minSteps: 1, maxSteps: 2, minDelayMs: 1, maxDelayMs: 2 } },
  capabilities: { pointer: 'action.pointer.bezier', keyboard: 'action.keyboard.fast', pacing: 'action.pacing.off', challengeOcr: 'challenge.ocr.ddddocr', clipboard: 'action.clipboard.virtual' },
  audit: { directory: join(directory, 'audit'), captureScreenshots: false },
  challenge: { pythonCommand: './.missing/python.exe', pythonFallback: '__missing_python__', timeoutMs: 1000, maxImageBytes: 1000000, maxOcrAttempts: 1, maxAiAttempts: 2, autoSubmit: true }
};

// The desktop shell's side of close reasons (desktopMain.ts): a shell tab id for every DevTools target.
const shellIds = new Map<string, number>();
setShellTargetResolver(target => { if (!shellIds.has(target)) shellIds.set(target, 1000 + shellIds.size); return shellIds.get(target); });

const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), createLocalCapabilities(config));
const challenges = { list: () => [], command: async () => [], prepare: () => undefined } as unknown as ChallengeBroker;

type Reply = { isError: boolean; body: any };
/** One agent session, called like the CLI does (stateless JSON-RPC, identity in headers). */
function session(agent: string, id: string) {
  let next = 0;
  return async (tool: string, args: Record<string, unknown> = {}): Promise<Reply> => {
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-03-26', 'x-waymark-agent': agent, 'x-waymark-client': 'cli/0.9-test', 'x-waymark-session': id },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++next, method: 'tools/call', params: { name: tool, arguments: args } })
    });
    const text = await response.text();
    const data = (response.headers.get('content-type') ?? '').includes('event-stream') ? text.split('\n').find(line => line.startsWith('data:'))!.slice(5) : text;
    const reply = JSON.parse(data);
    assert.ok(reply.result, `${tool}: ${data}`);
    const content: string = reply.result.content[0].text;
    const start = content.indexOf('\n');
    const end = content.lastIndexOf('\n[END_UNTRUSTED_PAGE_CONTENT');
    return { isError: Boolean(reply.result.isError), body: start >= 0 && end > start ? JSON.parse(content.slice(start + 1, end)) : content };
  };
}
type Call = ReturnType<typeof session>;
async function ok(call: Call, tool: string, args: Record<string, unknown> = {}): Promise<any> {
  const { isError, body } = await call(tool, args);
  assert.equal(isError, false, `${tool} ${JSON.stringify(args)} failed: ${JSON.stringify(body)}`);
  return body;
}
async function fails(call: Call, tool: string, args: Record<string, unknown>, code: string): Promise<any> {
  const { isError, body } = await call(tool, args);
  assert.equal(isError, true, `${tool} ${JSON.stringify(args)} should fail with ${code}: ${JSON.stringify(body)}`);
  assert.equal(body.code, code, JSON.stringify(body));
  assert.equal(typeof body.error, 'string', 'the error string stays for older callers');
  return body;
}
const refNamed = (snapshot: { refs: Record<string, { ref: string; name: string }> }, name: string) => {
  const found = Object.values(snapshot.refs).find(ref => ref.name.includes(name));
  assert.ok(found, `no ref named ${name}`);
  return found.ref;
};
/** Close a tab the way a person does in the desktop app: the shell reports it, then the target goes. */
async function userCloses(pageId: number): Promise<void> {
  const page = await runtime.getPage(pageId);
  const target = await runtime.targetIdOf(page);
  reportShellTabEnd(shellIds.get(target!)!, 'user');
  await page.close();
  await new Promise(r => setTimeout(r, 100));
}

const server = await startServer(config, runtime, challenges);
try {
  await runtime.launch();
  const alice = session('codex', 'alice');
  const bob = session('claude-code', 'bob');
  const carol = session('cursor', 'carol');

  // A1. A page-less navigate opens the session's own tab; later page-less calls go there.
  const a = await ok(alice, 'navigate', { url: `${site}/a` });
  assert.equal(a.pageFrom, 'new-tab', JSON.stringify(a));
  assert.equal(typeof a.page, 'number');
  const A = a.page as number;
  assert.ok((await ok(alice, 'tabs', { action: 'list', mine: true })).mine.some((tab: { id: number }) => tab.id === A));
  const waited = await ok(alice, 'wait', { ms: 200 });
  assert.equal(waited.page, A);
  assert.equal(waited.pageFrom, 'session');
  assert.equal(waited.matched, true);
  assert.match(waited.url, /\/a$/);
  assert.match((await ok(alice, 'read')).text, /Alpha/);
  assert.equal((await ok(alice, 'wait', { text: 'Arrived', timeout: 5000 })).matched, true);
  assert.equal((await ok(alice, 'wait', { noText: 'Arrived', timeout: 300 })).matched, false);
  assert.equal((await ok(alice, 'wait', { url: '/a', timeout: 300 })).matched, true);
  console.log(`A1: navigate without page opened tab ${A}; wait/read without page used it (pageFrom "session")`);

  // A2. Sessions keep their own current tab.
  const b = await ok(bob, 'navigate', { url: `${site}/b` });
  const B = b.page as number;
  assert.notEqual(B, A);
  assert.equal((await ok(alice, 'read')).page, A);
  const bobRead = await ok(bob, 'read');
  assert.equal(bobRead.page, B);
  assert.match(bobRead.text, /Bravo/);

  // A3. The older argument forms still work; aliases are accepted.
  assert.equal((await ok(alice, 'wait', { page: A, for: 'time', value: 50 })).matched, true);
  assert.equal((await ok(alice, 'navigate', { action: 'url', page: A, url: `${site}/a` })).page, A);
  assert.equal((await ok(alice, 'navigate', { action: 'goto', url: `${site}/a` })).page, A);
  assert.equal((await ok(alice, 'navigate', { action: 'reload' })).page, A);

  // A4. Arguments that cannot be understood fail with USAGE and an example, not a schema error.
  assert.deepEqual((await fails(alice, 'wait', {}, 'USAGE')).example, { ms: 6000 });
  assert.ok((await fails(alice, 'navigate', {}, 'USAGE')).example.url);
  await fails(alice, 'wait', { ms: 10, text: 'x' }, 'USAGE');
  await fails(alice, 'read', { page: 'sideways' }, 'USAGE');
  console.log('A2-A4: sessions apart; {page, for, value} and {action: "url"} still work; bad arguments say what to send');

  // A5. A session with no tab of its own may read the shown tab, but never acts without a page.
  const refused = await fails(carol, 'act', { kind: 'click', ref: 'e1' }, 'PAGE_REQUIRED');
  assert.ok(Array.isArray(refused.tabs) && refused.tabs.length >= 2, JSON.stringify(refused));
  assert.equal(runtime.audit.list(500, event => event.actor?.session === 'carol' && event.action === 'click').length, 0, 'no input happened');
  assert.equal((await ok(carol, 'read')).pageFrom, 'active');
  await fails(carol, 'act', { kind: 'click', ref: 'e1' }, 'PAGE_REQUIRED');
  console.log('A5: a session without a tab of its own is refused for act (PAGE_REQUIRED with the tab list); read falls back to the shown tab');

  // A6. tabs aliases; fill with fields as an object and non-string values.
  const form = await ok(alice, 'tabs', { action: 'open', url: `${site}/form` });
  const F = form.id as number;
  const formSnap = await ok(alice, 'snapshot');
  assert.equal(formSnap.page, F, 'a tab opened with tabs new becomes the current tab');
  await ok(alice, 'act', { kind: 'fill', fields: { [refNamed(formSnap, 'Name')]: 'Tom', [refNamed(formSnap, 'Mail')]: 42 } });
  const formPage = await runtime.getPage(F);
  assert.equal(await formPage.inputValue('#name'), 'Tom');
  assert.equal(await formPage.inputValue('#mail'), '42');
  assert.equal((await ok(alice, 'tabs', { action: 'activate', page: F })).pageId, F);

  // A7. markdown is what was asked for (#340), and "whole" says which of the two it cannot do.
  const markdown = await ok(alice, 'read', { page: A, format: 'markdown' });
  assert.equal(markdown.format, 'markdown');
  assert.match(markdown.text, /^# Alpha$/m);
  const whole = await ok(alice, 'read', { page: A, format: 'markdown', whole: true });
  assert.equal(whole.format, 'text');
  assert.match(whole.note, /plain text, without Markdown/);
  await ok(alice, 'tabs', { action: 'activate', page: F });

  // A8. "opened" is the tab the last step opened; "url:" finds one of the session's tabs by address.
  const aSnap = await ok(alice, 'snapshot', { page: A });
  const clicked = await ok(alice, 'act', { kind: 'click', ref: refNamed(aSnap, 'Open landing') });
  assert.equal(clicked.page, A);
  assert.equal(clicked.opened?.length, 1, JSON.stringify(clicked));
  const L = clicked.opened[0].id as number;
  const landing = await ok(alice, 'read', { page: 'opened' });
  assert.equal(landing.page, L);
  assert.equal(landing.pageFrom, 'opened');
  assert.match(landing.text, /Landing a/);
  assert.equal((await ok(alice, 'read', { page: 'url:/landing' })).page, L);
  await ok(alice, 'tabs', { action: 'new', url: `${site}/b?x=1` });
  await ok(alice, 'tabs', { action: 'new', url: `${site}/b?x=2` });
  assert.equal((await fails(alice, 'read', { page: 'url:/b?x' }, 'AMBIGUOUS_PAGE')).candidates.length, 2);
  console.log('A6-A8: fields as an object, aliases, notes for unsupported options, pages "opened" and "url:..."');

  // B1. A tab the user closed: the next call says so once (notices), and calls on it say who closed it and what to use.
  await ok(alice, 'read', { page: A });
  await userCloses(L);
  const told = await ok(alice, 'wait', { page: A, ms: 10 });
  assert.deepEqual(told.notices?.map((notice: { type: string; page: number; by: string }) => [notice.type, notice.page, notice.by]), [['tab_closed', L, 'user']], JSON.stringify(told));
  assert.equal((await ok(alice, 'wait', { page: A, ms: 10 })).notices, undefined, 'a notice is told once');
  const closed = await fails(alice, 'read', { page: L }, 'PAGE_CLOSED');
  assert.match(closed.error, new RegExp(`^Unknown or closed page: ${L}\\. Tab ${L} was closed by the user`));
  assert.deepEqual(closed.closedBy, { kind: 'user' });
  assert.match(closed.lastUrl, /\/landing\?from=a$/);
  assert.equal(closed.lastTitle, 'Landing');
  assert.equal(closed.yourTabs.some((tab: { id: number }) => tab.id === L), false);
  assert.ok(closed.yourTabs.some((tab: { id: number }) => tab.id === A));
  assert.match(closed.hint, /navigate/);
  const userClose = runtime.audit.list(200, event => event.action === 'tabs.closed' && event.pageId === L)[0];
  assert.equal(userClose?.actor?.source, 'local-ui');
  assert.deepEqual(userClose?.detail, { by: 'user' });

  // B2. The session's current tab closed by the user: a page-less call is told (not moved elsewhere); navigate with a
  // url then opens a new tab and says why.
  await userCloses(A);
  assert.equal((await fails(alice, 'snapshot', {}, 'PAGE_CLOSED')).page, A);
  const fresh = await ok(alice, 'navigate', { url: `${site}/a` });
  assert.equal(fresh.pageFrom, 'new-tab');
  await userCloses(fresh.page);
  const replaced = await ok(alice, 'navigate', { url: `${site}/b` });
  assert.equal(replaced.pageFrom, 'new-tab');
  assert.match(replaced.note, /closed by the user/);
  console.log(`B1-B2: user closes explained (notice once, PAGE_CLOSED with who/when/what and your tabs); navigate replaced the closed current tab`);

  // B3. Another agent does not close a tab whose owner can come back to it (#280). A session that is only known by its
  // name is expected for a day; after that its tab may go, and it is told so when it does come back.
  const kept = await fails(bob, 'tabs', { action: 'close', page: F }, 'TAB_OWNED_BY_OTHER_TASK');
  assert.equal(kept.page, F);
  assert.match(kept.error, /It was not closed/);
  assert.equal((await ok(alice, 'read', { page: F })).notices, undefined, 'nothing happened to the tab');
  const tasks = runtime.tasks as TaskStore, owner = tasks.get((await ok(alice, 'tabs', { action: 'list', mine: true })).taskId)!;
  tasks.finish(owner.id, 'idle', false);
  owner.endedAt = new Date(Date.now() - 25 * 3_600_000).toISOString();
  await ok(bob, 'tabs', { action: 'close', page: F });
  const byBob = await ok(alice, 'read', { page: replaced.page });
  assert.deepEqual(byBob.notices?.map((notice: { page: number; by: string; agent: string }) => [notice.page, notice.by, notice.agent]), [[F, 'agent', 'claude-code']]);
  assert.deepEqual((await fails(alice, 'read', { page: F }, 'PAGE_CLOSED')).closedBy, { kind: 'agent', agent: 'claude-code', session: 'cli:bob' });
  // Closed by this session itself: no error, it knows.
  await ok(alice, 'tabs', { action: 'close', page: replaced.page });
  const after = await alice('read');
  assert.notEqual(after.body.code, 'PAGE_CLOSED', 'closing your own tab is not reported back to you');
  assert.equal((await ok(bob, 'read')).page, B, 'bob was not told about alice closing her own tab');

  // B4. A tab id that never existed.
  const unknown = await fails(alice, 'read', { page: 9999 }, 'PAGE_UNKNOWN');
  assert.match(unknown.error, /^Unknown or closed page: 9999\. No tab has had this id/);
  assert.ok(Array.isArray(unknown.knownIds));
  assert.ok(runtime.audit.list(500, event => event.action === 'mcp.call' && (event.detail as { code?: string }).code === 'PAGE_UNKNOWN').length >= 1, 'mcp.call records the code');

  // B5. Stale refs say why: the page navigated, or the element went away (at once, not after the 5 s timeout).
  const stale = await ok(alice, 'tabs', { action: 'new', url: `${site}/form` });
  const staleSnap = await ok(alice, 'snapshot');
  const nameRef = refNamed(staleSnap, 'Name');
  await ok(alice, 'navigate', { url: `${site}/b?x=3` });
  const navigated = await fails(alice, 'act', { kind: 'click', ref: nameRef }, 'STALE_REF');
  assert.equal(navigated.reason, 'navigated');
  assert.match(navigated.navigatedTo, /\/b\?x=3$/);
  assert.match(navigated.error, new RegExp(`^Stale or unknown ref ${nameRef}: `));
  await ok(alice, 'navigate', { url: `${site}/form` });
  const killRef = refNamed(await ok(alice, 'snapshot'), 'Kill me');
  await (await runtime.getPage(stale.id)).evaluate(() => document.querySelector('#kill')!.remove());
  const started = Date.now();
  const removed = await fails(alice, 'act', { kind: 'click', ref: killRef }, 'STALE_REF');
  assert.equal(removed.reason, 'removed');
  assert.ok(Date.now() - started < 3000, `a removed element failed after ${Date.now() - started} ms`);
  console.log(`B3-B5: closes by another agent and by oneself told apart; PAGE_UNKNOWN; STALE_REF reason navigated/removed (${Date.now() - started} ms)`);

  // B6. Paused by the user: PAUSED, before any tab is resolved or opened.
  const tabsBefore = runtime.pageCount();
  runtime.setPaused(true);
  try {
    await fails(alice, 'read', {}, 'PAUSED');
    await fails(carol, 'navigate', { url: `${site}/b` }, 'PAUSED');
  } finally { runtime.setPaused(false); }
  assert.equal(runtime.pageCount(), tabsBefore, 'nothing was opened while paused');
  console.log('PAGE TARGET E2E PASS: default tabs per session, lenient arguments, explained errors and notices');
} finally {
  setShellTargetResolver(undefined);
  await server.close();
  await runtime.close();
  await new Promise<void>(r => fixture.close(() => r()));
  removeDir(directory);
}
