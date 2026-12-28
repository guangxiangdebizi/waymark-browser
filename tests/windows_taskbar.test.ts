import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyWaymarkLaunchFlags,
  applyWindowsTaskbarDetails,
  INPROCESS_FLAG,
  parseWaymarkLaunchFlags,
  quoteWindowsArg,
  settingsOfIcon,
  startArguments,
  WINDOWS_APP_ID,
  windowsAppUserModelId,
  windowsTaskbarDetails,
} from '../src/app/windowsTaskbar.js';

test('parseWaymarkLaunchFlags accepts CLI flags when env vars are absent (taskbar relaunch)', () => {
  const flags = parseWaymarkLaunchFlags(
    ['C:\\waymark\\electron.exe', 'C:\\waymark\\dist\\app\\electron-main.js', INPROCESS_FLAG, '--waymark-port=9610', '--waymark-config=C:\\waymark\\custom.json'],
    {}
  );
  assert.deepEqual(flags, {
    inProcess: true,
    port: 9610,
    configPath: 'C:\\waymark\\custom.json',
  });
});

test('parseWaymarkLaunchFlags also accepts space-separated flags and ignores invalid ports', () => {
  const flags = parseWaymarkLaunchFlags(
    ['electron.exe', 'electron-main.js', '--waymark-inprocess', '--waymark-port', 'not-a-port', '--waymark-config', 'D:\\My Waymark\\cfg.json'],
    {}
  );
  assert.deepEqual(flags, {
    inProcess: true,
    configPath: 'D:\\My Waymark\\cfg.json',
  });
});

test('applyWaymarkLaunchFlags populates missing env vars without overwriting explicit env', () => {
  const env: Record<string, string | undefined> = { WAYMARK_PORT: '9520' };
  const flags = applyWaymarkLaunchFlags(
    ['electron.exe', 'electron-main.js', '--waymark-inprocess', '--waymark-port=9610', '--waymark-config=./config/custom.json'],
    env
  );
  assert.equal(flags.inProcess, true);
  assert.equal(flags.port, 9520);
  assert.equal(flags.configPath, './config/custom.json');
  assert.equal(env.WAYMARK_INPROCESS, '1');
  assert.equal(env.WAYMARK_PORT, '9520');
  assert.equal(env.WAYMARK_CONFIG, './config/custom.json');
});

test('quoteWindowsArg quotes spaces and escapes quotes and trailing backslashes', () => {
  assert.equal(quoteWindowsArg('--waymark-inprocess'), '--waymark-inprocess');
  assert.equal(quoteWindowsArg('C:\\Users\\John Doe\\.waymark\\app\\electron.exe'), '"C:\\Users\\John Doe\\.waymark\\app\\electron.exe"');
  assert.equal(quoteWindowsArg('C:\\Path With Space\\'), '"C:\\Path With Space\\\\"');
  assert.equal(quoteWindowsArg('say "hi"'), '"say \\"hi\\""');
});

test('windowsAppUserModelId uses stable Waymark.Browser for default install and isolates custom instances', () => {
  const root = 'C:\\Users\\sample\\.waymark\\app';
  assert.equal(windowsAppUserModelId({ appRoot: root, platform: 'win32' }), WINDOWS_APP_ID);
  assert.equal(windowsAppUserModelId({ appRoot: root, configPath: './config/electron.json', platform: 'win32' }), WINDOWS_APP_ID);
  assert.equal(windowsAppUserModelId({ appRoot: root, configPath: 'C:\\Users\\sample\\.waymark\\app\\config\\electron.json', platform: 'win32' }), WINDOWS_APP_ID);

  const customPort = windowsAppUserModelId({ appRoot: root, port: 9600, platform: 'win32' });
  assert.equal(customPort, 'Waymark.Browser.p9600');

  const customConfig = windowsAppUserModelId({ appRoot: root, port: 9600, configPath: 'C:\\Temp\\isolated\\config.json', platform: 'win32' });
  assert.match(customConfig, /^Waymark\.Browser\.p9600\.[0-9a-f]{8}$/);
  assert.ok(!customConfig.includes(' ') && customConfig.length <= 128);
});

test('windowsTaskbarDetails returns relaunch metadata only for Windows in-process sessions', () => {
  const root = 'C:\\Users\\John Doe\\.waymark\\app';
  const execPath = 'C:\\Users\\John Doe\\.waymark\\app\\node_modules\\electron\\dist\\electron.exe';

  assert.equal(windowsTaskbarDetails({ platform: 'linux', inProcess: true, execPath, appRoot: root }), undefined);
  assert.equal(windowsTaskbarDetails({ platform: 'darwin', inProcess: true, execPath, appRoot: root }), undefined);
  assert.equal(windowsTaskbarDetails({ platform: 'win32', inProcess: false, execPath, appRoot: root }), undefined);

  const details = windowsTaskbarDetails({
    platform: 'win32',
    inProcess: true,
    execPath,
    appRoot: root,
    configPath: './config/electron.json',
  });
  assert.ok(details);
  assert.equal(details.appId, WINDOWS_APP_ID);
  assert.equal(details.relaunchDisplayName, 'Waymark');
  assert.equal(details.appIconPath, execPath);
  assert.equal(details.appIconIndex, 0);
  assert.equal(
    details.relaunchCommand,
    `"${execPath}" "C:\\Users\\John Doe\\.waymark\\app\\dist\\app\\electron-main.js" --waymark-inprocess`
  );
});

test('windowsTaskbarDetails preserves custom port and non-default config path in relaunchCommand', () => {
  const root = 'C:\\waymark\\app';
  const execPath = 'C:\\waymark\\app\\node_modules\\electron\\dist\\electron.exe';
  const details = windowsTaskbarDetails({
    platform: 'win32',
    inProcess: true,
    execPath,
    appRoot: root,
    port: 9612,
    configPath: 'C:\\Users\\John Doe\\waymark-custom.json',
  });
  assert.ok(details);
  assert.match(details.appId!, /^Waymark\.Browser\.p9612\.[0-9a-f]{8}$/);
  assert.equal(
    details.relaunchCommand,
    `${execPath} C:\\waymark\\app\\dist\\app\\electron-main.js --waymark-inprocess --waymark-port=9612 "--waymark-config=C:\\Users\\John Doe\\waymark-custom.json"`
  );
});

test('applyWindowsTaskbarDetails forwards computed options to BrowserWindow.setAppDetails', () => {
  const calls: unknown[] = [];
  const applied = applyWindowsTaskbarDetails(
    { setAppDetails: options => { calls.push(options); } },
    {
      platform: 'win32',
      inProcess: true,
      execPath: 'C:\\waymark\\electron.exe',
      appRoot: 'C:\\waymark',
    }
  );
  assert.equal(applied, true);
  assert.equal(calls.length, 1);
});

test('#338 an instance in its own folder is started by its port, so that a taskbar icon keeps its command', { skip: process.platform !== 'win32' && 'the taskbar of Windows' }, () => {
  const home = 'C:\\Users\\demo', release = `${home}\\.waymark\\releases\\0.38.0-4a75503018fc`, configPath = `${home}\\.waymark\\instances\\9567\\config.json`;
  const options = { platform: 'win32' as const, appRoot: release, port: 9567, configPath }, script = `${release}\\dist\\app\\electron-main.js`;
  const args = startArguments(options, home);
  assert.deepEqual(args, [script, '--waymark-instance=9567']);
  const command = [`${release}\\node_modules\\electron\\dist\\electron.exe`, ...args].map(quoteWindowsArg).join(' ');
  assert.ok(command.length <= 255, `${command.length} characters: Windows drops more than 255 without a word`);

  // It starts the very same Waymark: its port, its settings and its identity.
  const flags = parseWaymarkLaunchFlags(['electron.exe', ...args], {}, home);
  assert.deepEqual(flags, { inProcess: true, port: 9567, configPath });
  assert.equal(windowsAppUserModelId({ ...options, ...flags }), windowsAppUserModelId(options));
  assert.deepEqual(parseWaymarkLaunchFlags(['electron.exe', ...args], { WAYMARK_CONFIG: 'D:\\other.json', WAYMARK_PORT: '1' }, home), { inProcess: true, port: 1, configPath: 'D:\\other.json' }, 'the environment of a start still wins');

  for (const other of [{ ...options, port: 9568 }, { ...options, configPath: `${home}\\elsewhere\\config.json` }, { ...options, port: undefined }]) {
    assert.equal(startArguments(other, home).some(arg => arg.startsWith('--waymark-instance')), false, 'any other place is named in full');
  }
});

test('#338 the settings an icon starts Waymark with are read from it, so that one that leads nowhere is known', { skip: process.platform !== 'win32' && 'the start menu of Windows' }, () => {
  const icon = (configPath: string | undefined, port?: number, dataFolder?: string) => settingsOfIcon(startArguments({ platform: 'win32', appRoot: 'C:\\apps\\way mark', port, configPath, dataFolder }, 'C:\\Users\\J D').map(quoteWindowsArg).join(' '), 'C:\\Users\\J D');
  const own = 'C:\\Users\\J D\\.waymark\\instances\\9541\\config.json';
  assert.deepEqual([icon('C:\\Temp\\a\\config.json', 50041), icon('D:\\My Data\\config.json', 9535), icon(own, 9541), icon(undefined, undefined, 'C:\\Data\\Way mark'), icon(undefined)],
    ['C:\\Temp\\a\\config.json', 'D:\\My Data\\config.json', own, 'C:\\Data\\Way mark\\config.json', undefined]);
});
