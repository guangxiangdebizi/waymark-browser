import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { killGroup } from '../src/core/platform/posix.js';

const posix = { skip: process.platform === 'win32' ? 'Windows has no process groups' : false };

test('a group that has ended and was not collected yet counts as ended', posix, async () => {
  // A parent that does not collect its child: a browser that Waymark did not start itself, or one that ended this moment.
  const parent = spawn('python3', ['-c', 'import subprocess,sys,time\nc=subprocess.Popen(["/bin/sh","-c","exit 0"],start_new_session=True)\ntime.sleep(0.3)\nprint(c.pid,flush=True)\nsys.stdin.read()'], { stdio: ['pipe', 'pipe', 'inherit'] });
  try {
    const [said] = await once(parent.stdout, 'data');
    await killGroup(Number(String(said)));
  } finally { parent.stdin.end(); }
  await once(parent, 'exit');
});

test('a group that runs is ended, and one that is gone is no error', posix, async () => {
  const child = spawn('/bin/sh', ['-c', 'sleep 60 & sleep 60'], { detached: true, stdio: 'ignore' }), ended = once(child, 'exit');
  await killGroup(child.pid!);
  assert.deepEqual(await ended, [null, 'SIGKILL']);
  await killGroup(child.pid!);
});

test('the group of somebody else is an error', { skip: posix.skip || (process.getuid?.() === 0 ? 'root may end every group' : false) }, async t => {
  const denied = () => { throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' }); };
  t.mock.method(process, 'kill', denied);
  await assert.rejects(killGroup(4711), { code: 'EPERM' });
});
