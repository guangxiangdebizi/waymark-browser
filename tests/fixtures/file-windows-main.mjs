import { app, BrowserWindow, dialog, shell } from 'electron';
import { appendFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

// The app as it is, but nobody's screen gets a folder window or a "Save as" box: both are written down in log.jsonl, and
// the box is answered with a place in the test's own folder, or as cancelled while there is a file `cancel`. While there
// is a file `where`, where.json says what lies over what in the window, the topmost last; DevTools does not know.
const folder = process.env.WAYMARK_TEST_FILES, at = name => join(folder, name);
const log = entry => appendFileSync(at('log.jsonl'), JSON.stringify(entry) + '\n');
shell.showItemInFolder = path => { log({ folder: path }); };
shell.openPath = async path => { log({ opened: path }); return ''; };
dialog.showSaveDialog = async (_window, options) => {
  log({ box: options.defaultPath });
  return existsSync(at('cancel')) ? { canceled: true, filePath: '' } : { canceled: false, filePath: at(`copy of ${basename(options.defaultPath)}`) };
};
void app.whenReady().then(() => setInterval(() => {
  if (!existsSync(at('where'))) return;
  const window = BrowserWindow.getAllWindows().find(item => item.webContents.getURL().includes('agent-shell=1'));
  writeFileSync(at('where.json'), JSON.stringify({
    handle: window.getNativeWindowHandle().readUInt32LE(0), size: window.getContentSize(),
    views: window.contentView.children.map(view => ({ url: view.webContents?.getURL(), visible: view.getVisible(), ...view.getBounds() })).filter(({ visible }) => visible)
  }));
  rmSync(at('where'));
}, 100));
await import('../../dist/app/electron-main.js');
