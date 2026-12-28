import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import { browserPidOf } from '../src/browser/engine/ownedProcess.js';
import { keepCookies, keepLastLook, lookAtCookies, restoreCookies } from '../src/browser/hygiene/parkedCookies.js';
import { WaymarkError } from '../src/errors.js';
import { host } from '../src/platform.js';
import { chromeServer } from './fixtures/chromeServer.js';

/** A site with a sign-in for the session only, the runtime with a Chrome, and what each address was asked with. */
async function shop(t: TestContext) {
  const seen: Array<[string, string]> = [];
  const site = createServer((req, res) => {
    seen.push([req.url!, req.headers.cookie ?? '']);
    res.writeHead(200, { 'content-type': 'text/html', ...(req.url === '/enter' ? { 'set-cookie': 'sid=1; Path=/; HttpOnly' } : {}) }).end('<title>Shop</title>Hello');
  });
  await new Promise<void>(done => site.listen(0, '127.0.0.1', done));
  const h = await chromeServer({});
  t.after(async () => { await h.close(); site.closeAllConnections(); site.close(); });
  const base = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  // A busy computer brings a browser back more slowly than a call waits: the answer says to call again, so this does.
  const open = async (path: string): Promise<number> => {
    for (;;) {
      try { return (await h.runtime.tabs('new', undefined, base + path) as { id: number }).id; }
      catch (error) { if (!(error instanceof WaymarkError) || error.code !== 'BROWSER_DEGRADED') throw error; }
      await new Promise(done => setTimeout(done, 1000));
    }
  };
  const cookieAt = (path: string) => seen.find(([url]) => url === path)?.[1];
  return { h, open, cookieAt };
}

// Chrome on Windows ends its session with the last tab, and a sign-in that a site keeps "for the session" went with it.
test('closing the last tab does not sign the profile out', async t => {
  const { h, open, cookieAt } = await shop(t);
  const [first, second] = [await open('/enter'), await open('/basket')];
  await h.runtime.tabs('close', first);
  await h.runtime.tabs('close', second);
  await open('/later');
  assert.equal(cookieAt('/later'), 'sid=1', 'one tab after the other');

  await h.runtime.tabs('close', undefined, undefined, { filter: 'all' } as never).catch(() => undefined);
  await open('/last');
  assert.equal(cookieAt('/last'), 'sid=1', 'all at once');
});

test('a browser that is killed takes no sign-in with it, also one that goes right after it came back', async t => {
  const { h, open, cookieAt } = await shop(t);
  const context = (await h.runtime.getPage(await open('/enter'))).context();
  t.after(lookAtCookies(context, 50));
  await new Promise(done => setTimeout(done, 400));
  const kill = async (which: typeof context) => { const gone = new Promise(done => which.once('close', done)); await host.killProcessTree(browserPidOf(which)!).catch(() => undefined /* a process of the tree was gone before its turn */); await gone; };
  await kill(context);
  const next = (await h.runtime.getPage(await open('/again'))).context();
  assert.notEqual(next, context);
  assert.equal(cookieAt('/again'), 'sid=1');
  await kill(next);
  await open('/third');
  assert.equal(cookieAt('/third'), 'sid=1', 'nobody had looked at this one yet, but it was given its cookies');
});

test('a browser that was closed the ordinary way has said itself what is left', async t => {
  const { h, open, cookieAt } = await shop(t);
  // Switched on, the copy on the disk brings the sign-in back whoever closed the browser (#304, engine_cookies.test.ts).
  h.config.browser.persistSessionCookies = false;
  const context = (await h.runtime.getPage(await open('/enter'))).context(), gone = new Promise(done => context.once('close', done));
  t.after(lookAtCookies(context, 50));
  await new Promise(done => setTimeout(done, 400));
  await (await context.browser()!.newBrowserCDPSession()).send('Browser.close').catch(() => undefined);
  await gone;
  await open('/again');
  assert.equal(cookieAt('/again'), '', 'the session is over, as in any Chrome');
});

test('the last look is taken while a tab is open, and what was read at the last tab is newer', async t => {
  const cookie = (value: string) => ({ name: 'sid', value, domain: 'a.test', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' as const });
  const owner = {}, wait = () => new Promise(done => setTimeout(done, 60)), added: string[] = [];
  let held = [cookie('1')], open = true;
  const old = { cookies: async () => held, addCookies: async () => undefined, pages: () => [{ isClosed: () => !open }] }, next = { cookies: async () => [], addCookies: async (list: Array<{ value: string }>) => { added.push(...list.map(item => item.value)); } };
  t.after(lookAtCookies(old as never, 10));
  await wait();
  open = false; held = []; // the session ended with its last tab, the process runs on
  await wait();
  keepLastLook(owner, 'work', old);
  await restoreCookies(owner, 'work', next as never);
  assert.deepEqual(added, ['1']);
  keepCookies(owner, 'work', [cookie('2')], old as never);
  keepLastLook(owner, 'work', old);
  await restoreCookies(owner, 'work', next as never);
  assert.deepEqual(added, ['1', '2']);
});

test('a browser that ran on keeps its own, newer cookies', async () => {
  const jar = (held: unknown[] = []) => { const added: unknown[] = []; return { added, cookies: async () => held, addCookies: async (cookies: unknown[]) => { added.push(...cookies); } }; };
  const owner = {}, cookie = { name: 'sid', value: '1', domain: 'a.test', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' as const }, same = jar([cookie]), ended = jar(), next = jar();
  keepCookies(owner, 'work', [cookie], same as never);
  await restoreCookies(owner, 'work', same as never);
  assert.deepEqual(same.added, []);
  keepCookies(owner, 'work', [cookie], ended as never);
  await restoreCookies(owner, 'work', ended as never);
  assert.equal(ended.added.length, 1, 'the process ran on, its session did not');
  keepCookies(owner, 'work', [cookie], same as never);
  await restoreCookies(owner, 'work', next as never);
  assert.equal(next.added.length, 1);
  await restoreCookies(owner, 'work', next as never);
  assert.equal(next.added.length, 1, 'once');
});
