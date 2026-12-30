import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after, before } from 'node:test';
import express from 'express';
import { chromium, type Browser } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { sendStoredFile } from '../src/http/storedFile.js';
import { removeDir } from './fixtures/removeDir.js';
import { eventually, waymarkHarness, type Agent, type WaymarkHarness } from './fixtures/waymarkServer.js';

// #228 #229 #230: three faults the console had on real instances and in no test, because the tests kept their data in a
// folder without a dot, changed the exit of idle accounts only, and never pressed "Handle it" with a finger.
const PAGES = { '/work': '<title>Work</title><h1>Work</h1><label>Text <input></label>', '/other': '<title>Other</title><h1>Other</h1>' };
let h: WaymarkHarness, ai: Agent, second: Agent, browser: Browser;
before(async () => {
  // As an instance under ~/.waymark keeps it.
  h = await waymarkHarness(PAGES, config => { config.audit.directory = join(dirname(config.audit.directory), '.waymark', 'audit'); }, { humanHelp: () => undefined });
  [ai, second, browser] = await Promise.all([h.agent('claude-code'), h.agent('codex'), chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') })]);
  await ai.call('name_session', { name: 'Weekly report' });
  await second.call('name_session', { name: 'Restock paper' });
});
after(async () => { await browser.close(); await h.close(); });

const open = async (agent: Agent, path: string, profile?: string) => {
  const { data, text } = await agent.call('tabs', { action: 'new', url: h.base + path, ...(profile ? { profile } : {}) });
  assert.ok(data.id, text);
  return data.id as number;
};
const taskOf = async (name: string) => (await h.api('/api/tasks?limit=50')).body.tasks.find((task: { name: string }) => task.name === name) as { id: string; status: string };
const change = (profile: string, body: unknown, query = '') => fetch(`${h.waymark}/api/profiles/${profile}${query}`, { method: 'PATCH', headers: { 'content-type': 'application/json', 'x-waymark-local-settings': 'console' }, body: JSON.stringify(body) }).then(async response => ({ status: response.status, body: await response.json() }));

test('#228 a picture Waymark kept is sent from a folder that starts with a dot', async () => {
  const name = '00000000-0000-4000-8000-000000000228.jpg', folder = join(h.runtime.audit.root, '..', 'screens');
  const kept = [join(h.runtime.audit.root, 'screens'), folder].find(path => { try { return readdirSync(path) && true; } catch { return false; } })!;
  assert.match(kept, /\.waymark/);
  writeFileSync(join(kept, name), 'jpeg');
  const response = await fetch(`${h.waymark}/api/audit/screens/${name}`);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'jpeg');
  for (const bad of ['..%2Fevents.jsonl', '00000000-0000-4000-8000-000000000000.jpg']) assert.equal((await fetch(`${h.waymark}/api/audit/screens/${bad}`)).status, 404);
});

test('#228 a file that is gone answers in JSON, without a path, and is not kept as an answer', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wm-stored-')), app = express();
  t.after(() => removeDir(root));
  mkdirSync(join(root, '.dot'));
  writeFileSync(join(root, '.dot', 'a.txt'), 'kept');
  app.get('/:name', (req, res) => { res.set('Cache-Control', 'private, max-age=86400'); sendStoredFile(res, join(root, '.dot', String(req.params.name))); });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise(done => server.once('listening', done));
  const at = (name: string) => fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/${name}`);
  assert.equal(await (await at('a.txt')).text(), 'kept');
  const gone = await at('b.txt');
  assert.equal(gone.status, 404);
  assert.equal(gone.headers.get('cache-control'), null);
  assert.deepEqual(await gone.json(), { error: 'not found' });
});

test('#228 every file goes out through the one place that knows about dot folders', () => {
  const sources = (folder: string): string[] => readdirSync(folder, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? sources(join(folder, entry.name)) : entry.name.endsWith('.ts') ? [join(folder, entry.name)] : []);
  const direct = sources('src').filter(path => /\.sendFile\(/.test(readFileSync(path, 'utf8'))).map(path => path.replaceAll('\\', '/'));
  assert.deepEqual(direct, ['src/http/storedFile.ts']);
});

test('#229 an exit change leaves the tabs of an agent that is between two calls, and says whose they are', async () => {
  await h.api('/api/profiles', { name: 'shop' });
  const page = await open(ai, '/work', 'shop');
  assert.equal((await taskOf('Weekly report')).status, 'working');
  const refused = await change('shop', { proxy: 'http://127.0.0.1:9' });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.reason, 'profile-working');
  assert.deepEqual([refused.body.tabs, refused.body.tasks.map((task: { name: string }) => task.name)], [1, ['Weekly report']]);
  assert.ok((await ai.call('snapshot', { page })).ok, 'the agent goes on');
  // What does not start the browser again changes at once.
  assert.equal((await change('shop', { label: 'Shop' })).status, 200);
  // Another agent hears the same; only the person at the console can go on regardless.
  const other = await second.call('profiles', { action: 'configure', profile: 'shop', proxy: 'http://127.0.0.1:9' });
  assert.equal(other.ok, false);
  assert.match(other.text, /working in profile shop/);
  // The agent whose own work it is may.
  const own = await ai.call('profiles', { action: 'configure', profile: 'shop', proxy: 'http://127.0.0.1:9' });
  assert.ok(own.ok, own.text);
});

test('#229 the person goes on after being told, or when the task has ended', async () => {
  await h.api('/api/profiles', { name: 'press' });
  const page = await open(ai, '/work', 'press');
  assert.equal((await change('press', { proxy: 'http://127.0.0.1:10' })).body.reason, 'profile-working');
  const forced = await change('press', { proxy: 'http://127.0.0.1:10' }, '?force=1');
  assert.deepEqual([forced.status, forced.body.closed], [200, 1]);
  assert.equal((await ai.call('snapshot', { page })).ok, false);
  await open(second, '/other', 'press');
  assert.equal((await change('press', { proxy: 'direct' })).body.reason, 'profile-working');
  await h.api(`/api/tasks/${(await taskOf('Restock paper')).id}/stop`, { closeTabs: false });
  assert.equal((await change('press', { proxy: 'direct' })).status, 200);
});

test('#230 "Handle it" on a phone opens the live view there, and "Done" leads back', async () => {
  const page = await open(ai, '/work'), task = (await taskOf('Weekly report')).id;
  const ask = ai.call('request_human_help', { reason: 'Please sign in', kind: 'login', page }).catch(() => undefined);
  await eventually(async () => (await h.api('/api/human-help')).body.length, 'the request');
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const shown: unknown[] = [];
  phone.on('request', request => { if (request.url().endsWith('/watch')) shown.push(request.postDataJSON()); });
  await phone.goto(`${h.waymark}/home#/`);
  await phone.locator('[data-act="help-go"]').first().tap();
  await phone.waitForURL(url => url.pathname === `/copilot/${page}`);
  assert.deepEqual(shown, [{ show: false }], 'nothing moves on the computer');
  await phone.locator('#helpBanner.show').waitFor();
  assert.match(await phone.locator('#helpReason').innerText(), /Please sign in/);
  await phone.locator('#resolveBtn').tap();
  await phone.waitForURL(url => url.pathname === '/home');
  await eventually(async () => !(await h.api('/api/human-help')).body.length, 'the answer');
  await ask;
  // An address from elsewhere cannot use the way back to leave Waymark.
  await phone.goto(`${h.waymark}/copilot/${page}?back=${encodeURIComponent('//evil.example/')}`);
  assert.equal(await phone.locator('#home').isVisible(), false);
  await phone.close();
  // This Waymark is headless: there is no window to bring to the front, and it says so.
  assert.deepEqual((await h.api(`/api/tasks/${task}/watch`, {})).body, { ok: true, page, window: false });
});
