import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { main, packageVersion, pythonCandidates, supportedPython, venvPython, waymarkHome } from '../npm/bin/waymark-browser.mjs';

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

test('npm launcher: on its output is only what the command says, as `mcp` speaks JSON-RPC there', t => {
  const home = process.env.WAYMARK_HOME, ran: Array<{ line: string; output: unknown }> = [], said: unknown[] = [];
  process.env.WAYMARK_HOME = mkdtempSync(join(tmpdir(), 'wm-launcher-'));
  t.after(() => { if (home === undefined) delete process.env.WAYMARK_HOME; else process.env.WAYMARK_HOME = home; t.mock.reset(); syncBuiltinESMExports(); });
  t.mock.method(console, 'log', (...words: unknown[]) => { said.push(words); });
  t.mock.method(console, 'error', () => undefined);
  // A computer with Python and without Waymark: it makes the venv, installs, then runs the command.
  t.mock.method(childProcess, 'spawnSync', (command: string, args: string[], { stdio }: { stdio?: unknown[] }) => { ran.push({ line: args.join(' '), output: stdio?.[1] }); return { status: 0, stdout: args.join(' ').includes('version_info') ? '3.12.0' : '' }; });
  syncBuiltinESMExports();
  assert.equal(main(['mcp']), 0);
  assert.deepEqual(said, []);
  const outputs = Object.fromEntries(['-m venv', '-m pip', '-m waymark_browser mcp'].map(part => [part, ran.find(({ line }) => line.includes(part))?.output]));
  assert.deepEqual(outputs, { '-m venv': 2, '-m pip': 2, '-m waymark_browser mcp': 'inherit' });
});
