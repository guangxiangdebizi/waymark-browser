import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { endAll, gone, PRELOAD, root, start, watch } from './fixtures/desktopStart.js';
import { servePages, sleep, startElectronApp, until } from './fixtures/electronApp.js';
import { paintAtRest, FINE } from './fixtures/windowPaint.js';

// MinimizeAll affects every app. Run only on a dedicated unlocked Windows test desktop.
async function native(action: string, hwnd = 0) {
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
    resolve('tests/fixtures/minimisedWindow.ps1'), action, String(hwnd)], { windowsHide: true });
  return stdout.trim() ? JSON.parse(stdout) : undefined;
}

async function gate() {
  if (process.platform !== 'win32' || !(await native('check')).ready) return console.log('SKIP #347: no unlocked Windows desktop');
  if (process.env.TEST_EXCLUSIVE_DESKTOP !== '1') return console.log('SKIP #347: MinimizeAll requires TEST_EXCLUSIVE_DESKTOP=1');
  const seen = join(root, 'window.jsonl');
  process.env.WAYMARK_ELECTRON_ARGS = (process.env.WAYMARK_ELECTRON_ARGS ?? '') + ' -r ' + PRELOAD + ' --test-minimised-owner';
  const site = await servePages({ '/next': '<title>Paint 347</title><p>Here</p>' });
  const env = { WAYMARK_HOME: root, WAYMARK_START_WINDOW: 'front', TEST_SEEN: seen };
  try {
    const app = await startElectronApp({ env });
    try {
      const hwnd = await until('main HWND', () => watch(seen).entries().find(row => row.handle)?.handle);
      const check = async () => {
        await sleep(500);
        const view = await native('inspect', hwnd);
        console.log(JSON.stringify(view));
        assert.ok(view.owner && view.iconic && !view.mainIconic && view.sameTitle && view.taskbar);
        assert.ok(view.appWindow || !view.toolWindow, 'taskbar-eligible owner');
        assert.deepEqual(await paintAtRest(app, site), FINE);
      };
      const restored = async () => {
        await sleep(500);
        const view = await native('inspect', hwnd);
        assert.ok(!view.owner && !view.mainIconic && view.visible, JSON.stringify(view));
      };
      await native('minimize', hwnd);
      await check();
      await native('restore', hwnd);
      await restored();
      await native('all', hwnd);
      try { await check(); } finally { await native('undo', hwnd); }
      await restored();
      await native('minimize', hwnd);
      await check();
      const second = start({ directory: app.directory, config: join(app.directory, 'config.json'), port: Number(new URL(app.base).port) },
        { env: { WAYMARK_HOME: root } });
      assert.equal(await gone(second.child), 0);
      await restored();
      console.log('MINIMISED WINDOW E2E PASS');
    } finally { await app.stop(); }
  } finally { site.server.closeAllConnections(); site.server.close(); }
}
try { await gate(); } finally { await endAll(); }
