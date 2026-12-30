import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { sleep, until } from './fixtures/electronApp.js';

// #247: the Windows installer as people use it, under a name of its own beside any real installation. Build one first:
//   npm run build && npm run installer -- --quick
//   WAYMARK_INSTALLER=dist-installer/Waymark-Setup-<version>.exe npm run test:installer
// WAYMARK_INSTALLER_NEXT names one of a later version; without it the same version is installed over itself.
const SETUP = resolve(process.env.WAYMARK_INSTALLER ?? ''), NEXT = resolve(process.env.WAYMARK_INSTALLER_NEXT ?? SETUP);
const NAME = `wm-test-${process.pid}`, LOCAL = process.env.LOCALAPPDATA!, PROGRAM = join(LOCAL, 'Programs', NAME), DATA = join(LOCAL, NAME);
const KEY = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${NAME}`;
const powershell = (script: string) => execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' }).trim();
const ICON = join(powershell('[Environment]::GetFolderPath("Desktop")'), `${NAME}.lnk`), MENU = join(process.env.APPDATA!, 'Microsoft/Windows/Start Menu/Programs', `${NAME}.lnk`);
const versions = () => existsSync(PROGRAM) ? readdirSync(PROGRAM).filter(name => name.startsWith('app-')) : [];
const versionOf = (setup: string) => /(\d+\.\d+\.\d+)\.exe$/.exec(setup)![1];

const registry = (value: string) => { const found = spawnSync('reg', ['query', KEY, '/v', value], { encoding: 'utf8' }); return /REG_\w+\s+(.*)/.exec(found.stdout ?? '')?.[1].trim(); };
const config = () => JSON.parse(readFileSync(join(DATA, 'config.json'), 'utf8')) as { uiLanguage?: string; server: { port: number } };
const health = async (port: number) => await fetch(`http://127.0.0.1:${port}/health`).then(async r => await r.json() as { version: string; pid: number; appDir: string }, () => undefined);
const running = async (what: string, wanted: (info: { version: string; pid: number; appDir: string }) => boolean = () => true) => await until(what, async () => {
  if (!existsSync(join(DATA, 'config.json'))) return false;
  const info = await health(config().server.port);
  return info?.version && wanted(info) && info;
}, 180_000);
/** Main processes of the installed program, without those that look after its browsers. */
const mains = () => powershell(`Get-CimInstance Win32_Process -Filter "Name='electron.exe'" | Where-Object { $_.ExecutablePath -like '${PROGRAM}\\*' -and $_.CommandLine -like '*electron-main.js*' -and $_.CommandLine -notlike '*--type=*' } | ForEach-Object { $_.ProcessId }`).split(/\s+/).filter(Boolean).map(Number);
/** What an icon starts. */
const starts = (shortcut: string) => powershell(`$s = (New-Object -ComObject WScript.Shell).CreateShortcut('${shortcut}'); $s.TargetPath; $s.Arguments`).split(/\r?\n/);
const open = (shortcut: string) => powershell(`Invoke-Item -LiteralPath '${shortcut}'`);

const mcp = async (name: string, args: unknown) => await (await fetch(`http://127.0.0.1:${config().server.port}/mcp?profile=extended`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-waymark-client': 'cli/installer-test', 'x-waymark-session': 'installer' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })).text();
const setEngine = async (engine: string) => await fetch(`http://127.0.0.1:${config().server.port}/api/settings`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ browser: { engine } }) });

function install(setup: string, ...options: string[]) {
  const began = Date.now(), child = spawn(setup, ['/S', `/NAME=${NAME}`, ...options], { stdio: 'ignore' });
  return { child, done: new Promise<{ code: number | null; seconds: number }>(done => child.once('exit', code => done({ code, seconds: Math.round((Date.now() - began) / 100) / 10 }))) };
}
/** _? keeps the uninstaller in its place, so its exit code is the one of the work. */
const uninstall = (...options: string[]) => spawnSync(join(PROGRAM, 'uninstall.exe'), ['/S', ...options, `_?=${PROGRAM}`], { timeout: 120_000 }).status;

assert.equal(process.platform, 'win32', 'this test installs a Windows program');
assert(existsSync(SETUP), 'WAYMARK_INSTALLER names the installer to test');
assert(![PROGRAM, DATA, ICON, MENU].some(existsSync));
after(async () => {
  if (existsSync(join(PROGRAM, 'uninstall.exe'))) uninstall('/DELETEDATA');
  for (const pid of mains()) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F']);
  await sleep(1500);
  for (const path of [ICON, MENU, PROGRAM, DATA]) rmSync(path, { recursive: true, force: true, maxRetries: 16, retryDelay: 200 });
  spawnSync('reg', ['delete', KEY, '/f']);
});

test('from nothing: no question, the icon appears when every file is in place, and it opens by itself', async t => {
  const other = createServer(() => undefined);
  const blocked = await new Promise<boolean>(done => other.once('error', () => done(false)).listen(9510, '127.0.0.1', () => done(true)));
  const setup = install(SETUP);
  let whole: boolean | undefined;
  while (setup.child.exitCode === null) { if (whole === undefined && existsSync(ICON)) whole = versions().length === 1 && !existsSync(join(PROGRAM, 'new')); await sleep(30); }
  const { code, seconds } = await setup.done;
  assert.equal(code, 0);
  assert.equal(whole, true, 'the icon came last');
  const info = await running('the installed Waymark');
  if (blocked) other.close();
  t.diagnostic(`installed in ${seconds} s, port ${config().server.port}`);
  assert.equal(info.version, versionOf(SETUP));
  assert.notEqual(config().server.port, 9510, 'the usual port belongs to another program, so the next one is taken');
  assert.equal(config().uiLanguage, undefined, 'the language stays the one of the system');
  assert(existsSync(MENU));
  assert.equal(registry('DisplayVersion'), versionOf(SETUP));
  const exe = join(info.appDir, 'node_modules/electron/dist/electron.exe');
  assert.deepEqual(powershell(`$v = (Get-Item -LiteralPath '${exe}').VersionInfo; $v.FileDescription; $v.ProductName`).split(/\r?\n/), ['Waymark', 'Waymark']);
});

test('its icon again: the same process', async () => {
  const before = mains();
  assert.equal(before.length, 1);
  open(ICON);
  await sleep(4000);
  assert.deepEqual(mains(), before);
  // Every icon carries the id of the window, so that both are one button on the taskbar.
  const id = powershell(`$f = (New-Object -ComObject Shell.Application).Namespace((Split-Path '${ICON}')); $f.ParseName((Split-Path -Leaf '${ICON}')).ExtendedProperty('System.AppUserModel.ID')`);
  assert.match(id, /^Waymark\.Browser\.[0-9a-f]{8}$/);
});

test('sites are not told the name of the program', async () => {
  const seen: Record<string, string>[] = [], site = createServer((request, response) => { seen.push(request.headers as Record<string, string>); response.setHeader('content-type', 'text/html'); response.end('<title>x</title>'); });
  await new Promise<void>(done => site.listen(0, '127.0.0.1', done));
  const address = `http://127.0.0.1:${(site.address() as { port: number }).port}/`;
  const settings = join(DATA, 'data', 'settings.json');
  assert.equal(existsSync(settings) && /"engine"/.test(readFileSync(settings, 'utf8')), false);
  await setEngine('electron');
  const answer = await mcp('tabs', { action: 'new', url: address, profile: 'default' });
  await until('the page to be asked for', () => seen.length > 0, 30_000).catch(() => { throw new Error(answer.slice(0, 600)); });
  site.close();
  assert.doesNotMatch(JSON.stringify(seen[0]), /Waymark|Electron/i);
});

test('over the running version: settings byte for byte the same, the data and the port stay', async t => {
  const { port } = config().server, before = readFileSync(join(DATA, 'config.json')), [pid] = mains();
  await fetch(`http://127.0.0.1:${port}/api/schedules`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'kept', enabled: false, time: '03:00', timezone: 'UTC', days: [1], url: 'http://127.0.0.1:9/' }) });
  writeFileSync(join(DATA, 'data', 'kept.txt'), 'kept');
  const schedules = await (await fetch(`http://127.0.0.1:${port}/api/schedules`)).text();
  // #496: a browser of its own goes on, and with it what somebody has begun to write there.
  const site = createServer((_request, response) => { response.setHeader('content-type', 'text/html'); response.end('<title>Letter</title><input id="letter">'); });
  await new Promise<void>(done => site.listen(0, '127.0.0.1', done));
  t.after(() => { site.closeAllConnections(); site.close(); });
  const letter = async (expression: string) => await mcp('evaluate', { page, expression });
  let page = 0;
  // A version before 0.44 closes its browsers for an update, and waits as long as something is typed there.
  const [major, minor] = versionOf(SETUP).split('.').map(Number);
  if ((major || minor >= 44) && findEngineExecutable('chrome')) {
    await setEngine('chrome');
    page = Number(/\\?"id\\?":\s*(\d+)/.exec(await mcp('tabs', { action: 'new', url: `http://127.0.0.1:${(site.address() as { port: number }).port}/` }))![1]);
    assert.match(await letter('document.querySelector("#letter").value = "half a letter"; performance.timeOrigin'), /result/);
  }
  const opened = page && /result\W+([\d.]+)/.exec(await letter('performance.timeOrigin'))![1];
  const { code, seconds } = await install(NEXT).done;
  t.diagnostic(`installed over it in ${seconds} s`);
  assert.equal(code, 0);
  const info = await running('the new version', found => found.pid !== pid);
  assert.equal(info.version, versionOf(NEXT));
  assert.deepEqual(readFileSync(join(DATA, 'config.json')), before);
  assert.equal(readFileSync(join(DATA, 'data', 'kept.txt'), 'utf8'), 'kept');
  if (page) assert.match(await letter('document.querySelector("#letter").value + " since " + performance.timeOrigin'), new RegExp(`half a letter since ${opened}`));
  const names = (text: string) => (JSON.parse(text) as { items: Array<{ id: string }> }).items.map(item => item.id).sort();
  assert.deepEqual(names(await (await fetch(`http://127.0.0.1:${port}/api/schedules`)).text()), names(schedules));
  assert.equal(names(schedules).length, 1);
  // Windows keeps the files of a process that hangs in its end; the version before then goes a minute after a start.
  await until('the earlier version to be removed', () => versions().length === 1 || mains().includes(pid), 120_000);
  assert(mains().filter(item => item !== pid).length === 1 && versions().includes(info.appDir.split(/[\\/]/).at(-1)!));
});

test('an installer that is ended while it copies leaves the installed version as it was', async () => {
  const [pid] = mains(), before = versions(), setup = install(NEXT);
  await until('files to arrive', () => existsSync(join(PROGRAM, 'new', 'node_modules')), 180_000);
  spawnSync('taskkill', ['/PID', String(setup.child.pid), '/T', '/F']);
  await setup.done;
  assert.deepEqual(versions(), before);
  assert.deepEqual(mains(), [pid], 'it was not even closed');
  spawnSync('taskkill', ['/PID', String(pid), '/T', '/F']);
  await sleep(1000);
  open(MENU);
  assert.equal((await running('the installed version from its icon', found => found.pid !== pid)).version, versionOf(NEXT));
  // This start tells about the unexpected end in a notification. For one, Electron looks after the icon in the start menu and
  // replaces what it does not like by one without arguments, which opens an empty window.
  await sleep(6000);
  const [target, args] = starts(MENU);
  assert.match(target, /node_modules\\electron\\dist\\electron\.exe$/);
  assert.match(args, /electron-main\.js"? --waymark-inprocess "?--waymark-data=/);
});

test('an older version does not replace a newer one', { skip: NEXT === SETUP && 'WAYMARK_INSTALLER_NEXT is not given' }, async () => {
  const before = versions(), pids = mains();
  assert.equal((await install(SETUP).done).code, 5);
  assert.deepEqual([versions(), mains()], [before, pids]);
});

test('a file that a program holds stops the removal before anything is removed', async () => {
  // The program folder is held by something that is not Waymark's data holder.
  const [folder] = versions(), copy = spawn(join(PROGRAM, folder, 'node_modules/electron/dist/electron.exe'), ['-e', 'setInterval(() => {}, 1000)'], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'ignore' });
  await sleep(1000);
  assert.equal(uninstall(), 4);
  assert.deepEqual(versions(), [folder]);
  assert(existsSync(ICON) && existsSync(join(PROGRAM, folder, 'node_modules/zod/package.json')));
  copy.kill();
  await sleep(1000);
});

test('removed: program, icons and entry are gone; sign-ins and settings stay until they are asked for', async () => {
  assert.equal(uninstall(), 0);
  assert.deepEqual([versions(), existsSync(ICON), existsSync(MENU), registry('DisplayName')], [[], false, false, undefined]);
  assert.deepEqual(mains(), []);
  assert.equal(readFileSync(join(DATA, 'data', 'kept.txt'), 'utf8'), 'kept');
  const { port } = config().server;
  assert.equal((await install(NEXT, '/NORUN').done).code, 0);
  assert.equal(config().server.port, port);
  assert.equal(uninstall('/DELETEDATA'), 0);
  assert.equal(existsSync(DATA), false);
});
