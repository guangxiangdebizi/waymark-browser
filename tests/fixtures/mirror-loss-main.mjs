import { app, webContents } from 'electron';
import { mkdirSync, readFileSync, renameSync, unwatchFile, watchFile, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Keep shortcuts as well as browser data in the disposable test directory.
const root = process.env.WAYMARK_HOME;
mkdirSync(join(root, 'Microsoft/Windows/Start Menu/Programs'), { recursive: true });
app.setPath('appData', root);
app.setPath('userData', root);

const request = join(root, 'crash-mirror');
watchFile(request, { interval: 100, persistent: false }, stat => {
  if (!stat.size) return;
  unwatchFile(request);
  const url = readFileSync(request, 'utf8');
  const views = webContents.getAllWebContents();
  const view = views.find(w => w.getURL() === url);
  const pid = view?.getOSProcessId();
  const report = result => {
    const temp = join(root, 'result.tmp');
    writeFileSync(temp, JSON.stringify(result));
    renameSync(temp, join(root, 'result.json'));
  };
  // forcefullyCrashRenderer affects every view in the process. Never target a shared renderer.
  if (!/^http:\/\/127\.0\.0\.1:\d+\/copilot\/\d+\?waymark-mirror=1$/.test(url) || !pid || views.some(w => w !== view && w.getOSProcessId() === pid)) {
    return report({ error: 'No isolated mirror renderer' });
  }
  view.once('render-process-gone', (_, details) => report({ id: view.id, ...details }));
  view.forcefullyCrashRenderer();
});
await import('../../dist/app/electron-main.js');
