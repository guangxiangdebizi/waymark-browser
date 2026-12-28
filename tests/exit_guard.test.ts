import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import test from 'node:test';

// #396: a Waymark that closed its data and hangs in its exit is ended, and nothing else is.
const guard = (pid: number, startedAt: string, within: number) =>
  spawnSync(process.execPath, ['--import', 'tsx', 'src/app/exitGuardEntry.ts', String(pid), startedAt, String(within)], { encoding: 'utf8', timeout: 60_000 });
const stays = async (ms: number) => {
  const child = spawn(process.execPath, ['-e', `setTimeout(() => {}, ${ms}); console.log('up')`], { stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise(done => child.stdout!.once('data', done));
  const ended = new Promise<string | number | null>(done => child.once('exit', (code, signal) => done(signal ?? code)));
  return { pid: child.pid!, ended, end: () => { child.kill('SIGKILL'); return ended; } };
};

test('a process that does not end in its time is ended, and it is said', async () => {
  const hung = await stays(60_000), { stderr, status } = guard(hung.pid, new Date().toISOString(), 500);
  assert.notEqual(await hung.ended, 0); // Windows gives a code, the others the signal
  assert.equal(status, 0);
  assert.match(stderr, new RegExp(`PID ${hung.pid}\\) had closed its data and did not end`));
});

test('one that ends by itself is left to it, and the guard goes with it', async () => {
  const child = await stays(3000), began = Date.now(), { stderr } = guard(child.pid, new Date().toISOString(), 30_000);
  assert.equal(await child.ended, 0);
  assert.equal(stderr, '');
  assert.ok(Date.now() - began < 20_000);
});

test('a process that got the number of one that is gone is not touched', async () => {
  const other = await stays(60_000), { stderr } = guard(other.pid, new Date(Date.now() - 3_600_000).toISOString(), 300);
  assert.equal(stderr, '');
  assert.doesNotThrow(() => process.kill(other.pid, 0));
  await other.end();
});
