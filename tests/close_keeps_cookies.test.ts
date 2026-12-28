import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { stopOwnedBrowser } from '../src/browser/engine/ownedProcess.js';
import { removeDir } from './fixtures/removeDir.js';

/**
 * #123: Chrome writes a new cookie to its file after up to 30 seconds, or when it closes. On Linux and macOS it was
 * killed right after it was asked to close, so a sign-in made just before could be gone, and a synced copy lacked it.
 */
const child = async (code: string, ...args: string[]) => {
  const proc = spawn(process.execPath, ['-e', `process.stdout.write('up');${code}`, ...args], { detached: true, stdio: ['ignore', 'pipe', 'inherit'] });
  await once(proc.stdout!, 'data');
  return proc;
};

test('#123 a browser that was asked to close may finish writing before it is ended', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'waymark-close-')), file = join(folder, 'cookies');
  t.after(() => removeDir(folder));
  const proc = await child(`setTimeout(() => require('fs').writeFileSync(process.argv[1], 'sid'), 400)`, file);
  await stopOwnedBrowser(proc, true);
  assert.ok(existsSync(file), 'its last cookies are on the disk');
  assert.equal(proc.exitCode, 0);
});

test('#123 one that does not close is still ended, and one that was not asked is ended at once', async () => {
  for (const [graceful, least, most] of [[true, 2900, 8000], [false, 0, 2000]] as const) {
    const proc = await child('setInterval(() => {}, 1000)'), began = Date.now();
    await stopOwnedBrowser(proc, graceful);
    const took = Date.now() - began;
    assert.ok(took >= least && took < most, `${graceful}: ${took} ms`);
    assert.notEqual(proc.exitCode ?? proc.signalCode, null);
  }
});
