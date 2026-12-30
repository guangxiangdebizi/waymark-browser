import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import type { MenuItemConstructorOptions } from 'electron';
import { primaryModifier } from '../src/platform.js';
import { applicationMenu, historyShortcut, disabledFeatures, titleBar, titleBarOverlay } from '../src/app/macos.js';

const I = createRequire(import.meta.url)('../src/app/shell/i18n.cjs');
const OTHERS = ['win32', 'linux'] as const;
const items = (menu: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] =>
  menu.flatMap(item => [item, ...(Array.isArray(item.submenu) ? items(item.submenu) : [])]);

test('editing shortcuts use Command on macOS and Control elsewhere', () => {
  assert.equal(primaryModifier('darwin'), 'Meta');
  for (const platform of OTHERS) assert.equal(primaryModifier(platform), 'Control');
  // Clearing a field and the system paste go through primaryModifier, not a fixed Control (a no-op on macOS).
  for (const file of ['src/browser/BrowserRuntime.ts', 'src/capabilities/SystemClipboardProvider.ts']) {
    assert.equal(/press\('(Control|Meta)\+/.test(readFileSync(file, 'utf8')), false, file);
  }
});

test('Windows and Linux keep no menu bar, the drawn title bar overlay and Alt+arrows', () => {
  for (const platform of OTHERS) {
    assert.equal(applicationMenu(platform, key => key), null);
    assert.deepEqual(titleBar(platform, false), { titleBarStyle: 'hidden', titleBarOverlay: { color: '#e9ebf2', symbolColor: '#3b3d4a', height: 40 } });
    assert.deepEqual(titleBarOverlay(platform, true), { color: '#1b1c22', symbolColor: '#e6e7ee', height: 40 });
    assert.equal(disabledFeatures(platform), 'CalculateNativeWinOcclusion');
    assert.equal(historyShortcut({ key: 'ArrowLeft', alt: true, meta: false }, platform), 'back');
    assert.equal(historyShortcut({ key: 'ArrowRight', alt: true, meta: false }, platform), 'forward');
    assert.equal(historyShortcut({ key: '[', alt: false, meta: true }, platform), undefined);
  }
});

test('macOS gets an Edit and app menu, traffic lights inside the tab strip, and Cmd+[ / Cmd+]', () => {
  const menu = applicationMenu('darwin', key => key)!;
  const roles = items(menu).map(item => item.role).filter(Boolean);
  for (const role of ['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll', 'quit', 'hide', 'minimize']) assert.ok(roles.includes(role as never), role);
  // Cmd+W closes a tab (desktopMain.ts shortcut()); a Close item would close the window and quit Waymark.
  assert.equal(roles.includes('close'), false);
  assert.equal(items(menu).some(item => item.accelerator), false, 'only the roles\' standard keys');
  const german = items(applicationMenu('darwin', key => I.create('de').t(key))!).map(item => item.label);
  assert.ok(german.includes('Bearbeiten') && german.includes('Waymark beenden'), german.join(', '));

  const bar = titleBar('darwin', true);
  assert.equal('titleBarOverlay' in bar, false);
  assert.deepEqual(bar, { titleBarStyle: 'hidden', trafficLightPosition: { x: 14, y: 13 } });
  assert.equal(titleBarOverlay('darwin', true), undefined, 'BrowserWindow.setTitleBarOverlay does not exist on macOS');
  assert.match(disabledFeatures('darwin'), /(^|,)MacWebContentsOcclusion(,|$)/);
  assert.match(disabledFeatures('darwin'), /(^|,)CalculateNativeWinOcclusion(,|$)/);
  assert.match(disabledFeatures('darwin'), /(^|,)AsyncDns(,|$)/, 'or macOS asks to allow a search of the local network at the first start');

  assert.equal(historyShortcut({ key: '[', alt: false, meta: true }, 'darwin'), 'back');
  assert.equal(historyShortcut({ key: ']', alt: false, meta: true }, 'darwin'), 'forward');
  // Option+arrows move the caret by a word in text fields: they reach the page.
  assert.equal(historyShortcut({ key: 'ArrowLeft', alt: true, meta: false }, 'darwin'), undefined);
  assert.equal(historyShortcut({ key: '[', alt: false, meta: false }, 'darwin'), undefined);
});

test('shortcut hints name the keys of the platform the shell runs on', () => {
  const mac = (text: string) => I.shortcutText(text, 'darwin');
  assert.equal(mac('Ctrl+T / Ctrl+W'), '⌘T / ⌘W');
  assert.equal(mac('Ctrl+Tab'), '⌃Tab');
  assert.equal(mac('Alt+← / Alt+→'), '⌘[ / ⌘]');
  assert.equal(mac('Ctrl + / - / 0'), '⌘ + / - / 0');
  assert.equal(mac('KI-Panel (Strg+Umschalt+B)'), 'KI-Panel (⇧⌘B)');
  assert.equal(mac('F12'), 'F12');
  for (const platform of [...OTHERS, undefined]) assert.equal(I.shortcutText('Ctrl+Shift+B', platform), 'Ctrl+Shift+B');
  assert.equal(I.create('en', 'darwin').t('重新加载 (Ctrl+R)'), 'Reload (⌘R)');
  assert.equal(I.create('en', 'win32').t('重新加载 (Ctrl+R)'), 'Reload (Ctrl+R)');
  assert.equal(I.create('en').t('重新加载 (Ctrl+R)'), 'Reload (Ctrl+R)');
  // Values (page titles and other page data) are inserted as they are.
  assert.equal(I.create('zh-CN', 'darwin').t('{0}', ['Ctrl+T']), 'Ctrl+T');
});
