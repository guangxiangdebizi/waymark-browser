import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { accessServer } from './fixtures/accessServer.js';

// The command line against the real server, where the tests of each side stand in for the other.
const python = process.env.WAYMARK_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');

test('#442 what the command line takes away is taken away', async t => {
  const s = await accessServer();
  t.after(() => s.close());
  const waymark = async (...words: string[]): Promise<any> => JSON.parse((await promisify(execFile)(python, ['-m', 'waymark_browser', '--url', s.base, '--json', ...words],
    { env: { ...process.env, WAYMARK_HOME: s.home, PYTHONPATH: resolve('cli/src'), PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1' }, windowsHide: true, encoding: 'utf8' })).stdout);
  const file = join(s.home, 'say.mjs');
  mkdirSync(s.home, { recursive: true });
  writeFileSync(file, 'console.log("said")');
  const added = await waymark('recipes', 'add', file, '--when', 'every day 08:30'), { id: schedule } = added.schedule;
  assert.equal(added.id, 'mine.say');
  const gone = await waymark('recipes', 'remove', 'mine.say');
  assert.deepEqual(gone.schedules, [schedule]);
  assert.equal((await s.send('/api/recipes/mine.say')).status, 400);
  assert.equal((await waymark('schedules', 'purge', schedule, '--confirm')).purged, true);
  assert.deepEqual((await waymark('schedules', 'list')).items, []);

  // Another program that keeps to the documented address says nothing of a body either.
  await waymark('recipes', 'add', file);
  assert.equal((await s.send('/api/recipes/mine.say', { method: 'DELETE' })).status, 200);
  assert.equal((await s.send('/api/recipes/mine.say', { method: 'DELETE', headers: { 'content-type': 'text/plain' } })).status, 400, 'it is gone');
  assert.equal((await s.send('/api/recipes/mine.say', { method: 'POST' })).status, 415, 'a page can send a form without a body');
});
