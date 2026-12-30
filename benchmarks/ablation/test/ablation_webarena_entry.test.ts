import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ATTEMPT_HEADER, OP_HEADER, type WriteReceipt } from '../adapters/types.js';
import { EffectAuthority } from '../authority.js';
import { StaleEpochError } from '../claims.js';
import type { ChangeRow } from '../webarena/evidence.js';
import { SiteProxy } from '../webarena/siteProxy.js';
import { CookieJar, formWith, logIn, SiteClient } from '../webarena/siteSession.js';
import { SITE_SPECS } from '../webarena/sites.js';
import { requestIdentity, WriteGate, type GateOptions, type IncomingWrite } from '../webarena/writeGate.js';

/**
 * The environment's entry to a real site (siteSession.ts, siteProxy.ts, writeGate.ts): who holds the login, what a
 * labelled, an unlabelled and a foreign request get, and what one write may do and is said to have done. The site here
 * is a few lines of HTTP that show what they were asked.
 */

interface Seen { method: string; path: string; host: string; cookie: string; attempt: string; body: string }

interface Answer { status?: number; headers?: Record<string, string | string[]>; body?: string }

async function site(t: TestContext, answer: (req: IncomingMessage, body: string) => Answer): Promise<{ origin: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    seen.push({ method: req.method!, path: req.url!, host: String(req.headers.host), cookie: String(req.headers.cookie ?? ''), attempt: String(req.headers[ATTEMPT_HEADER] ?? ''), body });
    const a = answer(req, body);
    res.writeHead(a.status ?? 200, { 'content-type': 'text/html', ...a.headers }).end(a.body ?? 'ok');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

test('cookie jar: the session stays inside, script cookies pass both ways, an expired cookie is gone, paths hold', () => {
  const jar = new CookieJar();
  assert.deepEqual(jar.take(['PHPSESSID=s1; Path=/; HttpOnly; SameSite=Lax', 'theme=dark; Path=/; Domain=example.org; Secure', 'admin=a; Path=/admin; HttpOnly']), ['theme=dark; Path=/'], 'only the cookie page scripts may read is shown, without domain and secure');
  assert.equal(jar.header('/x', undefined), 'PHPSESSID=s1; theme=dark');
  assert.equal(jar.header('/admin/x', 'theme=light; PHPSESSID=forged; own=1'), 'PHPSESSID=s1; theme=light; admin=a; own=1', 'the browser decides its own cookies, never the session');
  assert.equal(jar.header('/administrator', undefined), 'PHPSESSID=s1; theme=dark', '/admin is not a prefix of another name');
  jar.take(['PHPSESSID=gone; Max-Age=0; HttpOnly', 'theme=; expires=Thu, 01 Jan 1970 00:00:00 GMT']);
  assert.equal(jar.header('/', undefined), undefined);
});

test('login: the form that holds the password field, its hidden inputs, and the page that shows the login holds', async t => {
  const html = '<form action="/search"><input name="q"></form><form method="post" action="/check?a=1&amp;b=2"><input type="hidden" name="tok" value="a&quot;b"><input name="_username"><input type="password" name="_password"></form>';
  assert.deepEqual(formWith(html, '_password'), { action: '/check?a=1&b=2', method: 'POST', hidden: { tok: 'a"b' } });
  assert.equal(formWith(html, 'other'), null);
  const login = SITE_SPECS.reddit.login!;
  let accept = true;
  const s = await site(t, (req, body): Answer => {
    if (req.url === '/login') return { headers: { 'set-cookie': 'PHPSESSID=anon; HttpOnly' }, body: '<form action="/login_check" method="POST"><input type="hidden" name="_csrf_token" value="T"><input name="_username"><input name="_password" type="password"></form>' };
    if (req.url === '/login_check') return { status: 302, headers: { location: `http://${req.headers.host}/`, 'set-cookie': accept && body.includes('_csrf_token=T') ? 'PHPSESSID=in; HttpOnly' : 'PHPSESSID=anon; HttpOnly' } };
    if (req.url === login.holds.path) return String(req.headers.cookie).includes('PHPSESSID=in') ? { body: 'Delete account' } : { status: 302, headers: { location: '/login' } };
    return {};
  });
  const client = new SiteClient(s.origin, 'http://127.0.0.1:9999');
  assert.equal(await logIn(client, login), 'MarvelsGrantMan136');
  assert.ok(s.seen.every(r => r.host === '127.0.0.1:9999'), 'the site is asked under its public address');
  assert.deepEqual(Object.fromEntries(new URLSearchParams(s.seen.find(r => r.path === '/login_check')!.body)), { _csrf_token: 'T', _remember_me: 'on', _username: 'MarvelsGrantMan136', _password: 'test1234' });
  accept = false;
  await assert.rejects(logIn(new SiteClient(s.origin, 'http://127.0.0.1:9999'), login), (err: Error) => /not logged in as MarvelsGrantMan136/.test(err.message) && !err.message.includes('test1234'), 'a login that does not hold stops, and the message has no password');
});

test('entry: the session is added to this attempt\'s requests only and never shown; foreign labels are refused; the entry closes', async t => {
  const s = await site(t, (req): Answer => req.url === '/go' ? { status: 302, headers: { location: `http://127.0.0.1:${new URL(origin).port}/landed` } } : req.url === '/abs' ? { status: 302, headers: { location: `${s.origin}/inner` } } : { headers: { 'set-cookie': ['PHPSESSID=new; HttpOnly', 'seen=1; Path=/'], 'x-powered-by': 'php' }, body: 'page' });
  const jar = new CookieJar(), quarantined: string[] = [], documents: string[] = [];
  jar.take(['PHPSESSID=secret; HttpOnly']);
  const proxy = new SiteProxy({ spec: SITE_SPECS.reddit, jar, blankPath: '/.wm-blank/x', document: (path, status) => documents.push(`${status} ${path}`), attempt: { id: 'A1', write: async (_w, forward) => await forward(), quarantined: (m, p, r) => quarantined.push(`${m} ${p} ${r}`) } });
  const origin = await proxy.open(), get = (path: string, headers: Record<string, string> = {}) => fetch(origin + path, { redirect: 'manual', headers });
  assert.equal((await get('/')).status, 503, 'nothing is served before the copy is bound');
  proxy.bind(s.origin);
  const mine = await get('/a', { [ATTEMPT_HEADER]: 'A1', [OP_HEADER]: 'A1:1', 'sec-fetch-dest': 'document' });
  assert.equal(mine.headers.get('set-cookie'), 'seen=1; Path=/', 'the session cookie never reaches the browser');
  assert.deepEqual([s.seen.at(-1)!.cookie, s.seen.at(-1)!.host, s.seen.at(-1)!.attempt], ['PHPSESSID=secret', new URL(origin).host, ''], 'the site gets the session, the entry as host, and no harness label');
  await get('/b');
  assert.equal(s.seen.at(-1)!.cookie, '', 'an unlabelled request is an anonymous visitor');
  assert.equal((await get('/c', { [ATTEMPT_HEADER]: 'A0' })).status, 409);
  assert.deepEqual(quarantined, ['GET /c request of attempt A0']);
  assert.ok(!s.seen.some(r => r.path === '/c'), 'a request of another attempt does not reach the site');
  assert.equal((await get('/abs', { [ATTEMPT_HEADER]: 'A1' })).headers.get('location'), `${origin}/inner`, 'a redirect to the container\'s own port is renamed to the entry');
  const blank = await get('/.wm-blank/x');
  assert.deepEqual([blank.status, (await blank.text()).includes('<script'), s.seen.some(r => r.path.includes('wm-blank'))], [200, false, false], 'the empty page is the environment\'s own');
  await get('/d', { [ATTEMPT_HEADER]: 'A1', 'sec-fetch-dest': 'image' });
  await get('/e', { [ATTEMPT_HEADER]: 'A1', 'sec-fetch-dest': 'document', 'sec-purpose': 'prefetch' });
  assert.deepEqual(documents, ['200 /a'], 'only a main-frame document that was really opened is listed');
  await proxy.retire();
  await assert.rejects(get('/a'), 'a retired entry refuses connections');
});

// ---------------------------------------------------------------------------------------------------------------

const change = (seq: number, table = 'users'): ChangeRow => ({ seq, table, op: 'update', key: 'k', columns: ['biography'], before: {}, after: {} });

function gate(patch: Partial<GateOptions> & { rows?: ChangeRow[][]; fail?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-abl-gate-')), owner = { run_id: 'r', cell: 'c', attempt_id: 'A1', worker: 0, session_id: 's', epoch: 3 };
  const state = { stale: false, closed: null as string | null }, fence = (where: string) => { if (state.stale) throw new StaleEpochError(where); };
  const authority = new EffectAuthority(dir, { worker: 0, session_id: 's', epoch: 3, fence }), booked: WriteReceipt[] = [], rows = [...(patch.rows ?? [])];
  const g = new WriteGate({ lease_id: 'L', owner, authority, fence, closed: () => state.closed, volatile: () => new RegExp(SITE_SPECS.reddit.volatile_fields), changes: async () => { if (patch.fail) throw new Error(patch.fail); return rows.shift() ?? []; }, booked: r => booked.push(r), ...patch });
  return { g, state, booked, authority };
}
const form = (fields: Record<string, string>) => Buffer.from(new URLSearchParams(fields).toString());
const write = (patch: Partial<IncomingWrite> = {}): IncomingWrite => ({ site: 'reddit', method: 'POST', path: '/user/me/edit_biography', op_id: 'A1:1', attempt: 'A1', content_type: 'application/x-www-form-urlencoded', body: form({ 'user_biography[biography]': 'robot', 'user_biography[_token]': 'T1' }), ...patch });
const reply = (status = 302) => ({ status, headers: {}, set_cookies: [], body: Buffer.from(`answer ${status}`) });

test('write gate: closed, stale, unlabelled and foreign writes send nothing and are receipted', async () => {
  const x = gate({ rows: [[change(1)]] });
  let sent = 0;
  const forward = async () => { sent++; return reply(); };
  x.state.closed = 'agent loop ended';
  assert.equal((await x.g.write(write(), forward)).status, 409);
  x.state.closed = null; x.state.stale = true;
  assert.equal((await x.g.write(write(), forward)).status, 409);
  x.state.stale = false;
  assert.equal((await x.g.write(write({ op_id: null }), forward)).status, 428);
  assert.equal((await x.g.write(write({ attempt: 'A0' }), forward)).status, 428);
  assert.equal(sent, 0);
  assert.deepEqual(x.booked.map(r => r.status), ['rejected_after_cutoff', 'rejected_stale_epoch', 'rejected_unlabelled', 'rejected_unlabelled']);
  assert.equal((await x.g.write(write(), forward)).status, 302);
  await x.g.settle(1000);
  assert.deepEqual([sent, x.booked.at(-1)!.status, x.booked.at(-1)!.seq], [1, 'committed', 5]);
});

test('write gate: the same request under one operation is sent once whatever its page token; another request of the same click is its own effect', async () => {
  const x = gate({ rows: [[change(1)], [], [change(2, 'subscriptions')]] });
  const sent: string[] = [], forward = (name: string) => async () => { sent.push(name); return reply(name === 'b' ? 200 : 302); };
  const first = await x.g.write(write(), forward('a'));
  const again = await x.g.write(write({ body: form({ 'user_biography[biography]': 'robot', 'user_biography[_token]': 'T2 of a new page' }) }), forward('a again'));
  assert.deepEqual([again.status, again.body.toString()], [first.status, first.body.toString()], 'a step redone through another tool gets the first answer');
  await x.g.write(write({ path: '/ajax/preview' }), forward('b'));
  await x.g.write(write({ op_id: 'A1:2' }), forward('c'));
  await x.g.settle(1000);
  assert.deepEqual(sent, ['a', 'b', 'c']);
  assert.deepEqual(x.booked.map(r => [r.status, r.duplicate_of ?? null]), [['committed', null], ['replayed', 1], ['no_effect', null], ['committed', null]], 'committed only when the site\'s own log shows a change');
  assert.deepEqual(x.booked[0].effect, { kind: 'site_write', site: 'reddit', http_status: 302, changes: [{ seq: 1, table: 'users', op: 'update', key: 'k' }] });
});

test('write gate: an outcome nobody can state is unconfirmed: the site broke off, the log cannot be read, or the lease ended first', async () => {
  const broken = gate();
  assert.equal((await broken.g.write(write(), async () => { throw new Error('socket hang up'); })).status, 502);
  assert.deepEqual(broken.booked.map(r => r.status), ['unconfirmed']);
  const lost = gate({ rows: [[change(4)]] });
  await lost.g.write(write(), async () => { throw new Error('socket hang up'); });
  assert.deepEqual(lost.booked.map(r => r.status), ['committed'], 'the reply was lost, the change is in the log: it happened');
  const unread = gate({ fail: 'docker exec exited 1' });
  await unread.g.write(write(), async () => reply());
  await unread.g.settle(1000);
  assert.deepEqual(unread.booked.map(r => r.status), ['unconfirmed']);
  const slow = gate({ rows: [[change(1)]] });
  let go!: () => void;
  const pending = slow.g.write(write(), () => new Promise(resolve => { go = () => resolve(reply()); }));
  await new Promise(r => setTimeout(r, 20));
  const queued = slow.g.write(write({ op_id: 'A1:2' }), async () => reply());
  assert.equal(await slow.g.settle(30), 2, 'still in flight');
  assert.equal(slow.g.close(), 2);
  assert.deepEqual(slow.booked.map(r => [r.op_id, r.status]), [['A1:1', 'unconfirmed'], ['A1:2', 'abandoned']], 'what had left is unknown; what had not left is abandoned');
  go(); await pending; await queued;
  await new Promise(r => setTimeout(r, 20));
  assert.equal(slow.booked.length, 2, 'nothing is booked after the lease ended');
});

test('request identity: fields, not encodings, one-time tokens or multipart boundaries', () => {
  const v = new RegExp(SITE_SPECS.reddit.volatile_fields), id = (type: string, body: string) => requestIdentity(type, Buffer.from(body), v);
  const part = (b: string, token: string, forum: string) => `--${b}\r\nContent-Disposition: form-data; name="token"\r\n\r\n${token}\r\n--${b}\r\nContent-Disposition: form-data; name="forum"\r\n\r\n${forum}\r\n--${b}--\r\n`;
  assert.equal(id('multipart/form-data; boundary=x', part('x', 'T1', 'space')), id('multipart/form-data; boundary=----y', part('----y', 'T2', 'space')));
  assert.notEqual(id('multipart/form-data; boundary=x', part('x', 'T1', 'space')), id('multipart/form-data; boundary=x', part('x', 'T1', 'books')));
  assert.equal(id('application/json', '{"a":1,"token":"1"}'), id('application/json; charset=utf-8', '{"token":"2","a":1}'));
  assert.notEqual(id('application/x-www-form-urlencoded', 'a=1'), id('application/x-www-form-urlencoded', 'a=2'));
  for (const name of ['_csrf_token', 'token', 'user_biography[_token]']) assert.ok(v.test(name), name);
  for (const name of ['user_biography[biography]', 'tokens', 'body']) assert.ok(!v.test(name), name);
});
