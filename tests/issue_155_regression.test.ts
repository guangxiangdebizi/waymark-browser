import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { effectiveIsolation, geckoPrefsFor, isolationProblems } from '../src/core/isolationOptions.js';
import { findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { launchStealthChromium } from '../src/browser/engine/stealthChromium.js';
import { loadConfig } from '../src/config.js';
import { isolationOf, isolationReport, ProfileConfigError } from '../src/profiles.js';
import type { AppConfig } from '../src/types.js';
import { removeDir } from './fixtures/removeDir.js';

const posix = process.platform !== 'win32';
const LOOPBACK_THROUGH_PROXY = '--proxy-bypass-list=<-loopback>';

function configWith(dir: string, profiles: AppConfig['profiles'], browser: Partial<AppConfig['browser']> = {}): AppConfig {
  const base = loadConfig('server', { quiet: true });
  return { ...base, profiles, network: { ...base.network, checkEgress: false }, browser: { ...base.browser, userDataDir: join(dir, 'data'), headless: true, persona: 'off', ...browser } };
}

test('#155: isolation is off by default, and a profile\'s own setting wins over browser.isolation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-iso-'));
  try {
    const plain = configWith(dir, { a: {} });
    assert.deepEqual(isolationOf(plain, 'default'), { serviceWorkers: 'allow', extraArgs: [] });
    assert.deepEqual(isolationOf(plain, 'a'), { serviceWorkers: 'allow', extraArgs: [] });
    assert.deepEqual(isolationReport(plain), {}, 'status lists nothing when no profile is isolated');
    const shared = configWith(dir, { a: {}, b: { isolation: { serviceWorkers: 'allow' } } }, { isolation: { serviceWorkers: 'block', extraArgs: [LOOPBACK_THROUGH_PROXY] } });
    assert.deepEqual(isolationOf(shared, 'a'), { serviceWorkers: 'block', extraArgs: [LOOPBACK_THROUGH_PROXY] });
    assert.deepEqual(isolationOf(shared, 'b'), { serviceWorkers: 'allow', extraArgs: [] });
    const report = isolationReport(shared);
    assert.deepEqual(Object.keys(report).sort(), ['a', 'default']);
    assert.equal(report.a.serviceWorkers, 'block');
    assert.match(report.a.engines, /not the desktop app's own Electron tabs/);
  } finally { removeDir(dir); }
});

test('#155: only allow-listed switches are accepted, and a refusal names the key and the list', () => {
  assert.deepEqual(isolationProblems({ serviceWorkers: 'block', extraArgs: [LOOPBACK_THROUGH_PROXY] }, 'profiles.a.isolation'), []);
  const refused = isolationProblems({ extraArgs: ['--disable-web-security', '--proxy-bypass-list=*'] }, 'profiles.a.isolation');
  assert.equal(refused.length, 2);
  assert.match(refused[0], /profiles\.a\.isolation\.extraArgs\[0\].*not on the allow-list.*--proxy-bypass-list=<-loopback>/);
  assert.match(isolationProblems({ serviceWorkers: 'off' }, 'w')[0], /expected "allow" or "block"/);
  assert.throws(() => isolationOf(configWith(tmpdir(), { a: { isolation: { extraArgs: ['--remote-allow-origins=*'] } } }), 'a'), ProfileConfigError);
  assert.deepEqual(effectiveIsolation({ extraArgs: [LOOPBACK_THROUGH_PROXY, LOOPBACK_THROUGH_PROXY] }, undefined).extraArgs, [LOOPBACK_THROUGH_PROXY]);
  assert.deepEqual(geckoPrefsFor([LOOPBACK_THROUGH_PROXY]), { 'network.proxy.allow_hijacking_localhost': true });
});

test('#155: the allowed switches reach the browser\'s command line, and a profile without isolation starts as before', { skip: posix ? false : 'shell-script engine' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-iso-launch-'));
  try {
    const exe = join(dir, 'chromium'), argsFile = join(dir, 'args');
    writeFileSync(exe, `#!/bin/sh\ncase "$1" in --version) echo 'Chromium 158.0.1.2'; exit 0;; esac\necho "$@" > "${argsFile}"\nexit 3\n`);
    chmodSync(exe, 0o755);
    const launch = (config: AppConfig, profile: string) => launchStealthChromium({ config, profile, engine: 'chromium', executablePath: exe, userDir: join(dir, profile), managedProxyPort: async () => 0, cdpTimeoutMs: 3000 });
    const config = configWith(dir, { iso: { isolation: { extraArgs: [LOOPBACK_THROUGH_PROXY] } }, plain: {} });
    await assert.rejects(launch(config, 'iso'), /exited immediately/);
    assert.match(readFileSync(argsFile, 'utf8'), /--proxy-bypass-list=<-loopback>/);
    rmSync(argsFile);
    await assert.rejects(launch(config, 'plain'), /exited immediately/);
    assert.ok(existsSync(argsFile));
    assert.doesNotMatch(readFileSync(argsFile, 'utf8'), /proxy-bypass-list/);
  } finally { removeDir(dir); }
});

const browserExe = findEngineExecutable('chromium') ?? findEngineExecutable('chrome');

async function serve(handler: http.RequestListener): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as AddressInfo).port, close: () => new Promise(resolve => server.close(() => resolve())) };
}

const SW_PAGE = `<!doctype html><title>start</title><script>
navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready).then(() => { document.title = 'registered'; }, e => { document.title = 'refused:' + e.name; });
</script>`;

test('#155: with serviceWorkers "block" a page gets no worker and every request is seen by interception', { skip: browserExe ? false : 'No Chromium on this host' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-iso-sw-'));
  const site = await serve((req, res) => {
    if (req.url === '/sw.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end("self.addEventListener('fetch', e => e.respondWith(new Response('from-worker')));"); return; }
    if (req.url === '/data') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('from-network'); return; }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(SW_PAGE);
  });
  const started = await launchStealthChromium({ config: configWith(dir, { iso: { isolation: { serviceWorkers: 'block' } } }, { executablePath: browserExe! }), profile: 'iso', engine: 'chromium', userDir: join(dir, 'iso'), managedProxyPort: async () => 0 });
  try {
    const seen: string[] = [];
    await started.context.route('**/data', route => { seen.push(route.request().url()); return route.continue(); });
    const page = await started.context.newPage();
    await page.goto(`http://127.0.0.1:${site.port}/`);
    await page.waitForFunction(() => document.title !== 'start');
    assert.equal(await page.title(), 'refused:SecurityError');
    assert.equal(await page.evaluate(() => navigator.serviceWorker.controller), null);
    assert.equal(await page.evaluate(async () => (await fetch('/data')).text()), 'from-network');
    assert.equal(seen.length, 1);
  } finally { await started.close(); await site.close(); removeDir(dir); }
});

test('#155: without the loopback bypass a request to 127.0.0.1 goes through the configured proxy', { skip: browserExe ? false : 'No Chromium on this host' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-iso-proxy-'));
  let proxied = 0;
  const site = await serve((_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<title>direct</title>'); });
  // The browser's own request for an icon does not count.
  const proxy = await serve((req, res) => { if (req.url === `http://127.0.0.1:${site.port}/`) proxied++; res.writeHead(200, { 'content-type': 'text/html' }); res.end('<title>proxied</title>'); });
  const profiles = { iso: { proxy: `http://127.0.0.1:${proxy.port}`, isolation: { extraArgs: [LOOPBACK_THROUGH_PROXY] } }, plain: { proxy: `http://127.0.0.1:${proxy.port}` } };
  const config = configWith(dir, profiles, { executablePath: browserExe! });
  try {
    for (const [profile, expected] of [['iso', 'proxied'], ['plain', 'direct']] as const) {
      const started = await launchStealthChromium({ config, profile, engine: 'chromium', userDir: join(dir, profile), managedProxyPort: async () => 0 });
      try {
        const page = await started.context.newPage();
        await page.goto(`http://127.0.0.1:${site.port}/`);
        assert.equal(await page.title(), expected, profile);
      } finally { await started.close(); }
    }
    assert.equal(proxied, 1, 'only the isolated profile sent loopback through the proxy');
  } finally { await site.close(); await proxy.close(); removeDir(dir); }
});
