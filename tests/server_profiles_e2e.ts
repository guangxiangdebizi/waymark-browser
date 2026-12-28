import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';

const root = mkdtempSync(join(tmpdir(), 'wm-profiles-'));
const fixture = createServer((_q, r) => r.end('<!doctype html><title>fixture</title><p>Hello</p>'));
await new Promise<void>(done => fixture.listen(0, '127.0.0.1', done));
const url = `http://127.0.0.1:${(fixture.address() as { port: number }).port}/`;
const form = join(root, 'config.json'), settingsFile = join(root, 'settings.json');
const profilesRoot = join(root, 'profiles');
const engine = process.platform === 'win32' ? 'edge' : 'chrome';
writeFileSync(settingsFile, JSON.stringify({ network: { checkEgress: false } }));
writeFileSync(form, JSON.stringify({
  settingsFile,
  browser: { userDataDir: join(root, 'default'), profilesRoot, headless: true, openHomeOnStartup: false,
    restoreWorkspace: true, ambientMouse: { enabled: false } },
  profiles: Object.fromEntries(['p1', 'p2', 'p3', 'p4'].map(name => [name, { engine }])),
  proxy: { default: 'direct' },
  audit: { directory: join(root, 'audit'), captureScreenshots: false }, uploads: { allowedRoots: [root] }
}));
const config = loadConfig('server', { form, local: join(root, 'absent.json'), quiet: true });
const runtime = async () => new BrowserRuntime(config, new AuditLog(config.audit.directory), await createLocalCapabilities(config));
const actor: Actor = { agent: 'codex', session: 'fixture', source: 'declared', transport: 'mcp-http' };
/** The browser's own process has ended when a call returns; its helpers follow, on a busy computer some seconds later. */
function assertNoBrowsers() {
  if (process.platform !== 'win32') return;
  const ps = `$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process | Where-Object { $_.Name -in 'msedge.exe','chrome.exe' -and $_.CommandLine -and $_.CommandLine.Contains('${root.replaceAll("'", "''")}') } | Select-Object -ExpandProperty ProcessId`;
  const left = () => execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true }).trim();
  let ids = left();
  for (const end = Date.now() + 10_000; ids && Date.now() < end;) ids = left();
  assert.equal(ids, '');
}

let app = await runtime();
try {
  await app.launch();
  assert.deepEqual(await app.tabs('list'), []);
  config.network!.checkEgress = true;
  const rows = await app.profiles();
  assert.equal(rows.length, 5);
  assert.equal(rows.find(row => row.name === 'p1')?.dir, join(profilesRoot, 'p1'));
  assert.equal(existsSync(profilesRoot), false);
  assertNoBrowsers();
  console.log('profiles: four idle profiles, no browsers or named directories');
  config.network!.checkEgress = false;
  const open = () => runAs(actor, () => app.tabs('new', undefined, url, { profile: 'p1' })) as Promise<{ id: number }>;
  for (let i = 0; i < 10; i++) {
    const tab = await open();
    await runAs(actor, () => app.tabs('close', tab.id));
  }
  const tab = await open();
  assert.equal(existsSync(join(profilesRoot, 'p1', 'engine-' + engine)), true);
  assert.equal(existsSync(join(profilesRoot, 'profiles')), false);
  console.log('close/reopen: 10/10');
  assert.deepEqual((await runAs(actor, () => app.parkProfile('p1'))).parked, [tab.id]);
  assertNoBrowsers();
  const revived = await runAs(actor, () => app.read(tab.id)) as { page: number };
  assert.equal(revived.page, tab.id);
  console.log('park: process exited, read restored tab by ID');
  await app.close();
  app = await runtime();
  await app.launch();
  const list = await app.tabs('list') as { id: number; url: string }[];
  assert.deepEqual(list.map(item => item.id), [tab.id]);
  assert.equal(list[0].url, url);
  assertNoBrowsers();
  console.log('restart: one parked tab, no blank tabs or browsers');
} finally {
  await app.close();
  fixture.close();
}
assertNoBrowsers();
