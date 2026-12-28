import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { darwinPlatform } from '../src/core/platform/darwin.js';
import { programOf, type HostPlatform, type RunTool } from '../src/core/platform/HostPlatform.js';
import { linuxPlatform, statOfEnded } from '../src/core/platform/linux.js';
import { win32Platform } from '../src/core/platform/win32.js';
import { acquireUserDataLock, LOCK_FILE, lockHolder } from '../src/core/userDataLock.js';
import { host } from '../src/platform.js';
import type { WaymarkError } from '../src/errors.js';
import { removeDir } from './fixtures/removeDir.js';

// Issue #119: the start of a process, on each system, tells the holder of a lock from a program that got its number later.

const exits = (status: number): RunTool => () => { throw Object.assign(new Error('failed'), { status }); };
const windowsAnswer = (facts: object): RunTool => () => Buffer.from(JSON.stringify(facts)).toString('base64') + '\r\n';
const holderOf = (record: Parameters<typeof lockHolder>[0], platform: HostPlatform) => lockHolder(record, platform, Date.parse('2026-12-23T07:00:00.000Z'));

test('the start of a process is read on Windows, macOS and Linux', () => {
  const windows = win32Platform(windowsAnswer({ image: 'node.exe', command: '"C:\\Program Files\\nodejs\\node.exe" dist\\index.js --token wmk_secret', started: '2026-12-23T05:48:27.5700000Z' }));
  assert.deepEqual(windows.describeProcess(49488), { startToken: '', startedAt: Date.parse('2026-12-23T05:48:27.570Z'), command: '"C:\\Program Files\\nodejs\\node.exe" dist\\index.js …' });
  assert.deepEqual(win32Platform(windowsAnswer({ image: 'svchost.exe', command: null, started: '2026-12-23T05:48:27Z' })).describeProcess(4), { startToken: '', startedAt: Date.parse('2026-12-23T05:48:27Z'), command: 'svchost.exe' },
    'a process of another account keeps its command to itself, not its start');

  let asked: string[] = [];
  const mac = darwinPlatform((file, args, options) => { asked = [file, ...args, options?.env?.TZ ?? '', options?.env?.LC_ALL ?? '']; return 'Sat Dec  5 05:48:27 2026     node dist/index.js --port 9590\n'; });
  assert.deepEqual(mac.describeProcess(77), { startToken: '', startedAt: Date.parse('2026-12-05T05:48:27Z'), command: 'node dist/index.js …' });
  assert.deepEqual(asked, ['/bin/ps', '-ww', '-o', 'lstart=,command=', '-p', '77', 'UTC0', 'C']);

  const files: Record<string, string> = {
    '/proc/77/stat': `77 (we (ird) name) S ${Array.from({ length: 18 }, (_, i) => i + 4).join(' ')} 123456 0 0`,
    '/proc/stat': 'cpu 1 2 3\nbtime 1798000000\n', '/proc/77/cmdline': 'node\0dist/index.js\0--port\x009590\0'
  };
  const read = (path: string) => { if (path in files) return files[path]; throw Object.assign(new Error(path), { code: 'ENOENT' }); };
  assert.deepEqual(linuxPlatform(read).describeProcess(77), { startToken: '123456', startedAt: 1798001234560, command: 'node dist/index.js …' });
  assert.equal(linuxPlatform(read).processStartToken(77), '123456');
});

test('"no such process" and "the system did not say" are different answers', () => {
  assert.equal(win32Platform(exits(3)).describeProcess(1), 'gone');
  assert.equal(win32Platform(exits(1)).describeProcess(1), undefined);
  assert.equal(win32Platform(() => 'not base64 JSON').describeProcess(1), undefined);
  assert.equal(darwinPlatform(exits(1)).describeProcess(1), 'gone');
  assert.equal(darwinPlatform(() => { throw Object.assign(new Error('ETIMEDOUT'), { status: null }); }).describeProcess(1), undefined);
  assert.equal(linuxPlatform(() => { throw Object.assign(new Error('gone'), { code: 'ENOENT' }); }).describeProcess(1), 'gone');
  assert.equal(linuxPlatform(() => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); }).describeProcess(1), undefined);
});

test('a lock whose PID is alive but started after the lock was written is stale; a holder, or a silent system, keeps it', () => {
  // The case of 2026-12-23: the lock was written at 05:48:27Z by a run that was killed; the number was given out again.
  const record = (token: string) => ({ token, pid: process.ppid, processStartTime: '', startedAt: '2026-12-23T05:48:27.570Z' });
  const at = (started: string | null) => win32Platform(windowsAnswer({ image: 'other.exe', command: 'other.exe', started }));
  assert.equal(holderOf(record('a'), at('2026-12-23T06:19:02.0000000Z')).alive, false, 'the number belongs to a newer, unrelated program');
  assert.equal(holderOf(record('b'), at('2026-12-23T05:48:26.1000000Z')).alive, true, 'the process that wrote the lock');
  assert.equal(holderOf(record('c'), at(null)).alive, true, 'no start time: the profile is not taken from anyone');
  assert.equal(holderOf(record('d'), win32Platform(exits(1))).alive, true, 'the tool failed: the same');
  assert.equal(holderOf(record('e'), win32Platform(exits(3))).alive, false);
  const mac = (line: string) => darwinPlatform(() => line);
  assert.equal(holderOf(record('f'), mac('Wed Dec 23 06:19:02 2026 other')).alive, false);
  assert.equal(holderOf(record('g'), mac('Wed Dec 23 05:48:27 2026 node dist/index.js')).alive, true);
});

test('the system is asked only about a lock that is in the way, and not again for each retry', () => {
  let asked = 0;
  const counting: HostPlatform = { ...win32Platform(), describeProcess: () => { asked++; return { startToken: '', startedAt: 0, command: 'node dist/index.js' }; } };
  const old = { token: 'held', pid: process.ppid, processStartTime: '', startedAt: '2026-01-01T00:00:00.000Z' };
  assert.equal(lockHolder({ ...old, pid: 99999999 }, counting).alive, false);
  assert.equal(asked, 0, 'nobody has the number');
  assert.equal(lockHolder({ ...old, startedAt: new Date().toISOString() }, counting).alive, true);
  assert.equal(asked, 0, 'a lock of this moment');
  for (let i = 0; i < 20; i++) assert.equal(lockHolder(old, counting).facts?.command, 'node dist/index.js');
  assert.equal(asked, 1);
  const dir = mkdtempSync(join(tmpdir(), 'waymark-platform-'));
  try {
    // Asking takes a second program, which is never this fast; a busy disk may make one of the three slow.
    const took = [1, 2, 3].map(() => { const before = process.hrtime.bigint(); acquireUserDataLock(dir).release(); return Number(process.hrtime.bigint() - before) / 1e6; });
    assert.ok(Math.min(...took) < 200, `a start without a lock in the way asks nothing: ${took.map(Math.round)} ms`);
  } finally { removeDir(dir); }
});

test('a start with a reused PID takes the directory; a live holder is refused by name, command and start', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'waymark-platform-'));
  const other = spawn(process.execPath, ['-e', 'console.log(1);setInterval(()=>{},1000)', '--', '--password', 'hunter2'], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await once(other.stdout!, 'data');
    const write = (startedAt: string) => writeFileSync(join(dir, LOCK_FILE), JSON.stringify({ token: startedAt, pid: other.pid, processStartTime: '', startedAt }));
    write('2026-01-01T00:00:00.000Z');
    const mine = acquireUserDataLock(dir);
    assert.equal(mine.info.pid, process.pid);
    mine.release();
    // Written after that process started: it is the holder. An hour ahead, so that the lock is not "of this moment".
    write(new Date(Date.now() + 3_600_000).toISOString());
    assert.throws(() => acquireUserDataLock(dir), (error: WaymarkError) => {
      assert.match(error.message, new RegExp(`PID ${other.pid}.*That process is: .*node.*, running since 20.*Nothing was started or changed`));
      assert.ok(Math.abs(Date.parse(String(error.data.holderProcessStartedAt)) - Date.now()) < 60_000);
      assert.doesNotMatch(JSON.stringify(error.data) + error.message, /hunter2|password/);
      return true;
    });
    assert.equal(existsSync(join(dir, LOCK_FILE)), true);
  } finally { other.kill('SIGKILL'); removeDir(dir); }
});

test('a lock left by an earlier process that had our own PID is stale', () => {
  // A container starts its program under the same number every time.
  const old = { token: 'own', pid: process.pid, processStartTime: '', startedAt: '2026-01-01T00:00:00.000Z' };
  assert.equal(lockHolder(old).alive, false);
});

test('this computer answers about a real process', () => {
  const facts = host.describeProcess(process.pid);
  assert.ok(facts && facts !== 'gone');
  assert.ok(Math.abs(facts.startedAt! - (Date.now() - process.uptime() * 1000)) < 2500);
  assert.match(facts.command!, /node/);
  assert.equal(host.describeProcess(99999999), 'gone');
});

test('a command is shown up to its first option or address', () => {
  assert.equal(programOf('mysql -phunter2'), 'mysql …');
  assert.equal(programOf('curl https://user:pw@example.test/'), 'curl …');
  assert.equal(programOf('tool KEY=value run'), 'tool …');
  assert.equal(programOf('C:\\Windows\\tool.exe /password:x'), 'C:\\Windows\\tool.exe …');
  assert.equal(programOf(['/usr/bin/node', '/opt/my app/index.js']), '/usr/bin/node /opt/my app/index.js');
  assert.equal(programOf(''), undefined);
  assert.equal(programOf('x'.repeat(400))!.length, 301);
});

test('#336: a process that has ended is told from one that runs while its number is still taken', { timeout: 20_000 }, async () => {
  // As the kernel writes it: number, name, state, parent, group, session, terminal, its group, flags.
  const stat = (state: string, flags: number) => `77 (we (ird) Z name) ${state} 1 77 77 0 -1 ${flags} 0 0 0 0 1 2 0 0 20 0 30 0 123456 0 0`;
  const RUNS = 0x400040, ENDS = RUNS | 0x4;
  assert.deepEqual([stat('S', RUNS), stat('R', RUNS), stat('Z', ENDS), stat('X', ENDS), stat('R', ENDS), stat('D', ENDS)].map(statOfEnded), [false, false, true, true, true, true]);
  const says = (code: string) => linuxPlatform(() => { throw Object.assign(new Error(code), { code }); }).hasEnded(77);
  assert.deepEqual([says('ENOENT'), says('EACCES')], [true, false]);

  if (host.id === 'linux') {
    const child = spawn('sleep', ['30']);
    await once(child, 'spawn');
    assert.equal(host.hasEnded(child.pid!), false);
    child.kill('SIGKILL');
    // Node learns of it in its next turn, so the number is still taken here.
    for (const end = Date.now() + 5000; !host.hasEnded(child.pid!) && Date.now() < end;);
    assert.equal(host.hasEnded(child.pid!), true);
    assert.doesNotThrow(() => process.kill(child.pid!, 0), 'its number alone says that it runs');
    await once(child, 'exit');
  }
});
