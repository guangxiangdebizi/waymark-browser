import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import test from 'node:test';
import { serverEntry, waymarkCommand } from '../src/tasks/clientSetup.js';
import { clients, clientTargets, connectClient } from '../src/tasks/clients.js';
import { removeDir } from './fixtures/removeDir.js';

// #487: an app opened from the Dock of macOS has the PATH of launchd, where no `waymark` is.
const mcp = 'http://127.0.0.1:9561/mcp?profile=extended';

test('#487: on macOS and Linux a client gets the path of the command line, while that file is there', t => {
  const home = mkdtempSync(join(tmpdir(), 'wm-command-')), before = process.env.WAYMARK_HOME;
  t.after(() => { if (before === undefined) delete process.env.WAYMARK_HOME; else process.env.WAYMARK_HOME = before; removeDir(home); });
  // Absolute for the systems this is about, and there on the one that tests it.
  const command = join(home, 'bin', 'waymark').split(sep).join('/').replace(/^[A-Za-z]:/, '');
  mkdirSync(dirname(command), { recursive: true });
  writeFileSync(command, '');
  assert.equal(waymarkCommand('darwin', home), 'waymark', 'nothing was left by an older command line');
  writeFileSync(join(home, 'command-path'), command + '\n');
  assert.equal(waymarkCommand('darwin', home), command);
  assert.equal(waymarkCommand('linux', home), command);
  assert.equal(waymarkCommand('win32', home), 'waymark', 'Windows gives every app the PATH of the person');
  process.env.WAYMARK_HOME = home;
  assert.equal((serverEntry('workbuddy', mcp, false) as { command: string }).command, process.platform === 'win32' ? 'waymark' : command);
  unlinkSync(command);
  assert.equal(waymarkCommand('darwin', home), 'waymark');
  writeFileSync(join(home, 'command-path'), 'waymark\n');
  assert.equal(waymarkCommand('darwin', home), 'waymark', 'a bare name is no path');
});

test('#487: an entry whose command is gone is not called connected, and connecting again repairs it', { skip: process.platform === 'win32' && 'Waymark writes no path there' }, t => {
  const home = mkdtempSync(join(tmpdir(), 'wm-command-')), targets = clientTargets(home, {}, 'linux').filter(({ kind }) => kind === 'workbuddy');
  t.after(() => removeDir(home));
  const [{ path }] = targets, args = ['mcp', '--url', 'http://127.0.0.1:9561/mcp', '--profile', 'core'];
  const state = () => { const [{ configured, setupIssue }] = clients({ ordered: () => [] } as never, mcp, targets); return [configured, setupIssue]; };
  const put = (command: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, JSON.stringify({ mcpServers: { other: { command: 'x' }, waymark: { command, args } } })); };
  put(join(home, 'removed', 'waymark'));
  assert.deepEqual(state(), [false, 'update']);
  assert.equal(connectClient('workbuddy', mcp, targets).changed, true);
  const { mcpServers } = JSON.parse(readFileSync(path, 'utf8')) as { mcpServers: Record<string, unknown> };
  assert.deepEqual(mcpServers, { other: { command: 'x' }, waymark: { command: waymarkCommand(), args } }, 'with the tools it had, and nothing else touched');
  assert.deepEqual(state(), [true, undefined]);
  put('waymark');
  assert.deepEqual(state(), [true, undefined], 'a bare name may well be found: it is left alone');
  assert.equal(connectClient('workbuddy', mcp, targets).changed, false);
});
