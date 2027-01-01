import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readerFor } from '../../src/browser/cookies/readerBrowser.js';
import { engineRegistry } from '../../src/browser/engine/EngineProviderRegistry.js';
import { LaunchGate } from '../../src/browser/engine/LaunchGate.js';
import { kernelDescriptor } from '../../src/browser/engine/providers/moltskinProvider.js';
import { launchStealthChromium } from '../../src/browser/engine/stealthChromium.js';
import { loadConfig } from '../../src/config.js';
import { removeDir } from '../../tests/fixtures/removeDir.js';

test('a supplied engine is not implicitly trusted to read another profile', async t => {
  const custom = kernelDescriptor({ path: 'fixture.exe', sha256: '0'.repeat(64) });
  t.mock.method(engineRegistry, 'list', () => [custom]);
  const detect = t.mock.method(engineRegistry, 'detect', () => 'fixture.exe');
  t.mock.method(engineRegistry, 'probe', async () => ({ major: 200 }));
  await assert.rejects(readerFor('chrome', 120), /no Chrome/);
  assert.equal(detect.mock.callCount(), 0);
});

test('changing a pinned binary while queued aborts the launch, even with an explicit path', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wm-launch-pin-'));
  t.after(() => removeDir(root));
  const path = join(root, 'unused.txt');
  writeFileSync(path, 'first');
  const sha256 = createHash('sha256').update('first').digest('hex');
  const config = loadConfig('server', { quiet: true });
  config.browser = { ...config.browser, userDataDir: root, headless: true, kernel: { path, sha256 } };
  t.mock.method(engineRegistry, 'probe', async () => ({ capabilities: [], flags: {} }));
  class ReplaceBeforeStart extends LaunchGate {
    override async run<T>(work: () => Promise<T>) {
      writeFileSync(path, 'other');
      return work();
    }
  }
  const input = { config, engine: 'chromium' as const, profile: 'default', userDir: join(root, 'engine'),
    managedProxyPort: async () => 0, launchGate: new ReplaceBeforeStart(() => 1), executablePath: path };
  await assert.rejects(launchStealthChromium(input), /SHA-256/);
});
