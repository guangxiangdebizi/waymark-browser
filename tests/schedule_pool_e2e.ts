// Accelerate only the schedule clock. Python CLI, HTTP, SQLite, Chromium and
// structured observations use production paths against a local test origin.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import express from 'express';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createCapabilities } from '../src/capabilities/local.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../src/config.js';
import { mountScheduleRoutes } from '../src/http/schedules.js';
import { createBrowserRunner } from '../src/schedules/browser.js';
import { Scheduler } from '../src/schedules/scheduler.js';
import { ScheduleStore } from '../src/schedules/store.js';
import { TaskStore } from '../src/tasks/TaskStore.js';

const root = mkdtempSync(join(tmpdir(), 'wm-pool-e2e-'));
const config = loadConfig('server', { quiet: true });
Object.assign(config.browser, { headless: true, userDataDir: join(root, 'profile'), restoreWorkspace: false, settleMs: 60 });
config.browser.ambientMouse.enabled = false;
Object.assign(config.audit, { directory: join(root, 'audit'), captureScreenshots: false });
Object.assign(config.challenge, { ocrPrewarm: 'off', maxOcrAttempts: 0 });
const capabilities = await createCapabilities(config);
const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities);
const tasks = runtime.tasks = new TaskStore(join(root, 'tasks'));
new ChallengeBroker(runtime, config, capabilities);

const counts = [[50, 100, 300], [65, 105, 300], [66, 112, 302]];
const period = 6 * 3600_000;
const start = Date.parse('2026-12-16T00:00:00.000Z');
let now = start - 1;
const clock = () => now;
const db = new ScheduleStore(join(root, 'samples.sqlite'));
const scheduler = new Scheduler(db, createBrowserRunner(runtime, tasks), undefined, () => true, clock);
const app = express();
app.use(express.json());
mountScheduleRoutes(app, scheduler, async () => [], clock);
app.get('/game/:index', (req, res) => {
  const n = counts[Math.floor((now - start) / period)][Number(req.params.index)];
  const game = { '@type': 'VideoGame', aggregateRating: { ratingCount: n } };
  res.type('html').send('<!doctype html><title>Example</title><script type="application/ld+json">' +
    JSON.stringify(game) + '</script><main>' + 'Local test game description. '.repeat(40) + '</main>');
});
const server = createServer(app);
await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;

function cli(args: string[], input?: unknown): Promise<any> {
  return new Promise((done, fail) => {
    const child = execFile(process.env.PYTHON || 'python', ['-m', 'waymark_browser', '--url', base, 'schedules', ...args],
      { env: { ...process.env, PYTHONPATH: resolve('cli/src') }, windowsHide: true, timeout: 20_000 }, (error, stdout) => {
        if (error) return fail(error);
        try { done(JSON.parse(stdout)); } catch (err) { fail(err); }
      });
    child.stdin?.end(input ? JSON.stringify(input) : undefined);
  });
}

try {
  const group = { cohort: 'games', timezone: 'UTC', interval: { unit: 'hours', every: 6, anchor: new Date(start).toISOString() },
    members: [0, 1, 2].map(i => ({ name: 'Fixture ' + i, url: base + '/game/' + i })), take: 1, metric: 'ratings' };
  assert.equal((await cli(['pool', '--file', '-'], group)).preview, true);
  assert.deepEqual(db.list(), []);
  const { track, spreadMinutes } = await cli(['pool', '--file', '-', '--enable'], group);
  assert.equal(spreadMinutes, 2);
  assert.equal((await cli(['tracks'])).items[0].id, track.id);
  for (let i = 0; i < 3; i++) {
    now = start + i * period;
    const deadline = Date.now() + 60_000;
    do {
      scheduler.tick();
      await wait(100);
      // Members of one site have a minute each: let it pass once the current visit is over.
      if (!scheduler.running() && now < start + i * period + 5 * 60_000) now += 60_000;
    } while (db.list().some(item => db.history(item.id).length <= i || item.last.status === 'running') && Date.now() < deadline);
    for (const item of db.list()) {
      assert.equal(db.history(item.id).length, i + 1);
      assert.equal(item.last.status, 'succeeded');
    }
    now = start + i * period + spreadMinutes * 60_000 + track.grace;
    const result = await cli(['results', track.id, '--round', '1']);
    assert.equal(result.phase, ['collecting', 'selected', 'evaluated'][i]);
    // The accelerated clock may start a visit up to a few minutes after its slot.
    const near = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 0.05, `${actual} is not about ${expected}`);
    if (i > 0) near(result.picks.rows[0].perHour, 15 / 6);
    if (i === 2) {
      assert.equal(result.controls.measured, 2);
      near(result.picks.medianPerHour, 1 / 6);
      near(result.controls.medianPerHour, 4.5 / 6);
      assert.ok(result.medianGapPerHour < 0);
    }
    console.log(result.phase, result.medianGapPerHour ?? '');
  }
} finally {
  server.close();
  await scheduler.stop();
  await runtime.close();
}
