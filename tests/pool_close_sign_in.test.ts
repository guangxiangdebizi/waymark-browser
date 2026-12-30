import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ExternalEnginePool, findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { loadConfig } from '../src/config.js';
import { replaceProfiles } from '../src/profiles.js';
import { removeDir } from './fixtures/removeDir.js';

// #503: a pool of browsers that closed said "Waymark could not keep the sign-ins of p". The sign-ins are sealed beside the
// settings file, and the labs that said so had none. A Waymark always has one, and what is signed in stays signed in.

/** A Waymark that starts in `root`: its configuration read anew, as after a restart. */
function configAt(root: string, engine: string) {
  const form = join(root, 'waymark.json');
  writeFileSync(form, JSON.stringify({ settingsFile: join(root, 'settings.json'), network: { checkEgress: false }, browser: { userDataDir: join(root, 'profile'), headless: true, ...(process.env.WAYMARK_CHROME ? { executablePath: process.env.WAYMARK_CHROME } : {}) } }));
  const config = loadConfig('server', { form, local: join(root, 'none.json'), quiet: true });
  replaceProfiles(config, { anna: { engine }, ben: { engine }, visitor: { engine, cookies: { anonymous: true } } } as never);
  return config;
}

test('#503 accounts that are signed in when a pool of browsers closes are signed in when it opens again, and nothing is said', { timeout: 120_000 }, async t => {
  const engine = findEngineExecutable('chrome') ? 'chrome' as const : findEngineExecutable('chromium', process.env.WAYMARK_CHROME) ? 'chromium' as const : undefined;
  if (!engine) { t.skip('No Chrome on this host'); return; }
  const root = mkdtempSync(join(tmpdir(), 'wm-pool-close-')), said = t.mock.method(console, 'error', () => undefined);
  const server = createServer((request, response) => {
    const { pathname, searchParams } = new URL(request.url!, 'http://localhost'), who = searchParams.get('who');
    // One that lasts as long as the browser, and one with a date.
    if (pathname === '/in') response.setHeader('set-cookie', [`session=${who}; HttpOnly`, `remember=${who}; Max-Age=86400`]);
    response.setHeader('content-type', 'text/html').end(`<title>${request.headers.cookie ?? 'nobody'}</title>`);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const site = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, names = ['anna', 'ben', 'visitor'];
  // A key of its own, as where nobody is signed in to Windows: Chrome itself keeps no cookie there (#143).
  const before = process.env.WAYMARK_KEY_BACKEND;
  process.env.WAYMARK_KEY_BACKEND = 'file';
  t.after(() => { if (before === undefined) delete process.env.WAYMARK_KEY_BACKEND; else process.env.WAYMARK_KEY_BACKEND = before; });
  const start = () => {
    const pool = new ExternalEnginePool(configAt(root, engine), async () => 0);
    return { pool, visit: async (name: string, path: string) => { const page = await pool.openPage(name, engine, () => undefined); await page.goto(site + path); return (await page.title()).split('; ').sort().join(' '); } };
  };
  try {
    const first = start();
    for (const name of names) assert.equal(await first.visit(name, `/in?who=${name}`), 'nobody');
    await first.pool.closeAll();
    const next = start();
    const seen = [];
    for (const name of names) seen.push(await next.visit(name, '/'));
    await next.pool.closeAll();
    assert.deepEqual(seen.slice(0, 2), ['remember=anna session=anna', 'remember=ben session=ben']);
    // Waymark keeps nothing of a visitor. Chrome keeps a cookie with a date by itself where it can encrypt it (#516).
    assert.doesNotMatch(seen[2], /session/, 'a visitor leaves no session behind, and that is no loss');
    assert.deepEqual(said.mock.calls.map(({ arguments: [text] }) => String(text)).filter(text => /sign-in/.test(text)), []);
  } finally { server.closeAllConnections(); server.close(); await removeDir(root); }
});

test('#503 a Waymark whose configuration names no settings file does not start, so none runs that could not keep a sign-in for that', t => {
  const root = mkdtempSync(join(tmpdir(), 'wm-no-settings-')), form = join(root, 'waymark.json');
  t.after(() => removeDir(root));
  writeFileSync(form, JSON.stringify({ settingsFile: null }));
  for (const mode of ['server', 'desktop'] as const) {
    assert.ok(loadConfig(mode, { local: join(root, 'none.json'), quiet: true, settings: false }).settingsFile);
    assert.throws(() => loadConfig(mode, { form, local: join(root, 'none.json'), quiet: true }), /must be of type string/);
  }
});
