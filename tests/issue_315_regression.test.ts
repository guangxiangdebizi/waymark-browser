import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { BrowserContext } from 'playwright-core';
import { bootRuntime, type ShellBridge } from '../src/app/boot.js';
import type { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { loadConfig } from '../src/config.js';
import { freeLoopbackPort } from './fixtures/freePort.js';
import { removeDir } from './fixtures/removeDir.js';

test('#315: the window has the runtime before anybody can call it, so the first box of a page finds one to ask', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wm-315-')), port = await freeLoopbackPort(), home = process.env.WAYMARK_HOME;
  process.env.WAYMARK_HOME = join(root, 'home');
  const config = loadConfig('desktop', { local: 'absent.json', quiet: true });
  Object.assign(config, { settingsFile: join(root, 'settings.json'), taskDirectory: join(root, 'tasks'), audit: { directory: join(root, 'audit') } });
  Object.assign(config.server, { port });
  Object.assign(config.browser, { userDataDir: join(root, 'profile'), openHomeOnStartup: false });
  // Nothing else of this process runs meanwhile, so what it finds is what a caller finds at this very moment.
  const reachable = () => execFileSync(process.execPath, ['-e', `require('net').connect(${port}, '127.0.0.1').on('connect', () => { console.log('yes'); process.exit(); }).on('error', () => console.log('no'))`], { encoding: 'utf8' }).trim();
  const context = Object.assign(new EventEmitter(), { pages: () => [], close: async () => undefined }) as unknown as BrowserContext;
  const given: Array<[BrowserRuntime, boolean, string]> = [];
  const bridge = { runtimeReady: runtime => { given.push([runtime, runtime.isAttached(), reachable()]); }, openWindow: async () => false } as Partial<ShellBridge> as ShellBridge;
  const booted = await bootRuntime(config, context, bridge, async () => undefined);
  t.after(async () => {
    await booted.server.close();
    await booted.runtime.close();
    await booted.capabilities.close?.();
    if (home === undefined) delete process.env.WAYMARK_HOME; else process.env.WAYMARK_HOME = home;
    removeDir(root);
  });
  assert.deepEqual([given.length, given[0][0] === booted.runtime, ...given[0].slice(1)], [1, true, true, 'no']);
  assert.equal(reachable(), 'yes');
});
