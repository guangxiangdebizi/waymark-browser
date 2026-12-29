import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import electronPath from 'electron';
import { desktopEnv } from '../src/app/desktopEnv.js';
import { removeDir } from './fixtures/removeDir.js';

// After building dist: tsx --test tests/windows_shortcuts_e2e.ts. No installer or real taskbar needed.
test('Windows: upgrade only Waymark links, including when File Explorer has no filesystem target', { skip: process.platform !== 'win32' }, t => {
  // An installation has long names. TEMP can be a short one (C:\Users\RUNNER~1), which Windows writes out in a shortcut.
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), 'waymark shortcuts-')));
  t.after(() => removeDir(folder));
  const env = desktopEnv({ WAYMARK_HOME: join(folder, '.waymark'), USERPROFILE: join(folder, 'home'),
    APPDATA: join(folder, 'appData'), LOCALAPPDATA: join(folder, 'localAppData') });
  const child = spawnSync(electronPath as unknown as string, [
    resolve(import.meta.dirname, 'fixtures/windowsShortcuts.cjs'), resolve('dist/app/windowsShortcuts.js')
  ], { cwd: folder, env, encoding: 'utf8', windowsHide: true });
  if (child.error) throw child.error;
  assert.equal(child.status, 0, child.stderr + child.stdout);
  assert.match(child.stdout, /Verified Windows shortcuts/);
  t.diagnostic(child.stdout.trim());
});
