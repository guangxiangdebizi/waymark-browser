import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runtimePackages, textTables } from '../scripts/build_installer.mjs';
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
  const chrome = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.1.2 Safari/537.36';
  assert.equal(chromiumUserAgent(chrome.replace('Chrome/147.0.1.2', 'Waymark/0.36.0.0 Chrome/147.0.1.2 Electron/45.3.0')), chrome);
  assert.equal(chromiumUserAgent(chrome.replace('Chrome/147.0.1.2', 'WaymarkBrowser/1.0 Two/2 Chrome/147.0.1.2'), '147.0.3.4'), chrome.replace('147.0.1.2', '147.0.3.4'));
});
