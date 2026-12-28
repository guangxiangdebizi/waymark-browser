import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { LOCAL_UI_ACTOR, runAs } from '../src/audit/Actor.js';
import { liveBrowsers } from '../src/browser/engine/attachedBrowser.js';
import { endedCleanly, folderFree, noteFolder, stopOwnedBrowser, type OwnedProcess } from '../src/browser/engine/ownedProcess.js';
import { setSyncGate } from '../src/core/syncPorts.js';
import { LocalFolderStorage } from '../src/sync/storage/folder.js';
import { chromeServer } from './fixtures/chromeServer.js';
import { removeDir } from './fixtures/removeDir.js';
import { cookie, FakeComputer, PASSPHRASE, vaultOf } from './fixtures/syncComputer.js';

const folder = (t: TestContext) => { const at = mkdtempSync(join(tmpdir(), 'waymark-214-')); t.after(() => removeDir(at)); return at; };
const gonePid = async () => { const child = spawn(process.execPath, ['-e', '']); await once(child, 'exit'); return child.pid!; };

test('#214 a process that is gone has not told how it ended until its exit code is there', async t => {
  const at = folder(t), pid = await gonePid();
  for (const [code, signal, clean] of [[0, null, true], [1, null, false], [null, 'SIGKILL', false]] as const) {
    // As Windows does it: the number answers no more, and the exit code comes later.
    const proc = { pid, exitCode: null, signalCode: null, kill: () => true } as { -readonly [K in keyof OwnedProcess]: OwnedProcess[K] };
    const report = setTimeout(() => { proc.exitCode = code; proc.signalCode = signal; }, 400);
    await stopOwnedBrowser(proc, true);
    clearTimeout(report);
    assert.equal(endedCleanly(proc, at, 0), clean, `${code} ${signal}`);
  }
});

test('#214 a browser starts in a folder only when the one before has let go of it', async t => {
  const at = folder(t), pid = await gonePid();
  const started = Date.now();
  await folderFree(at);
  let exitCode: number | null = null, held = true;
  noteFolder(at, { pid, get exitCode() { return exitCode; }, signalCode: null, kill: () => true });
  setTimeout(() => { exitCode = 1; }, 300);
  await folderFree(at);
  assert.ok(Date.now() - started >= 290, 'Windows still ends it');
  noteFolder(at, { pid, exitCode: null, signalCode: null, kill: () => true, runs: () => false, holds: () => held });
  setTimeout(() => { held = false; }, 300);
  await folderFree(at);
  assert.equal(held, false, 'one that was taken over tells by its lock');
});

test('#214 a browser that is not our child: its own record says how it ended, and only a new one counts', t => {
  const at = folder(t), file = join(at, 'Default', 'Preferences'), since = Date.now() - 1000;
  const proc: OwnedProcess = { pid: 1, exitCode: null, signalCode: null, kill: () => true, runs: () => false };
  assert.equal(endedCleanly(proc, at, since), false, 'no record');
  mkdirSync(join(at, 'Default'));
  const write = (type: string) => writeFileSync(file, JSON.stringify({ profile: { exit_type: type } }));
  write('Crashed'); assert.equal(endedCleanly(proc, at, since), false);
  write('Normal'); assert.equal(endedCleanly(proc, at, since), true);
  utimesSync(file, new Date(since - 60_000), new Date(since - 60_000));
  assert.equal(endedCleanly(proc, at, since), false, 'the end of the time before');
  writeFileSync(file, '{"profile'); assert.equal(endedCleanly(proc, at, since), false, 'half a file');
});

test('#214 closed the ordinary way while no Waymark watched: it is sent, not asked about', async t => {
  const at = folder(t), cloud = join(at, 'cloud');
  mkdirSync(cloud);
  const storage = new LocalFolderStorage(cloud);
  await vaultOf(storage, PASSPHRASE).setUp('claims');
  for (const [name, next] of [['ONE', (pc: FakeComputer) => pc.profile.resume(false)], ['TWO', (pc: FakeComputer) => pc.open()]] as const) {
    const root = join(at, name), id = 'a'.repeat(12), first = new FakeComputer('DESK', root, storage, { id });
    await first.open(); first.write('Local Storage/leveldb/000003.log', 'x');
    const again = new FakeComputer('DESK', root, storage, { id });
    again.jar = [cookie('sid', 'new')];
    again.recorded = true;
    await next(again);
    assert.equal(again.profile.now.review, undefined, name);
    if (again.running) await again.close(); else await again.profile.catchUp();
    assert.equal(again.profile.now.changed, undefined, 'sent');
    assert.deepEqual(again.jar.map(({ value }) => value), ['new'], 'with the cookies its files hold');
  }
});

/** What the browser tells sync at its end, in a real one. */
test('#214 real browsers: every normal close is one, and a crash is one, also in a browser that was asked to close', { timeout: 180_000 }, async t => {
  const side = await chromeServer({ '/': '<title>x</title>hello' });
  t.after(() => side.close());
  const live = () => liveBrowsers().find(item => item.config === side.config)!;
  const end = async (how: 'person' | 'waymark' | 'kill' | 'kill while it closes') => {
    let told: (clean: boolean) => void = () => undefined, dir = '', pid = 0;
    const closed = new Promise<boolean>(done => { told = done; }), since = Date.now();
    setSyncGate(side.config, {
      before: async () => undefined, lastTab: async () => undefined,
      watch: (_profile, userDir) => { dir = userDir; return { opened: async () => undefined, closing: async () => { if (how === 'kill while it closes') process.kill(pid, 'SIGKILL'); }, closed: async clean => told(clean) }; }
    });
    await runAs(LOCAL_UI_ACTOR, () => side.runtime.tabs('new', undefined, side.site + '/', {}));
    const browser = live();
    pid = browser.proc.pid!;
    if (how === 'kill') process.kill(pid, 'SIGKILL');
    else if (how === 'person') await browser.browser.newBrowserCDPSession().then(session => session.send('Browser.close')).catch(() => undefined);
    else await browser.context.close();
    const clean = await closed;
    return [clean, endedCleanly(undefined, dir, since)];
  };
  for (let n = 0; n < 12; n++) assert.deepEqual(await end('person'), [true, true], `close ${n}`);
  assert.deepEqual(await end('waymark'), [true, true]);
  assert.deepEqual(await end('kill'), [false, false]);
  assert.deepEqual(await end('kill while it closes'), [false, false]);
});
