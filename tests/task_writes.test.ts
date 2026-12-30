import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { atomicWriteMetrics, atomicWritePending } from '../src/core/atomicWrite.js';
import { identifyTaskClient, TaskStore } from '../src/tasks/TaskStore.js';
import { removeDir } from './fixtures/removeDir.js';

// Each save of a task replaces its file and waits for the disk. An agent that works must not ask for that with every call.

const client = identifyTaskClient({ name: 'claude-code' });
function tasks(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-task-writes-')), store = new TaskStore(dir);
  t.after(async () => { await store.flush(); await removeDir(dir); });
  const task = store.connect('s1', client, true), file = join(dir, `${task.id}.json`);
  return { dir, store, task, file, onDisk: () => JSON.parse(readFileSync(file, 'utf8')) as { task: typeof task; named: boolean } };
}
const call = (store: TaskStore, id: string, n: number) => { store.touch(id, 'read'); store.record(id, 'read', { page: 1, url: `https://shop.test/${n}`, chars: 400, thumbnail: `shot-${n}.jpg` }); };

test('the calls of an agent are counted at once and written now and then', async t => {
  const { dir, store, task, onDisk } = tasks(t);
  call(store, task.id, 0);
  await store.flush();
  const before = atomicWriteMetrics.cycles;
  for (let n = 1; n <= 40; n++) { call(store, task.id, n); await pause(10); }
  assert.ok(atomicWriteMetrics.cycles - before <= 1, `${atomicWriteMetrics.cycles - before} times for 40 calls`);
  const next = new TaskStore(dir, undefined, undefined, { active: [task.id], bindings: [], stateless: [], recentPage: [] });
  assert.equal(next.get(task.id)!.stats.actions, 41, 'whoever reads gets the newest, written or not');
  await store.flush();
  assert.deepEqual(onDisk(), JSON.parse(JSON.stringify({ task: store.get(task.id), named: false })));
  call(store, task.id, 41);
  for (const end = Date.now() + 8000; onDisk().task.stats.actions < 42;) { assert.ok(Date.now() < end, 'nobody has to ask for it'); await pause(50); }
});

test('a new task, its name, a state and its end do not wait, and take the counters with them', async t => {
  const { store, task, file, onDisk } = tasks(t);
  const now = async (what: string, change: () => unknown) => {
    await store.flush();
    call(store, task.id, 1);
    assert.equal(atomicWritePending(file), false);
    change();
    assert.equal(atomicWritePending(file), true, what);
    while (atomicWritePending(file)) await pause(5);
    assert.deepEqual(onDisk().task, JSON.parse(JSON.stringify(store.get(task.id))), what);
  };
  assert.equal(atomicWritePending(file), true, 'a new task');
  await store.flush();
  call(store, task.id, 0);
  await now('a name', () => store.rename(task.id, 'Prices'));
  await now('a person is asked', () => store.look(task.id, { kind: 'login', reason: 'It asks for a code', since: '2027-01-01T00:00:00Z' }));
  await now('it goes on', () => store.look(task.id));
  await now('a colour', () => store.styleGroup(task, { color: 'red' } as never));
  await now('its end', () => store.finish(task.id, 'done'));
  assert.equal(onDisk().named, true);
});

test('a task that is removed while its counters wait stays away', async t => {
  const { store, task, file } = tasks(t);
  store.finish(task.id, 'idle');
  await store.flush();
  store.addThumbnail(task.id, 'late.jpg');
  assert.equal(await store.prune('9999', new Set()), 0, 'its session can come back to it');
  store.disconnect('s1', 0);
  assert.equal(await store.prune('9999', new Set()), 1);
  await store.flush();
  await pause(50);
  assert.equal(existsSync(file), false);
});

test('a process that ends right after a call keeps what was counted', t => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-task-writes-'));
  t.after(() => removeDir(dir));
  const script = `import { TaskStore, identifyTaskClient } from ${JSON.stringify(new URL('../src/tasks/TaskStore.ts', import.meta.url).href)};
    const store = new TaskStore(${JSON.stringify(dir)}), { id } = store.connect('s1', identifyTaskClient({ name: 'codex' }), true);
    await store.flush();
    for (let n = 0; n < 5; n++) store.record(id, 'read', { chars: 40 });
    process.exit(0);`;
  const { status, stderr } = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(status, 0, stderr);
  assert.equal(new TaskStore(dir).ordered()[0].stats.actions, 5);
});
