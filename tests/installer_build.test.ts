import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { compileSetup, known, listed, runtimePackages, textTables } from '../scripts/build_installer.mjs';
import { makeDataFolder } from '../src/app/newData.js';
import { chromiumUserAgent } from '../src/app/userAgent.js';
import { parseWaymarkLaunchFlags, startArguments, windowsAppUserModelId } from '../src/app/windowsTaskbar.js';
import { languageCodes } from '../src/i18n.js';
import { removeDir } from './fixtures/removeDir.js';

// #247. The installer itself is tested by tests/installer_e2e.ts, on Windows.

const texts = JSON.parse(readFileSync('installer/texts.json', 'utf8')) as Record<string, Record<string, string>>;

test('#247: the installer says everything in every language of the interface, and the script uses nothing else', () => {
  const names = Object.keys(texts).filter(name => !name.startsWith('$'));
  for (const name of names) assert.deepEqual(Object.keys(texts[name]).sort(), [...languageCodes].sort(), name);
  const script = readFileSync('installer/waymark.nsi', 'utf8');
  assert.deepEqual([...new Set([...script.matchAll(/\$\(T_(\w+)\)/g)].map(match => match[1]))].sort(), names.sort());
  assert.equal(textTables(texts).split('\r\n').filter(line => line.startsWith('LangString') || line.startsWith('\uFEFFLangString')).length, names.length * languageCodes.length);
  assert.throws(() => textTables({ HELLO: { en: 'Hello' } }), /HELLO lacks zh-CN/);
  assert.match(textTables({ PRICE: Object.fromEntries(languageCodes.map(code => [code, 'a "quoted" $5'])) }), /"a \$\\"quoted\$\\" \$\$5"/);
});

test('#247: it carries what the app loads and not what only development needs', () => {
  const packages = runtimePackages(JSON.parse(readFileSync('package-lock.json', 'utf8')) as Parameters<typeof runtimePackages>[0]);
  const { dependencies } = JSON.parse(readFileSync('package.json', 'utf8')) as { dependencies: Record<string, string> };
  assert.deepEqual(Object.keys(dependencies).filter(name => !packages.includes(`node_modules/${name}`)), []);
  for (const name of ['typescript', 'tsx', 'electron-builder', 'dependency-cruiser']) assert.equal(packages.includes(`node_modules/${name}`), false, name);
});

test('#454: from a checkout only files that git knows go along, and a list says what is in it', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wm-known-')), git = (...words: string[]) => assert.equal(spawnSync('git', ['-C', root, ...words]).status, 0, words.join(' '));
  t.after(() => { removeDir(root); });
  for (const folder of ['config', 'examples/a']) mkdirSync(join(root, folder), { recursive: true });
  for (const [file, text] of [['config/default.json', '{}'], ['examples/a/one.mjs', '1'], ['config/customer.json', '{"secret":1}'], ['examples/a/列表.json', '[]']]) writeFileSync(join(root, file), text);
  const names = ['config/default.json', 'config/customer.json', 'examples/a/one.mjs', 'examples/a/列表.json'], goes = async () => { const ours = await known(root, ['config', 'examples']); return names.filter(name => ours(join(root, name))); };
  assert.deepEqual(await goes(), names, 'the folder of a release is taken as it is');
  git('init', '-q');
  git('add', 'config/default.json', 'examples');
  assert.deepEqual(await goes(), ['config/default.json', 'examples/a/one.mjs', 'examples/a/列表.json']);
  removeDir(join(root, '.git'));
  assert.deepEqual((await listed(root)).trim().split('\n').map(line => line.slice(66)), [...names].sort());
  assert.match(await listed(root), /^[0-9a-f]{64} {2}config\/customer\.json$/m);
});

test('#247: a new installation gets its settings once, inside its own folder, on a port nobody uses', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wm-new-')), folder = join(root, '张三', 'Waymark'), other = createServer();
  t.after(() => { other.close(); removeDir(root); });
  await new Promise<void>(done => other.once('error', () => done()).listen(9510, '127.0.0.1', done));
  await makeDataFolder(folder);
  const config = JSON.parse(readFileSync(join(folder, 'config.json'), 'utf8')) as { uiLanguage?: string; settingsFile: string; taskDirectory: string; server: { port: number }; browser: { userDataDir: string }; audit: { directory: string } };
  assert(config.server.port > 9510);
  assert.equal(config.uiLanguage, undefined);
  for (const path of [config.settingsFile, config.taskDirectory, config.browser.userDataDir, config.audit.directory]) assert(path.startsWith(join(folder, 'data')), path);
});

test('#247: the folder of an installation names its settings, and a start again names the folder', () => {
  const data = 'C:\\Users\\张三\\AppData\\Local\\Waymark', argv = ['electron.exe', 'electron-main.js', '--waymark-inprocess', `--waymark-data=${data}`];
  const flags = parseWaymarkLaunchFlags(argv, {});
  assert.deepEqual(flags, { inProcess: true, configPath: join(data, 'config.json'), dataFolder: data });
  const appRoot = 'C:\\Programs\\Waymark\\app-1.0.0';
  assert.deepEqual(startArguments({ platform: 'win32', appRoot, ...flags }), [`${appRoot}\\dist\\app\\electron-main.js`, '--waymark-inprocess', `--waymark-data=${data}`]);
  // The id of the window belongs to the data and not to the version, or an icon would lose its window with every update.
  assert.equal(windowsAppUserModelId({ appRoot, ...flags }), windowsAppUserModelId({ appRoot: 'C:\\Programs\\Waymark\\app-2.0.0', ...flags }));
  assert.equal(parseWaymarkLaunchFlags(argv, { WAYMARK_CONFIG: 'D:\\own.json' }).dataFolder, undefined, 'a settings file that is named wins');
});

test('#247: sites do not learn the name an executable was given', () => {
  const chrome = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';
  assert.equal(chromiumUserAgent(chrome.replace('Chrome/147.0.0.0', 'Waymark/0.36.0.0 Chrome/147.0.1.2 Electron/45.3.0')), chrome);
  assert.equal(chromiumUserAgent(chrome.replace('Chrome/147.0.0.0', 'WaymarkBrowser/1.0 Two/2 Chrome/147.0.1.2')), chrome);
});

// The real script with a payload of four files: Node.js as the program, and an answer in place of the running Waymark.
const COMPILER = join(process.env.LOCALAPPDATA ?? '', 'electron-builder/Cache');
test('an update that a busy Waymark refuses leaves no copy of itself behind', { skip: (process.platform !== 'win32' || !existsSync(COMPILER)) && 'the installer was never built here' }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'wm-refused-')), payload = join(root, 'payload'), program = join(root, 'program'), work = join(root, 'work');
  t.after(() => { removeDir(root); });
  for (const folder of ['node_modules/electron/dist', 'dist/app']) mkdirSync(join(payload, folder), { recursive: true });
  mkdirSync(work);
  copyFileSync(process.execPath, join(payload, 'node_modules/electron/dist/electron.exe'));
  writeFileSync(join(payload, 'package.json'), '{}');
  writeFileSync(join(payload, 'dist/app/openFiles.js'), '');
  writeFileSync(join(payload, 'dist/app/installerRestart.js'), "process.stdout.write('2'); process.exitCode = 11;"); // src/app/installerRestart.ts: 2 things in progress
  const target = join(root, 'Waymark-Setup-9.9.9.exe');
  await compileSetup({ payload, version: '9.9.9', target, work, quick: true });
  for (let time = 0; time < 2; time++) {
    const { status } = spawnSync(target, ['/S', `/NAME=wm-refused-${process.pid}`, `/DATA=${join(root, 'data')}`, `/D=${program}`], { windowsVerbatimArguments: true, timeout: 60_000 });
    assert.deepEqual([status, readdirSync(program)], [4, ['waymark.ico']]);
  }
});

test('#491: site packs beside the program go along to the next version, unless that one brings its own', { skip: (process.platform !== 'win32' || !existsSync(COMPILER)) && 'the installer was never built here' }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'wm-packs-')), payload = join(root, 'payload'), program = join(root, 'program'), work = join(root, 'work');
  const name = `wm-packs-${process.pid}`, key = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${name}`;
  t.after(() => {
    spawnSync('reg', ['delete', key, '/f']);
    spawnSync('reg', ['delete', 'HKCU\\Software\\Waymark\\Installations', '/v', name, '/f']);
    spawnSync('powershell', ['-NoProfile', '-Command', `'Desktop','Programs' | ForEach-Object { Remove-Item -LiteralPath (Join-Path ([Environment]::GetFolderPath($_)) '${name}.lnk') -ErrorAction SilentlyContinue }`]);
    removeDir(root);
  });
  for (const folder of ['node_modules/electron/dist', 'dist/app']) mkdirSync(join(payload, folder), { recursive: true });
  mkdirSync(work);
  copyFileSync(process.execPath, join(payload, 'node_modules/electron/dist/electron.exe'));
  writeFileSync(join(payload, 'package.json'), '{}');
  for (const file of ['openFiles.js', 'installerRestart.js', 'electron-main.js']) writeFileSync(join(payload, 'dist/app', file), '');
  const install = async (version: string, pack?: string) => {
    removeDir(join(payload, 'site-packs'));
    if (pack) { mkdirSync(join(payload, 'site-packs')); writeFileSync(join(payload, 'site-packs', pack), pack); }
    const target = join(root, `Waymark-Setup-${version}.exe`);
    await compileSetup({ payload, version, target, work, quick: true });
    const { status } = spawnSync(target, ['/S', '/NORUN', `/NAME=${name}`, `/DATA=${join(root, 'data')}`, `/D=${program}`], { windowsVerbatimArguments: true, timeout: 60_000 });
    assert.equal(status, 0, version);
    const packs = join(program, `app-${version}`, 'site-packs');
    return existsSync(packs) ? readdirSync(packs) : [];
  };
  assert.deepEqual(await install('9.9.1', 'ours.json'), ['ours.json']);
  assert.deepEqual(await install('9.9.2'), ['ours.json'], 'a build without packs keeps those that were there');
  assert.deepEqual(await install('9.9.3', 'newer.json'), ['newer.json'], 'one that brings its own knows better');
});
