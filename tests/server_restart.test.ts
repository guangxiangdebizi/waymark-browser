import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { TokenStore } from '../src/core/auth/tokenStore.js';
import { startServer } from '../src/server.js';
import type { AppConfig } from '../src/types.js';
import { identifyTaskClient, type TaskStore } from '../src/tasks/TaskStore.js';
import { accessServer } from './fixtures/accessServer.js';
import { perceptionHarness } from './fixtures/perception.js';
import { freeLoopbackPort } from './fixtures/freePort.js';

test('server close drains the last task update before its data directory is handed back', async t => {
  const fixture = await accessServer();
  const tasks = fixture.runtime.tasks as TaskStore;
  const task = tasks.connect('test', identifyTaskClient({ name: 'test' }), true);
  const flush = tasks.flush.bind(tasks);
  let drained: string | undefined;
  t.mock.method(tasks, 'flush', async () => {
    await flush();
    drained = JSON.parse(readFileSync(join(fixture.config.taskDirectory!, task.id + '.json'), 'utf8')).task.status;
  });
  await fixture.close();
  assert.equal(drained, 'done');
});

test('a failed bind and a normal stop each release the store and restore the audit listener', async t => {
  let config!: AppConfig;
  const h = await perceptionHarness({}, given => { config = given; });
  config.taskDirectory = join(h.dir, 'tasks');
  t.after(() => h.close());
  const closed = t.mock.method(TokenStore.prototype, 'close');
  const prior = h.runtime.audit.onRecord = () => {};
  const start = () => startServer(config, h.runtime, new ChallengeBroker(h.runtime, config, h.capabilities));
  config.server = { host: '127.0.0.1', port: Number(new URL(h.base).port) };
  await assert.rejects(start, { code: 'EADDRINUSE' });
  const failed = [closed.mock.callCount(), h.runtime.audit.onRecord === prior];
  config.server.port = await freeLoopbackPort();
  const server = await start();
  await server.close();
  assert.deepEqual([failed, [closed.mock.callCount(), h.runtime.audit.onRecord === prior]], [[1, true], [2, true]]);
});
