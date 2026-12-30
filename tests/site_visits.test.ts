// A site that signs an account out when a second page of it connects. Without the rule of its pack
// the second page costs the sign-in of both, and the page lands on a sign-in that used to be taken for a check.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import http, { type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { signInOf, useVisitRules } from '../src/browser/session/siteVisits.js';
import { createCapabilities } from '../src/capabilities/local.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../src/config.js';
import { parseManifest } from '../src/core/plaza/manifest.js';
import { TaskStore } from '../src/tasks/TaskStore.js';
import { removeDir } from './fixtures/removeDir.js';

const RULE = {
  pack: 'site.chat.example', name: 'Chatty', at: '^127\\.0\\.0\\.1:\\d+/chat', signIn: ['^127\\.0\\.0\\.1:\\d+/login'],
  onePage: 'A second page ends the sign-in.', note: 'Chatty: one tab for everything.'
};
const CHAT = `<!doctype html><title>Chat</title><h1>Messages (12)</h1><div style="cursor:pointer">All</div>
  <script>const live = new EventSource('/live'); live.addEventListener('out', () => { live.close(); location.href = '/login?why=ticket'; });</script>`;
const LOGIN = '<!doctype html><title>Sign in</title><div style="cursor:pointer">验证码登录/注册</div><p>APP扫码登录</p><img src="/qr" width="180" height="180"><button>点击刷新</button>';

async function open(t: TestContext) {
  const connected = new Set<ServerResponse>(); let ended = 0;
  const server = http.createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (path === '/live') {
      res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(':\n\n'); connected.add(res);
      req.on('close', () => connected.delete(res));
      // Two at a time: the site tells the first that the account is signed in twice, and that page signs it out for both.
      if (connected.size > 1) { ended++; for (const page of connected) page.write('event: out\ndata: 1\n\n'); }
      return;
    }
    res.writeHead(200, { 'content-type': path === '/qr' ? 'image/svg+xml' : 'text/html; charset=utf-8', ...(path === '/qr' ? {} : { 'cache-control': 'no-store' }) });
    res.end(path === '/qr' ? '<svg xmlns="http://www.w3.org/2000/svg" width="180" height="180"><rect width="180" height="180"/></svg>' : path === '/chat' ? CHAT : path === '/login' ? LOGIN : '<title>Other</title><p>Another page of the site.</p>');
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`, root = mkdtempSync(join(tmpdir(), 'wm-visits-'));
  const config = loadConfig('server', { quiet: true });
  Object.assign(config.browser, { headless: true, userDataDir: join(root, 'profile'), settleMs: 60, restoreWorkspace: false });
  Object.assign(config.audit, { directory: join(root, 'audit'), captureScreenshots: false });
  Object.assign(config.challenge, { ocrPrewarm: 'off', maxOcrAttempts: 0 });
  const capabilities = await createCapabilities(config), audit = new AuditLog(config.audit.directory), runtime = new BrowserRuntime(config, audit, capabilities);
  const broker = new ChallengeBroker(runtime, config, capabilities), tasks = new TaskStore(join(root, 'tasks')), jobs = new Map<string, string>();
  runtime.tasks = tasks;
  t.after(async () => { useVisitRules([]); await runtime.close(); await capabilities.close(); server.closeAllConnections(); server.close(); removeDir(root); });
  /** One call of an agent, with what it is told beside the answer. */
  const call = async <T>(work: () => Promise<T>, job = 'job') => {
    if (!jobs.has(job)) jobs.set(job, tasks.connect(job, { kind: 'codex', label: job }).id);
    const actor = { agent: 'workbuddy', source: 'declared', session: job, transport: 'mcp-http', taskId: jobs.get(job), warnings: [] } as unknown as Actor;
    return { value: await runAs(actor, work), told: actor.warnings!.filter(line => line.startsWith('Chatty')).join(' ') };
  };
  const add = (url: string) => runtime.tabs('new', undefined, url) as Promise<{ id: number }>;
  return { base, runtime, broker, audit, call, add, ended: () => ended, connected: () => connected.size };
}
const until = async (done: () => boolean) => { for (let i = 0; i < 100 && !done(); i++) await sleep(50); assert.ok(done()); };

test('without a rule the second page costs the sign-in of both', async t => {
  const { base, runtime, add, ended, connected } = await open(t);
  useVisitRules([]);
  const first = await add(`${base}/chat`);
  await until(() => connected() === 1);
  await add(`${base}/chat`);
  await until(() => ended() === 1);
  const page = await runtime.getPage(first.id);
  await page.waitForURL('**/login?why=ticket');
});

test('a site that allows one page gets one, and says where it is', async t => {
  const { base, runtime, call, add, ended, connected } = await open(t);
  useVisitRules([RULE]);
  // Two at the same moment: one of them comes in.
  const both = await Promise.allSettled([add(`${base}/chat`), add(`${base}/chat`)]);
  assert.deepEqual(both.map(({ status }) => status).sort(), ['fulfilled', 'rejected']);
  const first = (both.find(({ status }) => status === 'fulfilled') as PromiseFulfilledResult<{ id: number }>).value;
  const refused = { code: 'SITE_ONE_PAGE', message: new RegExp(`already open in tab ${first.id}, .*A second page ends the sign-in\\.`) };
  await until(() => connected() === 1);
  await assert.rejects(runtime.tabs('new', undefined, `${base}/chat?from=x`), refused);
  await assert.rejects(call(() => runtime.navigateAction(undefined, 'url', `${base}/chat`, { newTab: true }), 'another task'), refused);
  assert.equal((await runtime.tabs('list') as unknown[]).length, 1, 'no tab is left behind by a refusal');

  // The rest of the site is free, and the one tab goes where it likes, also to the same address again.
  const other = await add(`${base}/other`);
  await assert.rejects(runtime.navigateAction(other.id, 'url', `${base}/chat`), refused);
  assert.match((await call(() => runtime.navigateAction(first.id, 'url', `${base}/chat?again`), 'a')).told, /^Chatty: one tab for everything\.$/);
  assert.equal((await call(() => runtime.snapshot(first.id) as Promise<unknown>, 'a')).told, '', 'once for each task');
  assert.equal(ended(), 0);

  // When it has left, another may come.
  await runtime.navigateAction(first.id, 'url', `${base}/other`);
  await runtime.navigateAction(other.id, 'url', `${base}/chat`);
  await until(() => connected() === 1);
  assert.equal(ended(), 0);
});

test('the task that has the one page keeps it when it asks for a second', async t => {
  const { base, runtime, call, add, ended, connected } = await open(t);
  useVisitRules([RULE]);
  const { value: { id } } = await call(() => add(`${base}/chat`));
  await until(() => connected() === 1);
  for (const again of [() => add(`${base}/chat?2`), () => runtime.navigateAction(undefined, 'url', `${base}/chat?3`, { newTab: true }), () => runtime.read(undefined, undefined, 'text', { url: `${base}/chat?4`, newTab: true })]) {
    await assert.rejects(call(again as () => Promise<unknown>), { code: 'SITE_ONE_PAGE' });
    assert.deepEqual((await runtime.tabs('list') as Array<{ id: number }>).map(tab => tab.id), [id]);
  }
  assert.deepEqual([connected(), ended()], [1, 0]);
});

test('a sign-in that ends is said as what it is: no check, and nothing an agent can solve', async t => {
  const { base, runtime, broker, audit, call, add } = await open(t);
  useVisitRules([RULE]);
  const { id } = await add(`${base}/chat`), page = await runtime.getPage(id);
  await call(() => runtime.snapshot(id) as Promise<unknown>);
  await page.evaluate(() => { location.href = '/login?why=ticket'; });
  await page.waitForURL('**/login?why=ticket');
  assert.equal(await broker.onSettled(id), null, 'the other way to sign in is no captcha');
  const { told } = await call(() => runtime.snapshot(id) as Promise<unknown>);
  assert.match(told, new RegExp(`Chatty asks for a sign-in in tab ${id}\\. It ended the sign-in \\d+ s after http\\S+/chat had opened\\. .*no check of the browser.*"kind": "login", "page": ${id}`));
  assert.equal((await call(() => runtime.snapshot(id) as Promise<unknown>)).told, '', 'said once');
  const read = await runtime.read(id, undefined, 'text');
  assert.deepEqual([read.outcome, (read.evidence as { reason: string }).reason], ['login_wall', 'this is where Chatty asks for a sign-in']);
  const [event] = audit.list(100, ({ action }) => action === 'site.signed_out'), detail = event.detail as { pack: string; afterMs: number };
  assert.equal(event.pageId, id); assert.equal(detail.pack, 'site.chat.example'); assert.ok(detail.afterMs > 0);
});

test('a pack names the rule as data, and one that cannot be read is refused', () => {
  const pack = (visit: unknown) => ({ kind: 'site-pack', id: 'site.chat.example', version: '1.0.0', description: 'Chatty', sitePack: { lastVerified: '2026-12-30', visit } });
  assert.equal(parseManifest(pack({ at: '^chat\\.example/', onePage: 'Why.', signIn: ['^chat\\.example/login'] }), 'test').sitePack!.visit!.onePage, 'Why.');
  assert.throws(() => parseManifest(pack({ at: '(' }), 'test'), /regular expression/);
  assert.throws(() => parseManifest(pack({ onePage: 'Why.' }), 'test'), /visit\.at/);
  useVisitRules([{ ...RULE, at: '^chat\\.example/', signIn: ['^chat\\.example/login'] }]);
  assert.equal(signInOf('https://chat.example/login?x=1')?.name, 'Chatty');
  for (const url of ['https://chat.example/', 'https://other.example/login', 'about:blank']) assert.equal(signInOf(url), undefined, url);
  useVisitRules([]);
});
