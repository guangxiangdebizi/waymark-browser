// Electron main script: browse once in an Electron session stored at argv's last folder (a cookie and local storage
// from a local page), as a profile that 0.16 used under the host identity would have. Used by
// scripts/test-electron-isolated.mjs before tests/persona_electron_e2e.ts starts Waymark.
const { app, session, BrowserWindow } = require('electron');
const http = require('node:http');
const path = require('node:path');

const target = process.argv[process.argv.length - 1];
app.setPath('userData', path.join(target, '..', '..', '..', 'seed-user-data'));
app.whenReady().then(async () => {
  const server = http.createServer((_req, res) => {
    res.setHeader('set-cookie', 'legacy=1; Max-Age=86400; Path=/');
    res.setHeader('content-type', 'text/html');
    res.end('<script>localStorage.setItem("legacy", "1")</script>seeded');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const store = session.fromPath(path.resolve(target));
  const win = new BrowserWindow({ show: false, webPreferences: { session: store } });
  await win.loadURL(`http://127.0.0.1:${server.address().port}/`);
  await store.cookies.flushStore();
  await new Promise(resolve => setTimeout(resolve, 500));
  win.destroy();
  server.close();
  app.exit(0);
});
