import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkKernelSource, freshnessOf, launchFlags, parseCapabilityAnswer, type EngineProviderDescriptor } from '../src/core/engineProvider.js';
import { EngineProviderRegistry, engineRegistry } from '../src/browser/engine/EngineProviderRegistry.js';
import { autoExternalEngine, findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { geckoUserAgent } from '../src/browser/engine/NonChromiumEngines.js';
import { launchStealthChromium } from '../src/browser/engine/stealthChromium.js';
import { BUILTIN_ENGINES } from '../src/browser/engine/providers/builtin.js';
import { KERNEL_ID, verifiedKernel } from '../src/browser/engine/providers/moltskinProvider.js';
import { loadOrCreatePersona } from '../src/browser/persona/PersonaCatalog.js';
import { buildEngineInitScript, buildPersonaInitScript } from '../src/browser/persona/PersonaInjector.js';
import { loadConfig } from '../src/config.js';
import { removeDir } from './fixtures/removeDir.js';

const posix = process.platform !== 'win32';
const host = () => ({ platform: process.platform, env: {}, home: tmpdir() });

/** A fake engine: a shell script that counts its runs and prints `answer`. */
function fakeEngine(dir: string, name: string, answer: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\necho run >> "${path}.runs"\ncat <<'EOF'\n${answer}\nEOF\n`);
  chmodSync(path, 0o755);
  return path;
}
const runs = (path: string) => existsSync(`${path}.runs`) ? readFileSync(`${path}.runs`, 'utf8').trim().split('\n').length : 0;
const descriptor = (id: string, path: string, extra: Partial<EngineProviderDescriptor> = {}): EngineProviderDescriptor =>
  ({ id, channel: 'browser.cdp', family: 'chromium', label: id, version: 'flag', builtin: [], candidates: () => [path], ...extra });

test('#99: a probe runs once per file identity, and again after the binary changes', { skip: posix ? false : 'shell-script engines' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-engine-'));
  try {
    const exe = fakeEngine(dir, 'chromium', 'Chromium 150.0.7000.12');
    const registry = new EngineProviderRegistry([descriptor('chromium', exe)], { host });
    assert.equal(registry.detect('chromium'), exe);
    assert.equal((await registry.probe('chromium', exe)).version, '150.0.7000.12');
    assert.equal((await registry.probe('chromium', exe)).major, 150);
    assert.deepEqual(registry.stats, { hits: 1, misses: 1 });
    assert.equal(runs(exe), 1, 'the second probe is answered from the cache');
    // An update replaces the binary: another size and modification time, so the cached answer no longer applies.
    await new Promise(resolve => setTimeout(resolve, 20));
    fakeEngine(dir, 'chromium', 'Chromium 151.0.7100.1 (updated build)');
    assert.equal((await registry.probe('chromium', exe)).version, '151.0.7100.1');
    assert.equal(runs(exe), 2);
    assert.equal(registry.stats.misses, 2);
  } finally { removeDir(dir); }
});

test('#99: launch flags come only from capabilities the binary answered with, and only plain switches', () => {
  const answer = parseCapabilityAnswer('Moltskin 150.0.1.2\n{"capabilities": {"kernel.fontFilter": "--font-filter=strict", "kernel.canvasNoise": "--canvas-noise", "kernel.audioNoise": "rm -rf /", "made.up": "--evil"}}');
  assert.deepEqual(answer.capabilities, ['kernel.fontFilter', 'kernel.canvasNoise']);
  assert.deepEqual(launchFlags(answer), ['--font-filter=strict', '--canvas-noise']);
  // A kernel without the font filter gets no font switch: the switch exists only with its capability.
  const lines = parseCapabilityAnswer('kernel.webglFamilies=--webgl-family\nkernel.webrtcPublicIp\nnot.ours=--x');
  assert.deepEqual(lines.capabilities, ['kernel.webglFamilies', 'kernel.webrtcPublicIp']);
  assert.deepEqual(launchFlags(lines), ['--webgl-family']);
  assert.deepEqual(launchFlags({ capabilities: ['kernel.webglFamilies'], flags: { 'kernel.fontFilter': '--font-filter' } }), []);
});

test('#99: an engine two or more Chromium majors behind the local stable Chrome is stale', { skip: posix ? false : 'shell-script engines' }, async () => {
  assert.equal(freshnessOf(156, 158), 'stale');
  assert.equal(freshnessOf(157, 158), 'current');
  assert.equal(freshnessOf(undefined, 158), 'unknown');
  const dir = mkdtempSync(join(tmpdir(), 'wm-engine-'));
  try {
    const chrome = fakeEngine(dir, 'chrome', 'Google Chrome 158.0.8127.18');
    const old = fakeEngine(dir, 'chromium', 'Chromium 155.0.7900.2');
    const fox = fakeEngine(dir, 'firefox', 'Mozilla Firefox 146.0.1');
    const registry = new EngineProviderRegistry([descriptor('chrome', chrome), descriptor('chromium', old), descriptor('firefox', fox, { family: 'gecko' }), descriptor('edge', join(dir, 'absent'))], { host });
    const rows = Object.fromEntries((await registry.report()).map(row => [row.id, row]));
    assert.equal(rows.chrome.freshness, 'current');
    assert.equal(rows.chromium.freshness, 'stale');
    assert.equal(rows.chromium.version, '155.0.7900.2');
    assert.equal(rows.firefox.freshness, undefined, 'a Gecko engine has no Chromium major to compare');
    assert.equal(rows.firefox.version, '146.0.1');
    assert.equal(rows.edge.executablePath, undefined);
    assert.equal(registry.stableMajor(), 158);
  } finally { removeDir(dir); }
});

test('#99: every built-in engine is found through the registry, and auto keeps Chrome, Edge, Chromium order', () => {
  assert.deepEqual(BUILTIN_ENGINES.map(item => item.id), ['chrome', 'edge', 'chromium', 'camoufox', 'firefox']);
  for (const kind of ['chrome', 'edge', 'chromium', 'camoufox', 'firefox'] as const) assert.equal(findEngineExecutable(kind), engineRegistry.detect(kind));
  const only = (...present: string[]) => ((kind: string) => present.includes(kind) ? `/x/${kind}` : undefined) as typeof findEngineExecutable;
  assert.equal(autoExternalEngine(only('chrome', 'edge', 'chromium'), undefined), 'chrome');
  assert.equal(autoExternalEngine(only('chrome', 'edge'), undefined, true), 'edge', 'an open Chrome breaker skips Chrome');
  assert.equal(autoExternalEngine(only('chromium'), undefined), 'chromium');
  assert.equal(autoExternalEngine(only(), undefined), undefined);
});

test('#99: a Gecko persona carries the installed engine\'s major, not a fixed 136', () => {
  const root = mkdtempSync(join(tmpdir(), 'wm-gecko-'));
  try {
    const persona = loadOrCreatePersona('fox', root, { region: 'US' });
    assert.match(geckoUserAgent(persona, '146.0.1'), /rv:146\.0\) Gecko\/20100101 Firefox\/146\.0$/);
    assert.match(geckoUserAgent(persona), /Firefox\/136\.0$/, 'only an unreadable version falls back');
  } finally { removeDir(root); }
});

test('#99: the JS shims a kernel capability covers are switched off', () => {
  const root = mkdtempSync(join(tmpdir(), 'wm-kernel-persona-'));
  try {
    const persona = { ...loadOrCreatePersona('k', root, { region: 'US' }), noiseMode: 'compat' as const };
    assert.match(buildPersonaInitScript(persona), /canvasSeed/);
    assert.match(buildPersonaInitScript(persona), /37445/);
    const owned = { ...persona, kernelOwns: ['kernel.canvasNoise', 'kernel.audioNoise', 'kernel.webglFamilies'] };
    assert.doesNotMatch(buildPersonaInitScript(owned), /canvasSeed|37445/);
    const gpu = { ...persona, noiseMode: 'off' as const, gpu: { basis: 'family' } } as typeof persona;
    assert.match(buildEngineInitScript(gpu), /getParameter/);
    assert.doesNotMatch(buildEngineInitScript({ ...gpu, kernelOwns: ['kernel.webglFamilies'] }), /getParameter/);
  } finally { removeDir(root); }
});

test('#99: a kernel source without a pinned hash, over http or file, or from a host not on the list is refused', () => {
  const sha256 = 'a'.repeat(64);
  assert.equal(checkKernelSource({ path: '/opt/kernel/chrome' }).ok, false);
  assert.equal(checkKernelSource({ path: '/opt/kernel/chrome', sha256: 'abc' }).ok, false);
  for (const url of ['http://example.com/kernel.zip', 'file:///tmp/kernel.zip', 'https://example.com/kernel.zip']) {
    const verdict = checkKernelSource({ url, sha256 });
    assert.equal(verdict.ok, false, url);
  }
  assert.equal(checkKernelSource({ url: 'https://kernels.example/k.zip', sha256 }, ['kernels.example']).ok, true);
  assert.equal(checkKernelSource({ path: '/opt/kernel/chrome', sha256 }).ok, true);
});

test('#99: a kernel whose file does not hash to the pin starts nothing; a pinned one starts with its own switches', { skip: posix ? false : 'shell-script engines' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-kernel-'));
  try {
    const exe = join(dir, 'kernel'), argsFile = join(dir, 'launched-with');
    writeFileSync(exe, [
      '#!/bin/sh',
      'case "$*" in',
      `  *--moltskin-capabilities*) echo 'Moltskin 150.0.7000.1'; echo '{"capabilities":{"kernel.fontFilter":"--font-filter=strict","made.up":"--evil"}}'; exit 0;;`,
      `  --version) echo 'Moltskin 150.0.7000.1'; exit 0;;`,
      'esac',
      `echo "$@" > "${argsFile}"`,
      'exit 3', ''
    ].join('\n'));
    chmodSync(exe, 0o755);
    const sha256 = createHash('sha256').update(readFileSync(exe)).digest('hex');
    await assert.rejects(verifiedKernel({ path: exe, sha256: 'b'.repeat(64) }), (error: Error) => /not the pinned/.test(error.message) && /No browser was started/.test(error.message));
    assert.equal(await verifiedKernel({ path: exe, sha256 }), exe);
    assert.equal(engineRegistry.get(KERNEL_ID)?.userSupplied, true);

    const config = loadConfig('server', { quiet: true });
    config.browser = { ...config.browser, userDataDir: join(dir, 'data'), headless: true, kernel: { path: exe, sha256: 'c'.repeat(64) } };
    const input = { config, profile: 'default', engine: 'chromium' as const, userDir: join(dir, 'data', 'engine'), managedProxyPort: async () => 0, cdpTimeoutMs: 3000 };
    await assert.rejects(launchStealthChromium(input), /SHA-256/);
    assert.equal(existsSync(argsFile), false, 'a mismatched kernel is never started');
    config.browser.kernel = { path: exe, sha256 };
    await assert.rejects(launchStealthChromium(input), /exited immediately \(code 3\)/);
    const launched = readFileSync(argsFile, 'utf8');
    assert.match(launched, /--font-filter=strict/);
    assert.doesNotMatch(launched, /--evil/);
  } finally { removeDir(dir); }
});
