// Loaded into the desktop before anything of Waymark (electron -r): what a person would see is written to a file.
const { app, dialog, Notification, shell } = require('electron');
const { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
// The tests may themselves run without a screen; what a start is told about its session comes from the test.
const child = require('node:child_process'), { execFileSync, execFile } = child, session = `"electron.exe","${process.pid}","Console","${process.env.TEST_SESSION ?? 1}","9 K"\r\n`;
child.execFileSync = (file, ...rest) => file === 'tasklist' ? session : execFileSync(file, ...rest);
child.execFile = (file, ...rest) => file === 'tasklist' ? rest.at(-1)(null, session, '') : execFile(file, ...rest);
require('node:module').syncBuiltinESMExports();
const note = entry => appendFileSync(process.env.TEST_SEEN, JSON.stringify(entry) + '\n');
dialog.showErrorBox = (title, text) => note({ box: title, text });
Notification.prototype.show = function show() { note({ notice: this.title, text: this.body }); };
// The start menu of whoever runs the tests is left alone: the icons are in a folder of the test, as text.
const folder = process.env.TEST_ICONS ?? process.env.TEST_SEEN + '.icons', getPath = app.getPath.bind(app);
mkdirSync(join(folder, 'Microsoft/Windows/Start Menu/Programs'), { recursive: true });
app.getPath = name => name === 'appData' ? folder : getPath(name);
shell.readShortcutLink = file => JSON.parse(readFileSync(file, 'utf8'));
shell.writeShortcutLink = (file, _operation, icon) => { writeFileSync(file, JSON.stringify(icon)); return true; };
app.on('browser-window-created', (_event, window) => {
  // The window with the tabs. A question or a guide is a window of its own over it; cards come and go by themselves.
  let own = false, over = false, there = false;
  setImmediate(() => {
    if (window.isDestroyed()) return;
    own = window.getMinimumSize()[0] >= 900;
    over = !own && Boolean(window.getParentWindow());
    if (own && process.platform === 'win32' && process.argv.includes('--test-minimised-owner')) note({ handle: window.getNativeWindowHandle().readUInt32LE() });
  });
  // Whether a person sees it: a window that is put away is there for Chromium, and one with no opacity for nobody.
  let seen = false;
  const look = () => { const now = !window.isDestroyed() && window.isVisible() && window.getOpacity() > 0; if (own && now !== seen) note({ window: (seen = now) ? 'seen' : 'gone', bounds: window.isDestroyed() ? undefined : window.getBounds(), taskbar: now && !window.getParentWindow() }); };
  for (const name of ['show', 'hide', 'minimize', 'restore', 'focus', 'closed']) window.on(name, () => { look(); if (own) note({ window: name, minimized: name !== 'closed' && window.isMinimized() }); });
  // What a person does to the window: the test asks for it with a file.
  const timer = setInterval(() => {
    look();
    const stands = over && !window.isDestroyed() && window.isVisible();
    if (stands !== there) note({ over: (there = stands) ? 'seen' : 'gone' });
    if (window.isDestroyed()) { clearInterval(timer); return; }
    if (!own) return;
    for (const act of ['minimize', 'maximize', 'close']) {
      const wish = `${process.env.TEST_SEEN}.${act}`;
      if (existsSync(wish)) { rmSync(wish); window[act](); }
    }
    const move = `${process.env.TEST_SEEN}.move`;
    if (existsSync(move)) { const to = JSON.parse(readFileSync(move, 'utf8')); rmSync(move); window.setBounds(to); }
  }, 20);
});
