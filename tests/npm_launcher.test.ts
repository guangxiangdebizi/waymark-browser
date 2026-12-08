import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { packageVersion, pythonCandidates, supportedPython, venvPython, waymarkHome } from '../npm/bin/waymark-browser.mjs';

test('npm launcher: same version as the app and the Python CLI it installs', () => {
  const cli = readFileSync('cli/src/waymark_browser/__init__.py', 'utf8').match(/__version__ = "(.+?)"/)?.[1];
  const app = JSON.parse(readFileSync('package.json', 'utf8')).version;
  assert.equal(packageVersion(), cli);
  assert.equal(packageVersion(), app);
});

test('npm launcher: finds a Python 3.9+ and keeps its venv under WAYMARK_HOME', () => {
  assert.equal(supportedPython('3.12.4\n'), true);
  assert.equal(supportedPython('3.9.0'), true);
  assert.equal(supportedPython('3.8.18'), false);
  assert.equal(supportedPython('2.7.18'), false);
  assert.deepEqual(pythonCandidates({ WAYMARK_PYTHON: '/opt/py' }, false), [['/opt/py'], ['python3'], ['python']]);
  const windows = pythonCandidates({ LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' }, true);
  assert.deepEqual(windows[0], ['py', '-3']);
  assert.ok(windows.some(([command]) => command.endsWith(join('Python312', 'python.exe'))));
  assert.equal(waymarkHome({ WAYMARK_HOME: '/tmp/wm' }), '/tmp/wm');
  assert.equal(venvPython('/v', false), join('/v', 'bin', 'python'));
  assert.equal(venvPython('/v', true), join('/v', 'Scripts', 'python.exe'));
});
