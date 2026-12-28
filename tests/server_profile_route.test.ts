import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';
import { DEFAULT_PROFILE, resolveEnginePolicy } from '../src/profiles.js';
import type { PageSummary } from '../src/types.js';

test('#47 explicit server chromium keeps separate native profile contexts, launch records and storage', { timeout: 90000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'wm-native-route-'));
  const server = createServer((_req, res) => res.end('<!doctype html><title>Local fixture</title>'));
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/';
  const form = join(root, 'config.json'), userDataDir = join(root, 'profile'), settingsFile = join(root, 'settings.json');
  writeFileSync(settingsFile, JSON.stringify({ network: { checkEgress: false } }));
  writeFileSync(form, JSON.stringify({
    settingsFile,
    browser: { userDataDir, engine: 'chromium', headless: true, restoreWorkspace: false, ambientMouse: { enabled: false } },
    profiles: { team: { engine: 'chromium' } }, proxy: { default: 'direct' },
    audit: { directory: join(root, 'audit'), captureScreenshots: false },
    uploads: { allowedRoots: [root] }
  }));
  const config = loadConfig('server', { form, local: join(root, 'absent.json'), quiet: true });
  assert.equal(config.network?.checkEgress, false);
  const audit = new AuditLog(config.audit.directory);
  const runtime = new BrowserRuntime(config, audit, await createLocalCapabilities(config));
  t.after(async () => {
    await runtime.close();
    server.close();
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  });
  const actor: Actor = { agent: 'codex', session: 'wm-route', source: 'declared', transport: 'mcp-http' };
  const open = async (profile: string) => {
    assert.equal(resolveEnginePolicy(config, profile, url), 'chromium');
    const tab = await runAs(actor, () => runtime.tabs('new', undefined, url, { profile })) as PageSummary;
    const page = await runtime.getPage(tab.id);
    assert.equal(await runtime.profileOf(tab.id), profile);
    assert.equal(runtime.externalEngine(page), undefined, 'do not switch storage to the external engine pool');
    return page;
  };
  await runtime.launch();
  t.diagnostic('Server executable: ' + basename(runtime.resolveExecutable()!));
  const main = await open(DEFAULT_PROFILE);
  await main.evaluate(() => localStorage.setItem('route', 'main'));
  const team = await open('team');
  assert.notEqual(team.context(), main.context());
  assert.equal(await team.evaluate(() => localStorage.getItem('route')), null);
  await team.evaluate(() => localStorage.setItem('route', 'team'));
  for (const [name, page, value, dir] of [
    [DEFAULT_PROFILE, main, 'main', userDataDir], ['team', team, 'team', join(userDataDir, 'profiles', 'team')]
  ] as const) {
    const another = await open(name);
    assert.equal(another.context(), page.context());
    assert.equal(await another.evaluate(() => localStorage.getItem('route')), value);
    assert(existsSync(join(dir, 'Default')));
    assert(!existsSync(join(dir, 'engine-chromium')));
    const [profile] = await runtime.profiles(name);
    assert.equal(profile.identity.engine, 'chromium');
    assert.equal(profile.identity.applied, true);
    const launches = audit.list(10, event => event.action === 'browser.launch')
      .map(event => event.detail as Record<string, unknown>).filter(detail => detail.profile === name);
    assert.equal(launches.length, 1);
    assert.equal(launches[0].route, 'server-profile');
    assert.equal(launches[0].headless, true);
  }
});
