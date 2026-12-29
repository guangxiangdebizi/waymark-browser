import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { registerRuntimeState } from '../src/browser/session/profileCookieJar.js';
import { runtimeBuildInfo } from '../src/core/buildInfo.js';
import { instanceId, INSTANCE_FILE, pathScope } from '../src/core/instanceId.js';
import { acquireUserDataLock, LOCK_FILE } from '../src/core/userDataLock.js';
import type { WaymarkError } from '../src/errors.js';
import { attachLifecycleApi } from '../src/http/lifecycleApi.js';
import { removeDir } from './fixtures/removeDir.js';

const temp = () => mkdtempSync(join(tmpdir(), 'wm-instance-'));

test('#131 an instance keeps its id when its data folder moves, and a first start adopts the old path key', () => {
  const root = temp();
  try {
    const before = join(root, 'release', 'profile');
    mkdirSync(before, { recursive: true });
    const id = instanceId(before);
    assert.equal(id, pathScope(before), 'the store named before ids existed is still found');
    const after = join(root, 'instances', 'profile');
    mkdirSync(join(root, 'instances'));
    renameSync(before, after);
    assert.notEqual(pathScope(after), id);
    assert.equal(instanceId(after), id);
    // A damaged or hostile marker never becomes part of a file name.
    writeFileSync(join(after, INSTANCE_FILE), JSON.stringify({ version: 1, id: '../../elsewhere' }));
    assert.equal(instanceId(after), pathScope(after));
  } finally { removeDir(root); }
});

test('#132 a stale lock that cannot be removed is reported as such, not as a running instance', () => {
  const dir = temp();
  const fs = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');
  const unlink = fs.unlinkSync;
  const file = join(dir, LOCK_FILE);
  writeFileSync(file, JSON.stringify({ token: 'old', pid: 99999999, processStartTime: '', startedAt: '2020-01-01T00:00:00.000Z' }));
  try {
    fs.unlinkSync = () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); };
    syncBuiltinESMExports();
    assert.throws(() => acquireUserDataLock(dir), (error: WaymarkError) => {
      assert.match(error.message, /cannot remove the stale lock file .*EPERM/);
      assert.doesNotMatch(error.message, /already in use/);
      assert.equal(error.data.staleLock, true);
      assert.equal(error.data.holderPid, 99999999);
      return true;
    });
  } finally {
    fs.unlinkSync = unlink;
    syncBuiltinESMExports();
  }
  acquireUserDataLock(dir).release();
  assert.equal(existsSync(file), false);
  removeDir(dir);
});

async function lifecycle(state: { busy?: number; runs?: number; help?: string; challenge?: string; quit?: boolean; pages?: Map<number, unknown>; download?: boolean; shard?: boolean }) {
  const dir = temp();
  const calls: string[] = [];
  const app = express();
  app.use(express.json());
  const tabOwnership = new Map();
  if (state.pages) registerRuntimeState({
    tabOwnership, pages: state.pages, pageDownloads: { get inProgress() { return state.download; } },
    shards: { summaries: () => state.shard ? [{}] : [] }
  });
  attachLifecycleApi(app, {
    config: { browser: { userDataDir: dir } } as never,
    runtime: { tabOwnership, busyCount: () => state.busy ?? 0, setPaused: (on: boolean) => calls.push(`paused:${on}`), audit: { record: () => calls.push('audit') } } as never,
    challenges: { list: () => (state.challenge ? [{ status: state.challenge }] : []) } as never,
    help: { list: () => (state.help ? [{ status: state.help }] : []) } as never,
    runningSchedules: () => state.runs ?? 0,
    ...(state.quit === false ? {} : { quit: () => calls.push('quit') })
  });
  const server = await new Promise<Server>(done => { const listening = app.listen(0, '127.0.0.1', () => done(listening)); });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const ask = async (method: string, path: string, body?: unknown, headers: Record<string, string> = { 'X-Waymark-Local-Settings': '1' }) => {
    const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json() as Record<string, any> };
  };
  return { ask, calls, close: () => { server.closeAllConnections(); server.close(); removeDir(dir); } };
}

test('#427 unattended restarts ask every frame, wait on an unknown answer and recheck before pausing', async () => {
  const pages = new Map<number, unknown>(), app = await lifecycle({ pages });
  const strict = { strict: true, expectedPid: process.pid, expectedStartedAt: runtimeBuildInfo().startedAt };
  const quit = (body = {}) => app.ask('POST', '/api/restart/quit', { ...strict, ...body });
  try {
    const plan = await app.ask('GET', '/api/restart?strict=1');
    assert.equal(plan.body.strict, true);
    assert.equal(plan.body.ready, true);
    const broken = () => Promise.reject(new Error('unavailable'));
    const frames = Array.from({ length: 6 }, (_, i) => ({ isDetached: () => false, evaluate: i === 5 ? broken : async () => false }));
    pages.set(7, { isClosed: () => false, evaluate: broken, frames: () => frames, url: () => 'about:blank' });
    assert.equal((await app.ask('GET', '/api/restart')).body.ready, true, 'the manual plan is unchanged');
    assert.equal((await app.ask('GET', '/api/restart?strict=1')).body.ready, false);
    const refused = await quit({ force: true, handover: true });
    assert.equal(refused.status, 409);
    assert.deepEqual(refused.body.blockers[0].pages, [7]);
    pages.clear();
    assert.equal((await quit({ expectedStartedAt: 'another listener' })).status, 409);
    assert.deepEqual(app.calls, []);
    assert.equal((await quit()).status, 200);
  } finally { app.close(); }
});

test('#427 automatic restart cannot assume idle when a worker owns tabs, transfers run or state is unavailable', async () => {
  for (const state of [{}, { pages: new Map(), download: true }, { pages: new Map(), shard: true }]) {
    const app = await lifecycle(state);
    try {
      const plan = await app.ask('GET', '/api/restart?strict=1');
      assert.equal(plan.body.ready, false);
      assert.equal(plan.body.blockers[0].kind, 'download' in state ? 'download' : 'state_unknown');
      assert.deepEqual(app.calls, []);
    } finally { app.close(); }
  }
});

test('#131 a clean quit waits for work, never pauses running work to find out, and answers before closing', async () => {
  for (const [state, kind] of [[{ busy: 1 }, 'busy_tabs'], [{ runs: 1 }, 'schedule'], [{ help: 'pending' }, 'human_help'], [{ challenge: 'human_required' }, 'challenge']] as const) {
    const app = await lifecycle(state);
    try {
      const seen = await app.ask('GET', '/api/restart');
      assert.equal(seen.body.ready, false);
      assert.deepEqual(seen.body.blockers.map((b: { kind: string }) => b.kind), [kind]);
      const refused = await app.ask('POST', '/api/restart/quit', {});
      assert.equal(refused.status, 409);
      assert.deepEqual(app.calls, [], 'pausing interrupts work, so a refusal must not touch it');
      assert.equal((await app.ask('POST', '/api/restart/quit', { force: true })).status, 200);
    } finally { app.close(); }
  }
  const idle = await lifecycle({ help: 'resolved', challenge: 'resolved' });
  try {
    assert.equal((await idle.ask('GET', '/api/restart')).body.ready, true);
    assert.equal((await idle.ask('POST', '/api/restart/quit', {})).status, 200);
    await new Promise(done => setTimeout(done, 20));
    assert.deepEqual(idle.calls, ['paused:true', 'audit', 'quit']);
  } finally { idle.close(); }
});

test('#131 web pages cannot ask Waymark to quit, and a host that cannot close itself says so', async () => {
  const app = await lifecycle({});
  try {
    for (const headers of [{}, { 'X-Waymark-Local-Settings': '1', Origin: 'https://example.org' }, { 'X-Waymark-Local-Settings': '1', Referer: 'http://127.0.0.1/home' }]) {
      assert.equal((await app.ask('POST', '/api/restart/quit', { force: true }, headers as Record<string, string>)).status, 403);
      assert.equal((await app.ask('GET', '/api/restart', undefined, headers as Record<string, string>)).status, 403);
    }
    assert.deepEqual(app.calls, []);
  } finally { app.close(); }
  const embedded = await lifecycle({ quit: false });
  try { assert.equal((await embedded.ask('POST', '/api/restart/quit', {})).status, 501); } finally { embedded.close(); }
});
