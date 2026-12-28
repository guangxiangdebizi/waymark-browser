import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import test from 'node:test';
import { promisify } from 'node:util';

// #396: a Waymark that closed its data and hangs in its exit is ended, and nothing else is.
// Keep the parent event loop free to reap a child that exits on its own while the guard watches it.
const run = promisify(execFile);
const guard = (pid: number, startedAt: string, within: number) =>
  run(process.execPath, ['--import', 'tsx', 'src/app/exitGuardEntry.ts', String(pid), startedAt, String(within)], { encoding: 'utf8', timeout: 60_000 });
const stays = async (ms: number) => {
  const child = spawn(process.execPath, ['-e', `setTimeout(() => {}, ${ms}); console.log('up')`], { stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise(done => child.stdout!.once('data', done));
  const ended = new Promise<string | number | null>(done => child.once('exit', (code, signal) => done(signal ?? code)));
  return { pid: child.pid!, ended, end: () => { child.kill('SIGKILL'); return ended; } };
};

test('a process that does not end in its time is ended, and it is said', async () => {
  const hung = await stays(60_000), { stderr } = await guard(hung.pid, new Date().toISOString(), 500);
  assert.notEqual(await hung.ended, 0); // Windows gives a code, the others the signal
  assert.match(stderr, new RegExp(`PID ${hung.pid}\\) had closed its data and did not end`));
});

test('one that ends by itself is left to it, and the guard goes with it', async () => {
  const child = await stays(3000), began = Date.now(), { stderr } = await guard(child.pid, new Date().toISOString(), 30_000);
  assert.equal(await child.ended, 0);
  assert.equal(stderr, '');
  assert.ok(Date.now() - began < 20_000);
});

test('a process that got the number of one that is gone is not touched', async () => {
  const other = await stays(60_000), { stderr } = await guard(other.pid, new Date(Date.now() - 3_600_000).toISOString(), 300);
  assert.equal(stderr, '');
  assert.doesNotThrow(() => process.kill(other.pid, 0));
  await other.end();
});
