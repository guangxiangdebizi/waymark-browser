import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { removeWorkingDirectory } from '../isolation/launch.js';

/** A process that lives in the directory: Windows does not let it go while that runs, as with a browser that is still ending. */
async function lodger(dir: string, ms: number) { const child = spawn(process.execPath, ['-e', `console.log('in'); setTimeout(() => {}, ${ms})`], { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }); await once(child.stdout, 'data'); return child; }

test('a working directory that is still in use is waited for, and others go on meanwhile', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-exec-')); writeFileSync(join(dir, 'a.txt'), 'x'); const child = await lodger(dir, 1500), ended = once(child, 'exit');
  let ticks = 0; const timer = setInterval(() => { ticks++; }, 50), got = await removeWorkingDirectory(dir, 20_000); clearInterval(timer); await ended;
  assert.deepEqual(got, { clean: true, reason: null, evidence: { working_directory: 'removed' } }); assert.equal(existsSync(dir), false);
  if (process.platform === 'win32') assert.ok(ticks > 5, 'the wait blocked everything else');
});

test('one that never comes free is reported, not hidden', { skip: process.platform !== 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-exec-')), child = await lodger(dir, 60_000), got = await removeWorkingDirectory(dir, 600);
  assert.equal(got.clean, false); assert.match(got.reason ?? '', /could not be removed/); child.kill(); await once(child, 'exit'); assert.equal((await removeWorkingDirectory(dir, 10_000)).clean, true);
});
