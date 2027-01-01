import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { firefox } from 'playwright-core';
import test, { type TestContext } from 'node:test';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { cookieRestoreInfo, restorable, type SessionCookieFile } from '../src/browser/Cookies.js';
import { forgetSessions, forgetSignIns, hasOwnKey, keepSignIns, keepsSessions, tendSignIns } from '../src/browser/cookies/engineCookies.js';
import { replaceSavedSignIns, SavedSignIns, type CookieProtection } from '../src/browser/cookies/savedSignIns.js';
import { findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { lookNow } from '../src/browser/hygiene/parkedCookies.js';
import { redrawPersona, loadOrCreatePersona } from '../src/browser/persona/PersonaCatalog.js';
import { rotateProfilePersona } from '../src/browser/persona/runtimePersona.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';
import { ENGINE_COOKIES } from '../src/core/secrets/artifacts.js';
import { secretsOf } from '../src/core/secrets/instance.js';
import { profileDataDir } from '../src/profiles.js';
import { accessServer } from './fixtures/accessServer.js';
import { removeDir } from './fixtures/removeDir.js';

// #143: where Windows cannot encrypt cookies, Chrome and Edge show a person as signed in and save nothing.
const VALUE = 'session-4711-do-not-print';
type Cookie = { name: string; value: string; domain: string; path: string; expires: number; httpOnly: boolean; secure: boolean; sameSite: 'Lax' };
const cookie = (name: string, over: Partial<Cookie> = {}): Cookie => ({ name, value: VALUE, domain: '.example.com', path: '/', expires: Date.now() / 1000 + 86400, httpOnly: true, secure: true, sameSite: 'Lax', ...over });

/** A browser that forgets everything when it closes. */
class Jar {
  open = true;
  constructor(public held: Cookie[] = [], private readonly refuses?: string) {}
  async cookies() { return this.held.map(item => ({ ...item })); }
  async addCookies(list: Cookie[]) { if (list.some(item => item.name === this.refuses)) throw new Error('refused'); this.held.push(...list); }
  pages() { return [{ isClosed: () => !this.open }] as never[]; }
  /** Waymark looks at the cookies of a running browser every few seconds, and once more before it closes it. */
  look(last = false) { return lookNow(this, last); }
}
const wait = (ms: number) => new Promise(done => setTimeout(done, ms));
const names = (jar: Jar) => jar.held.map(item => item.name);

function setup(t: TestContext, verdict: CookieProtection, backend: string | undefined, engine = 'chrome', persistSessionCookies?: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'wm-jar-')), settingsFile = join(root, 'settings.json'), form = join(root, 'form.json');
  writeFileSync(settingsFile, JSON.stringify({ profiles: { work: { engine }, reader: { engine, cookies: { anonymous: true } }, fox: { engine: 'firefox' } } }));
  writeFileSync(form, JSON.stringify({ settingsFile, browser: { headless: true, userDataDir: join(root, 'data'), restoreWorkspace: false, persistSessionCookies }, audit: { directory: join(root, 'audit') } }));
  const config = loadConfig('server', { form, local: join(root, 'absent.json'), quiet: true });
  config.network = { ...config.network!, checkEgress: false };
  const before = process.env.WAYMARK_KEY_BACKEND, restore = replaceSavedSignIns(new SavedSignIns(async () => verdict, 'win32'));
  if (backend) process.env.WAYMARK_KEY_BACKEND = backend; else delete process.env.WAYMARK_KEY_BACKEND;
  t.after(() => { restore(); if (before === undefined) delete process.env.WAYMARK_KEY_BACKEND; else process.env.WAYMARK_KEY_BACKEND = before; removeDir(root); });
  return { root, config, file: (profile: string) => join(profileDataDir(config, profile), ENGINE_COOKIES) };
}
/** Every file below a folder that holds the text; what is in a browser's own folder is the browser's business. */
function holding(folder: string, text: string): string[] {
  return readdirSync(folder, { withFileTypes: true, recursive: true }).filter(item => item.isFile()).map(item => join(item.parentPath, item.name)).filter(path => !/[\\/]engine-\w+[\\/]/.test(path) && readFileSync(path).includes(text));
}

test('local kernel and compatibility do not restore each other\'s Chromium session cookies', async t => {
  const { config } = setup(t, 'fails', 'file', 'chromium');
  const visit = async (mode: 'kernel' | 'compat', expected: string[], saveAs?: string) => {
    config.profiles!.work.browserMode = mode;
    const jar = new Jar();
    await keepSignIns(config, 'work', 'chromium', jar);
    assert.deepEqual(names(jar), expected);
    if (saveAs) {
      jar.held.push(cookie(saveAs, { expires: -1 }));
      await jar.look(true);
    }
  };
  await visit('compat', [], 'first');
  await visit('kernel', [], 'second');
  await visit('compat', ['first']);
  await visit('kernel', ['second']);
});

test('#143: sign-ins come back after a restart, sealed, with nothing readable on disk', async t => {
  const { root, config, file } = setup(t, 'fails', 'file');
  const first = new Jar([cookie('sessionKey'), cookie('visit', { expires: -1 }), cookie('old', { expires: Date.now() / 1000 + 0.2 }), cookie('odd')]);
  await keepSignIns(config, 'work', 'chrome', first);
  await first.look();
  assert(existsSync(file('work')));
  if (process.platform !== 'win32') assert.equal(statSync(file('work')).mode & 0o077, 0, 'for this user only');
  assert.deepEqual(holding(root, VALUE), [], 'the value is nowhere in plain text');
  await wait(200);
  const next = new Jar([cookie('odd', { value: 'newer' })], 'visit');
  await keepSignIns(config, 'work', 'chrome', next);
  assert.deepEqual(next.held.map(item => [item.name, item.value]), [['odd', 'newer'], ['sessionKey', VALUE]], 'what the browser has wins, what ran out stays away, one refused cookie costs no other');
});

test('#143: signing out is kept too, but a browser that is closing is no sign-out', async t => {
  const { config, file } = setup(t, 'fails', 'file');
  const jar = new Jar([cookie('sessionKey')]);
  await keepSignIns(config, 'work', 'chrome', jar);
  await jar.look();
  jar.held = [];
  await jar.look();
  assert(existsSync(file('work')), 'one empty answer on the way out');
  const again = new Jar();
  await keepSignIns(config, 'work', 'chrome', again);
  assert.equal(again.held.length, 1);
  again.held = [];
  await again.look();
  await again.look();
  assert(!existsSync(file('work')), 'an empty jar that stays empty');
});

test('#143, #304: nothing is kept without a key, or for profiles that must not remember', async t => {
  for (const [verdict, backend, profile] of [['fails', undefined, 'work'], ['fails', 'os-dpapi', 'work'], ['works', 'os-dpapi-gone', 'work'], ['works', 'file', 'reader'], ['fails', 'file', 'reader']] as const) {
    await t.test(`${verdict} ${backend} ${profile}`, async sub => {
      const { config, file } = setup(sub, verdict, backend), jar = new Jar([cookie('sessionKey'), cookie('visit', { expires: -1 })]);
      // A Windows that cannot encrypt cannot keep Waymark's key either; this one may be able to.
      if (verdict === 'fails' && backend !== 'file') sub.mock.method(secretsOf(config), 'usable', () => false);
      await keepSignIns(config, profile, 'chrome', jar);
      await jar.look();
      assert(!existsSync(file(profile)));
      assert.equal(hasOwnKey(config), backend === 'file');
      assert.equal(keepsSessions(config, profile), false);
    });
  }
});

test('#304: what a site keeps only for the session is there after a restart, and nothing else goes on the disk', async t => {
  for (const verdict of ['works', 'unknown'] as const) await t.test(verdict, async sub => {
    const { root, config, file } = setup(sub, verdict, 'file');
    const first = new Jar([cookie('visit', { expires: -1 }), cookie('month')]);
    await keepSignIns(config, 'work', 'chrome', first);
    assert.deepEqual(cookieRestoreInfo('work')?.snapshot, 'none');
    await first.look();
    assert.deepEqual(holding(root, VALUE), [], 'the value is nowhere in plain text');
    const next = new Jar([cookie('month')]);
    await keepSignIns(config, 'work', 'chrome', next);
    assert.deepEqual(names(next), ['month', 'visit'], 'the browser itself has kept the other one');
    const { restored, snapshot, savedAt } = cookieRestoreInfo('work')!;
    assert.deepEqual([restored, snapshot, typeof savedAt], [1, 'restored', 'number']);
    const only = new Jar();
    await keepSignIns(config, 'work', 'chrome', only);
    assert.deepEqual(names(only), ['visit'], 'the copy has no cookie the browser keeps itself');
    only.held = [];
    await only.look();
    await only.look();
    assert(!existsSync(file('work')), 'signed out');
  });
});

test('#304: the session of a browser that lost its last tab is over, which is no sign-out', async t => {
  const { config } = setup(t, 'works', 'file');
  const jar = new Jar([cookie('visit', { expires: -1 })]);
  await keepSignIns(config, 'work', 'chrome', jar);
  await jar.look();
  jar.held = [];
  jar.open = false;
  for (let i = 0; i < 3; i++) await jar.look();
  const next = new Jar();
  await keepSignIns(config, 'work', 'chrome', next);
  assert.deepEqual(names(next), ['visit']);
});

test('#304: a browser that ran on during an update has said itself what is left', async t => {
  const { config, file } = setup(t, 'works', 'file');
  const before = new Jar([cookie('visit', { expires: -1 }), cookie('basket', { expires: -1 })]);
  await keepSignIns(config, 'work', 'chrome', before);
  await before.look();
  const same = new Jar([cookie('basket', { expires: -1 })]);
  await keepSignIns(config, 'work', 'chrome', same, true);
  assert.deepEqual(names(same), ['basket'], 'signed out while nobody looked');
  await same.look();
  const next = new Jar();
  await keepSignIns(config, 'work', 'chrome', next);
  assert.deepEqual(names(next), ['basket']);
  assert(existsSync(file('work')));
});

test('#304: what is held when the browser is closed is believed: signed out and closed at once is signed out', async t => {
  const { config, file } = setup(t, 'works', 'file');
  const jar = new Jar([cookie('visit', { expires: -1 })]);
  const { stop, lastLook } = await tendSignIns(config, 'work', 'chrome', jar);
  await jar.look();
  assert(existsSync(file('work')));
  jar.held = [];
  let answers = 0;
  const cookies = jar.cookies.bind(jar);
  jar.cookies = async () => { answers++; return await cookies(); };
  stop();
  await lastLook();
  assert.deepEqual([existsSync(file('work')), answers], [false, 2], 'nothing at all is asked for a second time, as no later look will tell');
  // Signed in again between the two answers.
  const again = new Jar();
  await keepSignIns(config, 'work', 'chrome', again);
  await again.look();
  again.cookies = async () => { again.cookies = Jar.prototype.cookies; again.held = [cookie('visit', { expires: -1 })]; return []; };
  await again.look(true);
  assert(existsSync(file('work')));
});

test('#304: each browser of a profile has its own sign-ins, and a copy of an older version goes to the first that asks', async t => {
  const { config, file } = setup(t, 'fails', 'file');
  const copy = () => JSON.parse(secretsOf(config).read(file('work'), 'session-cookies')!) as SessionCookieFile & { engine?: string; others?: object };
  const visit = cookie('visit', { expires: -1 }), old = { savedAt: Date.now() - 1000, cookies: [cookie('month'), visit] };
  secretsOf(config).write(file('work'), 'session-cookies', JSON.stringify(old));
  const chrome = new Jar(), edge = new Jar([cookie('basket', { expires: -1 })]);
  await keepSignIns(config, 'work', 'chrome', chrome);
  assert.deepEqual(names(chrome), ['month', 'visit']);
  await chrome.look();
  await keepSignIns(config, 'work', 'edge', edge);
  assert.deepEqual(names(edge), ['basket'], 'not those of the other browser');
  await edge.look();
  chrome.held.push(cookie('later'));
  await chrome.look();
  assert.deepEqual([restorable(copy()).map(item => item.name), copy().engine], [['month', 'visit', 'later'], 'chrome'], 'where version 0.37 looks for them');
  const [again, other] = [new Jar(), new Jar()];
  await keepSignIns(config, 'work', 'chrome', again);
  await keepSignIns(config, 'work', 'edge', other);
  assert.deepEqual([names(again), names(other)], [['month', 'visit', 'later'], ['basket']]);
  forgetSessions(config);
  assert.deepEqual([restorable(copy()).map(item => item.name), copy().others], [['month', 'later'], undefined], 'sessions go from both, what Windows does not let the browser save stays');
  other.held = [];
  again.held = [];
  await again.look(true);
  await other.look(true);
  assert(!existsSync(file('work')));
});

test('#143: once Windows could not encrypt, the copy stays complete, whatever it answers at a later start', async t => {
  for (const later of ['unknown', 'works'] as const) await t.test(later, async sub => {
    const { config } = setup(sub, 'fails', 'file');
    const first = new Jar([cookie('month'), cookie('visit', { expires: -1 })]);
    await keepSignIns(config, 'work', 'chrome', first);
    await first.look();
    sub.after(replaceSavedSignIns(new SavedSignIns(async () => later, 'win32')));
    const second = new Jar();
    await keepSignIns(config, 'work', 'chrome', second);
    assert.deepEqual(names(second), ['month', 'visit']);
    second.held.push(cookie('week'));
    await second.look();
    const third = new Jar();
    await keepSignIns(config, 'work', 'chrome', third);
    assert.deepEqual(names(third), ['month', 'visit', 'week']);
  });
});

test('#143: an answer that a busy Windows gives late still counts for the browser that runs', async t => {
  const { config } = setup(t, 'works', 'file'), busy = setInterval(() => undefined, 1000);
  t.after(() => clearInterval(busy));
  let answer!: (verdict: CookieProtection) => void;
  t.after(replaceSavedSignIns(new SavedSignIns(() => new Promise(done => { answer = done; }), 'win32', Date.now, 20)));
  const jar = new Jar([cookie('month')]);
  await keepSignIns(config, 'work', 'chrome', jar);
  await jar.look();
  answer('fails');
  await wait(20);
  await jar.look();
  const next = new Jar();
  await keepSignIns(config, 'work', 'chrome', next);
  assert.deepEqual(names(next), ['month']);
});

test('#143, #304: Firefox encrypts no cookies, so only its sessions are kept', async t => {
  const { config } = setup(t, 'fails', 'file');
  const jar = new Jar([cookie('month'), cookie('visit', { expires: -1 })]);
  await keepSignIns(config, 'fox', 'firefox', jar);
  await jar.look();
  const next = new Jar();
  await keepSignIns(config, 'fox', 'firefox', next);
  assert.deepEqual(names(next), ['visit']);
});

test('#304: a damaged copy costs its sign-ins, not the browser and not the next copy', async t => {
  const { config, file } = setup(t, 'works', 'file'), said = t.mock.method(console, 'error', () => undefined);
  const jar = new Jar([cookie('visit', { expires: -1 })]);
  await keepSignIns(config, 'work', 'chrome', jar);
  await jar.look();
  writeFileSync(file('work'), 'half a file');
  const next = new Jar([cookie('basket', { expires: -1 })]);
  await keepSignIns(config, 'work', 'chrome', next);
  await next.look();
  assert.equal(said.mock.callCount(), 1, 'said once');
  const last = new Jar();
  await keepSignIns(config, 'work', 'chrome', last);
  assert.deepEqual(names(last), ['basket']);
});

test('#304: switched off, a session ends with the browser and the copy from before is gone', async t => {
  const { config, file } = setup(t, 'works', 'file');
  const jar = new Jar([cookie('visit', { expires: -1 })]);
  await keepSignIns(config, 'work', 'chrome', jar);
  await jar.look();
  assert(existsSync(file('work')));
  config.browser.persistSessionCookies = false;
  const next = new Jar();
  await keepSignIns(config, 'work', 'chrome', next);
  assert.deepEqual(names(next), []);
  next.held = [cookie('visit', { expires: -1 })];
  await next.look();
  assert(!existsSync(file('work')));
  assert.equal(keepsSessions(config, 'work'), false);
});

test('#304: the switch in the console is saved, holds at once and takes along what was kept', async t => {
  const before = process.env.WAYMARK_KEY_BACKEND, restore = replaceSavedSignIns(new SavedSignIns(async () => 'works', 'win32'));
  process.env.WAYMARK_KEY_BACKEND = 'file';
  const s = await accessServer({ access: 'token' }), token = s.master();
  t.after(async () => { await s.close(); restore(); if (before === undefined) delete process.env.WAYMARK_KEY_BACKEND; else process.env.WAYMARK_KEY_BACKEND = before; });
  const file = join(profileDataDir(s.config, 'default'), ENGINE_COOKIES), saved = () => JSON.parse(readFileSync(s.config.settingsFile, 'utf8')).browser?.persistSessionCookies;
  const set = async (value: unknown) => { const { status, body } = await s.send('/api/settings', { token, body: { persistSessionCookies: value } }); return [status, body.persistSessionCookies ?? body.error, saved()]; };
  const { body } = await s.send('/api/settings', { token });
  assert.deepEqual([body.persistSessionCookies, body.defaults.persistSessionCookies], [true, true]);
  const jar = new Jar([cookie('visit', { expires: -1 })]);
  await keepSignIns(s.config, 'default', 'chrome', jar);
  await jar.look();
  assert(existsSync(file));
  assert.deepEqual(await set(false), [200, false, false]);
  assert(!existsSync(file), 'at once, not at the next start');
  await jar.look();
  await jar.look();
  assert(!existsSync(file), 'the browser that runs writes no new one');
  assert.deepEqual(await set('yes'), [400, 'persistSessionCookies must be true or false', false]);
  assert.deepEqual(await set(true), [200, true, true]);
  await jar.look();
  assert(existsSync(file), 'a browser that was running already is kept as well');
  assert.deepEqual(await set(false), [200, false, false]);
  const next = loadConfig('desktop', { form: s.config.configProvenance!.sources[1], local: 'absent.json', quiet: true });
  assert.deepEqual([next.settingsFile, next.browser.persistSessionCookies, next.configProvenance?.problems], [s.config.settingsFile, false, undefined], 'after a restart it is off as well');
});

test('#143: another device or a removed profile leaves no sign-in behind', async t => {
  const { config, file } = setup(t, 'fails', 'file');
  const fill = async () => { const jar = new Jar([cookie('sessionKey')]); await keepSignIns(config, 'work', 'chrome', jar); await jar.look(); assert(existsSync(file('work'))); };
  await fill();
  const dir = profileDataDir(config, 'work');
  redrawPersona(loadOrCreatePersona('work', dir, { region: 'US' }), dir);
  assert(!existsSync(file('work')));
  await fill();
  forgetSignIns(config, 'work');
  assert(!existsSync(file('work')));
  // The browser of the old device runs on until the next launch.
  const jar = new Jar([cookie('sessionKey')]);
  await keepSignIns(config, 'work', 'chrome', jar);
  await jar.look();
  rotateProfilePersona(config, new AuditLog(config.audit.directory), 'work');
  jar.held.push(cookie('later'));
  await jar.look(true);
  assert(!existsSync(file('work')), 'it leaves nothing for the new one');
});

const SESSION = `sid=${VALUE}; HttpOnly; Path=/`;
for (const [name, engines, verdict, sets] of [
  ['#143: a real browser that saved nothing is signed in on its first page after a restart', ['chrome', 'edge', 'chromium'], 'fails', `sid=${VALUE}; Max-Age=86400; HttpOnly; Path=/`],
  ['#304: so is one with a sign-in for the session, also when it was made right before the end', ['chrome', 'edge', 'chromium'], 'works', SESSION],
  ['#304: and Firefox', ['firefox', 'camoufox'], 'works', SESSION]
] as const) test(name, { timeout: 100_000 }, async t => {
  // Of the Gecko browsers only Camoufox and Playwright's own Firefox can be driven; public runners have an ordinary one.
  const engine = engines.find(item => { const path = findEngineExecutable(item); return path && (item !== 'firefox' || path === firefox.executablePath()); });
  if (!engine) { t.skip(`No ${engines.join(' or ')} that can be driven on this machine`); return; }
  const { root, config, file } = setup(t, verdict, 'file', engine), chromium = engine !== 'firefox' && engine !== 'camoufox';
  const seen: string[] = [];
  const site = createServer((req, res) => {
    if (req.url === '/favicon.ico') { res.end(); return; }
    seen.push(req.headers.cookie ?? '');
    res.setHeader('content-type', 'text/html');
    // The second one belongs to this site's own pages only (CHIPS), as a shop's embedded chat would set it.
    if (req.url === '/login') res.setHeader('set-cookie', [sets, ...(chromium ? [`part=${VALUE}; Secure; SameSite=None; Partitioned; Path=/`] : [])]);
    res.end('<title>Site</title>');
  });
  await new Promise<void>(done => site.listen(0, '127.0.0.1', done));
  t.after(() => { site.closeAllConnections(); site.close(); });
  const at = (path: string) => `http://localhost:${(site.address() as AddressInfo).port}${path}`;
  const run = async (...paths: string[]) => {
    const capabilities = await createLocalCapabilities(config), runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities);
    try {
      for (const path of paths) await runtime.tabs('new', undefined, at(path), { profile: 'work' });
      return (await runtime.cookies('export', { profile: 'work' }) as { cookies: Cookie[] }).cookies.map(item => item.name).sort();
    } finally { await runtime.close(); await capabilities.close?.(); }
  };
  await run('/login');
  assert(existsSync(file('work')), 'the last look is taken before the browser is closed');
  assert.deepEqual(holding(root, VALUE), [], 'the value is nowhere in plain text');
  // What a Windows that cannot encrypt leaves: a browser folder without its cookies.
  if (verdict === 'fails') for (const path of readdirSync(join(root, 'data'), { withFileTypes: true, recursive: true }).filter(item => item.isFile() && /^Cookies/.test(item.name))) rmSync(join(path.parentPath, path.name), { force: true });
  seen.length = 0;
  const held = await run('/home', '/login');
  assert.match(seen[0], new RegExp(`\\bsid=${VALUE}`), 'the first request is already signed in');
  assert.deepEqual(held, chromium ? ['part', 'sid'] : ['sid'], 'a cookie the site sets again takes the place of the one that was handed back');
});

test('#304: several tabs closed at the same moment, as when a task ends or Waymark closes: one of them is the last, and what it held is kept', { timeout: 100_000 }, async t => {
  const engine = (['chrome', 'edge', 'chromium'] as const).find(item => findEngineExecutable(item));
  if (!engine) { t.skip('No Chromium browser on this machine'); return; }
  const { root, config } = setup(t, 'works', 'file', engine), seen: string[] = [];
  const site = createServer((req, res) => {
    if (req.url !== '/favicon.ico') seen.push(`${req.url} ${req.headers.cookie ?? ''}`);
    if (req.url === '/login') res.setHeader('set-cookie', SESSION);
    res.setHeader('content-type', 'text/html');
    res.end('<title>Site</title>');
  });
  await new Promise<void>(done => site.listen(0, '127.0.0.1', done));
  t.after(() => { site.closeAllConnections(); site.close(); });
  const run = async (paths: string[], end: (runtime: BrowserRuntime, ids: number[]) => Promise<unknown>) => {
    const capabilities = await createLocalCapabilities(config), runtime = new BrowserRuntime(config, new AuditLog(join(root, 'audit')), capabilities), ids: number[] = [];
    try {
      for (const path of paths) ids.push((await runtime.tabs('new', undefined, `http://localhost:${(site.address() as AddressInfo).port}${path}`, { profile: 'work' }) as { id: number }).id);
      await end(runtime, ids);
    } finally { await runtime.close(); await capabilities.close?.(); }
  };
  await run(['/one', '/two', '/login'], (runtime, ids) => Promise.all(ids.map(id => runtime.tabs('close', id))));
  await run(['/home'], async () => undefined);
  assert.deepEqual(seen.at(-1), `/home sid=${VALUE}`);
});
