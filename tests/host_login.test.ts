import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import express from 'express';
import type { Page } from 'playwright-core';
import { attachHostLogin } from '../src/tasks/hostLogin.js';
import { HumanHelp } from '../src/tasks/HumanHelp.js';
import { identifyTaskClient, TaskStore } from '../src/tasks/TaskStore.js';

test('chat handback: off by default, expiry cannot resume, stale instance rejected, no binding to other help', async t => {
  const app = express();
  app.use(express.json());
  const tasks = new TaskStore(mkdtempSync(join(tmpdir(), 'wm-host-login-unit-')));
  const task = tasks.connect('test', identifyTaskClient());
  const page = 8, help = new HumanHelp(tasks);
  const runtime = {
    tabOwnership: new Map([[page, { taskId: task.id, lastUsed: Date.now() }]]),
    async getPage() { return { isClosed: () => false } as Page; }
  };
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/host-login';
  attachHostLogin(app, tasks, help, runtime, '');
  assert.equal((await fetch(url)).status, 404);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  attachHostLogin(app, tasks, help, runtime, publicKey.export({ type: 'spki', format: 'der' }).toString('base64'));
  const { instance } = await fetch(url).then(r => r.json());
  const open = { op: 'open', owner: 'a'.repeat(64), conversation: 'b'.repeat(64), task: task.id, page, flow: randomUUID(), instance };
  async function send(input: object) {
    const payload = Buffer.from(JSON.stringify({ ...input, issuedAt: Date.now() })).toString('base64url');
    const signature = sign(null, Buffer.from('waymark.host-login.v1.' + payload), privateKey).toString('base64url');
    return fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ payload, signature }) });
  }
  assert.equal((await send({ ...open, instance: randomUUID() })).status, 409);
  const approval = help.request(task.id, { kind: 'approval', reason: 'Separate consent', page });
  assert.equal((await send(open)).status, 409);
  help.finish(approval.id, 'cancelled');
  const { request, expiresAt } = await (await send(open)).json();
  assert(request);
  const handback = { ...open, op: 'return', intent: 'owner-explicit-handback', event: 'c'.repeat(64), request };
  assert.equal((await send({ ...handback, request: approval.id })).status, 409);
  runtime.tabOwnership.get(page)!.taskId = '11111111';
  assert.equal((await send(handback)).status, 409);
  runtime.tabOwnership.get(page)!.taskId = task.id;
  t.mock.method(Date, 'now', () => expiresAt + 1000);
  assert.equal((await send(handback)).status, 409);
  assert.equal((await (await send({ ...open, op: 'status', request })).json()).expired, true);
  assert.equal((await help.wait(request, task.id, 0)).status, 'pending');
  tasks.finish(task.id, 'stopped');
  assert.equal((await help.wait(request, task.id, 0)).status, 'cancelled');
  assert.equal((await (await send(handback)).json()).ready, false);
});
