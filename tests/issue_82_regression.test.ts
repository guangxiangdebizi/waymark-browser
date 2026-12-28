import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import express from 'express';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';
import { mountScheduleRoutes } from '../src/http/schedules.js';
import { createBrowserRunner } from '../src/schedules/browser.js';
import { planSchema, type Job } from '../src/schedules/plan.js';
import { Scheduler } from '../src/schedules/scheduler.js';
import { revision, ScheduleStore, series } from '../src/schedules/store.js';

const plan = { name: 'Sample', enabled: false, time: '07:40', timezone: 'UTC', days: [1], url: 'https://example.test/' };

test('#82-1: a plan keeps its profile across restarts, unknown profiles are refused, and old plans are unchanged', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-82-store-'));
  const file = join(dir, 'schedules.sqlite');
  let store = new ScheduleStore(file);
  let profiles = [{ name: 'default' }, { name: 'jp1', label: 'Japan' }];
  const app = express().use(express.json());
  mountScheduleRoutes(app, new Scheduler(store, async () => { throw new Error('not run'); }), async () => [], Date.now, () => profiles);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(done => server.once('listening', done));
  t.after(async () => { server.close(); store.close(); await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const post = (path: string, body: unknown) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  const created = await post('/api/schedules', { ...plan, profile: 'jp1' });
  assert.equal(created.status, 200);
  const { id } = await created.json() as { id: string };
  const refused = await post('/api/schedules', { ...plan, profile: 'nope' });
  assert.equal(refused.status, 409);
  assert.match((await refused.json() as { error: string }).error, /Unknown profile "nope"/);
  assert.deepEqual((await (await fetch(base + '/api/schedules')).json() as { profiles: unknown }).profiles, profiles);
  profiles = [{ name: 'default' }];
  assert.equal((await post(`/api/schedules/${id}/enabled`, { enabled: true })).status, 409);
  store.close();
  store = new ScheduleStore(file);
  assert.equal(store.get(id).profile, 'jp1');

  const old = planSchema.parse(plan);
  assert.equal('profile' in old, false);
  assert.equal(revision(old), revision(plan));
  const job = { ...plan, id: 'a' } as Job;
  assert.notEqual(series(job), series({ ...job, profile: 'jp1' }));
  assert.notEqual(series({ ...job, cohort: 'jp1' }), series({ ...job, profile: 'jp1' }));
});

test('#82-2: collection runs in the plan\'s profile with its own cookies; a removed profile stops before any request', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-82-run-'));
  // A fresh object: the parsed profile list is cached per config object.
  const config = { ...loadConfig('server', { quiet: true }), profiles: { jp1: {} } };
  Object.assign(config.browser, { headless: true, userDataDir: join(dir, 'profile'), restoreWorkspace: false, settleMs: 60, showAgentPointer: false });
  config.browser.ambientMouse.enabled = false;
  Object.assign(config.audit, { directory: join(dir, 'audit'), captureScreenshots: false });
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), createLocalCapabilities(config));
  const seen: Array<{ cookie?: string; profiles: string[] }> = [];
  const server = createServer(async (req, res) => {
    if (req.url !== '/one') return void res.writeHead(204).end();
    const open = [...(await runtime.tabs('list') as Array<{ id: number; profile?: string }>)];
    seen.push({ cookie: req.headers.cookie, profiles: await Promise.all(open.map(tab => runtime.profileOf(tab.id))) });
    res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': `acct=run${seen.length}; Max-Age=3600` }).end(`<!doctype html><title>One</title><main><p>${'Schedule fixture text for one profile. '.repeat(40)}</p></main>`);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(async () => {
    server.closeAllConnections(); server.close();
    await runtime.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 });
  });
  const job = { ...plan, id: 'x', url: `http://127.0.0.1:${(server.address() as { port: number }).port}/one` } as Job;
  const run = createBrowserRunner(runtime);
  const signal = new AbortController().signal;
  await run({ ...job, profile: 'jp1' }, signal);
  await run(job, signal);
  await run({ ...job, profile: 'jp1' }, signal);
  assert.ok(seen[0].profiles.includes('jp1'));
  assert.equal(seen[1].profiles.includes('jp1'), false);
  assert.deepEqual(seen.map(s => s.cookie), [undefined, undefined, 'acct=run1']);
  await assert.rejects(run({ ...job, profile: 'gone' }, signal), /Profile "gone" no longer exists/);
  assert.equal(seen.length, 3);
});
