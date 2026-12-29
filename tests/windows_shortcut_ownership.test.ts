import assert from 'node:assert/strict';
import { win32 } from 'node:path';
import test from 'node:test';
import { belongsToInstallation, isEmptyElectronShortcut, isManagedShortcut } from '../src/app/windowsShortcutOwnership.js';
import { quoteWindowsArg, startArguments, windowsAppUserModelId } from '../src/app/windowsTaskbar.js';

const folder = 'D:\\My Programs\\Waymark', root = win32.join(folder, 'app-0.40.0');
const dataFolder = 'E:\\My Data\\Waymark';
const start = { platform: 'win32' as const, appRoot: win32.join(folder, 'app-0.41.0'), dataFolder, configPath: win32.join(dataFolder, 'config.json') };
const target = win32.join(root, 'node_modules/electron/dist/electron.exe');
const args = startArguments({ ...start, appRoot: root }).map(quoteWindowsArg).join(' ');
const appUserModelId = windowsAppUserModelId(start);
const pin = { target, args, appUserModelId };
const owns = (link: Electron.ShortcutDetails) => belongsToInstallation(link, folder, start);

test('installer and earlier pins: exact launch, with or without the initial NSIS quotes and ID', () => {
  assert(owns(pin));
  assert(owns({ target: target.toUpperCase(), args, appUserModelId: '' }));
  const path = 'C:\\Apps\\Waymark\\app-1';
  const nsis = { target: path + '\\node_modules\\electron\\dist\\electron.exe',
    args: '"' + path + '\\dist\\app\\electron-main.js" --waymark-inprocess "--waymark-data=' + dataFolder + '"' };
  assert(belongsToInstallation(nsis, win32.dirname(path), { ...start, appRoot: path }));
});

test('never resolve empty, relative, drive-relative or Shell targets against the installation', () => {
  for (const other of ['', ' ', '.', 'shell:AppsFolder', 'D:app-0.40.0\\node_modules\\electron\\dist\\electron.exe',
    target.slice(2), win32.relative(folder, target), root, root + '\\helper.exe', target + '.bak', target.replace('Waymark', 'Waymark2')]) {
    const link = { ...pin, target: other };
    assert.equal(owns(link), false, other);
    assert.equal(isManagedShortcut(link), false, other);
    assert.equal(isEmptyElectronShortcut({ ...link, args: '' }, pin), false, other);
  }
  assert(!owns({ target: '', appUserModelId: 'Microsoft.Windows.Explorer' }));
});

test('same executable does not grant ownership of another launch, another app ID or a customized shortcut', () => {
  for (const other of [{ args: '' }, { args: args.replace('electron-main', 'other') }, { args: args.replace(dataFolder, 'Z:\\Other') },
    { args: args + ' --waymark-quit' }, { appUserModelId: 'Microsoft.Windows.Explorer' }, { appUserModelId: 'Waymark.Browser.p1234' },
    { description: 'Original shell description' }]) assert(!owns({ ...pin, ...other }));
});

test('shared menu cleanup requires a Waymark identity and matching entry point, not only the filename', () => {
  const managed = { platform: 'win32' as const, appRoot: root, port: 9555, configPath: 'E:\\My Data\\config.json' };
  const menu = { target, args: startArguments(managed).map(quoteWindowsArg).join(' '), appUserModelId: windowsAppUserModelId(managed) };
  assert(isManagedShortcut(menu));
  assert(!isManagedShortcut(pin), 'installer links do not belong to the shared menu');
  assert(!isManagedShortcut({ ...menu, args: menu.args + ' --waymark-quit' }));
  assert(isEmptyElectronShortcut({ target, appUserModelId }, pin));
  for (const id of ['', 'Waymark.BrowserOther', 'Waymark.Browser.Other', 'Microsoft.Windows.Explorer']) {
    assert(!isManagedShortcut({ ...menu, appUserModelId: id }));
    assert(!isEmptyElectronShortcut({ target, appUserModelId: id }, pin));
  }
  assert(!isManagedShortcut({ ...menu, args: menu.args.replace('electron-main', 'other') }));
  assert(!isEmptyElectronShortcut(pin, pin));
});
