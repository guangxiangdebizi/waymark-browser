import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { runtimeBuildInfo } from '../src/core/buildInfo.js';
import { existingRecipes } from '../src/ecosystem/recipes/service.js';
import { accessServer } from './fixtures/accessServer.js';
import { startModelServer } from './fixtures/modelServer.js';

const headers = { 'X-Waymark-Local-Settings': '1' };
const strict = { strict: true, expectedPid: process.pid, expectedStartedAt: runtimeBuildInfo().startedAt };

test('#427 a pageless manual program blocks both planning and shutdown through its last write', async t => {
  const server = await accessServer({ hooks: { quit: () => assert.fail('unexpected quit') } });
  t.after(() => server.close());
  const recipes = existingRecipes(server.runtime)!;
  const person = { person: true, label: 'console', via: 'console' as const };
  const draft = await recipes.mounted.inspect({ file: 'hold.mjs', content: 'process.stdin.resume(); setInterval(() => {}, 1000)' });
  const { id } = await recipes.mounted.add(draft, person) as { id: string };
  const { run, done } = await recipes.start(id, {}, person);
  const plan = async () => (await server.send('/api/restart?strict=1', { headers })).body;
  try {
    assert.equal(server.runtime.busyCount(), 0);
    assert.deepEqual((await plan()).blockers, [{ kind: 'automation', count: 1 }]);
    const refused = await server.send('/api/restart/quit', { headers, body: { ...strict, force: true } });
    assert.equal(refused.status, 409);
    assert.equal(server.runtime.isPaused(), false);
  } finally {
    await recipes.stop(run.run);
    await done;
  }
  assert.equal((await plan()).ready, true);
});

test('#427 an assistant turn without a tab is not idle', async t => {
  const previous = process.env.WAYMARK_KEY_BACKEND;
  process.env.WAYMARK_KEY_BACKEND = 'file';
  t.after(() => { if (previous === undefined) delete process.env.WAYMARK_KEY_BACKEND; else process.env.WAYMARK_KEY_BACKEND = previous; });
  const server = await accessServer(), provider = await startModelServer();
  t.after(async () => { await server.close(); await provider.close(); });
  const post = (path: string, body: object) => server.send('/api/assistant/' + path, { headers: { 'x-waymark-local-settings': 'console' }, body });
  const key = provider.key = 'sk-' + randomUUID();
  const saved = await post('connections', { baseUrl: provider.url + '/v1', key, model: 'stand-in', untested: true });
  assert.equal(saved.status, 200);
  provider.next({ raw: [], then: 'silence' });
  const started = await post('conversations', { text: 'Read this later.' });
  assert.equal(started.status, 201);
  const plan = async () => (await server.send('/api/restart?strict=1', { headers })).body;
  try {
    assert.deepEqual((await plan()).blockers, [{ kind: 'assistant', count: 1 }]);
  } finally {
    await post('conversations/' + started.body.conversation.id + '/stop', {});
  }
  assert.equal((await plan()).ready, true);
});
