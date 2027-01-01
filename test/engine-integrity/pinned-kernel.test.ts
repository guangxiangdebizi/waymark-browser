import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { linkSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { EngineProviderRegistry, fileIdentity } from '../../src/browser/engine/EngineProviderRegistry.js';
import { KERNEL_ID, kernelDescriptor, verifiedKernel, verifyKernelFile } from '../../src/browser/engine/providers/moltskinProvider.js';
import { removeDir } from '../../tests/fixtures/removeDir.js';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-pin-'));
  t.after(() => removeDir(dir));
  const path = join(dir, 'fixture.txt');
  const write = (body: string) => {
    writeFileSync(path, body);
    utimesSync(path, 1_700_000_000, 1_700_000_000);
    return { path, sha256: digest(body) };
  };
  return { path, write, pin: write('first') };
}

test('kernel selection verifies bytes even when file identity is unchanged', async t => {
  const { pin, write, path } = fixture(t);
  const registry = new EngineProviderRegistry([]);
  const identity = fileIdentity(path);
  assert.equal(await verifiedKernel(pin, registry), path);
  write('other');
  assert.equal(fileIdentity(path), identity);
  await assert.rejects(verifiedKernel(pin, registry), /SHA-256/);
});

test('a refreshed health report must not execute a replacement or report a trusted version', async t => {
  const { pin, write } = fixture(t);
  let calls = 0;
  const registry = new EngineProviderRegistry([], { run: async () => { calls++; return 'Chromium 159.0.0.1'; } });
  await verifiedKernel(pin, registry);
  assert.equal((await registry.report())[0].version, '159.0.0.1');
  assert.equal(calls, 2);
  write('not the selected build');
  const [row] = await registry.report();
  assert.equal(calls, 2);
  assert.equal(row.version, undefined);
  assert.equal(row.executablePath, undefined);
});

test('replacement between version and capability probes blocks the second execution', async t => {
  const { pin, write, path } = fixture(t);
  const calls: string[][] = [];
  const registry = new EngineProviderRegistry([], { run: async (_, args) => {
    calls.push(args);
    write('other');
    return 'Chromium 159.0.0.1';
  } });
  await verifiedKernel(pin, registry);
  await assert.rejects(registry.probe(KERNEL_ID, path), /SHA-256/);
  assert.deepEqual(calls, [['--version']]);
});

test('a rotated pin invalidates cached probes even for different bytes of the same size and date', async t => {
  const { pin, write, path } = fixture(t);
  let version = '159.0.0.1', calls = 0;
  const registry = new EngineProviderRegistry([], { run: async () => { calls++; return 'Chromium ' + version; } });
  await verifiedKernel(pin, registry);
  assert.equal((await registry.report())[0].version, version);
  await verifiedKernel({ ...pin }, registry);
  assert.equal((await registry.probe(KERNEL_ID, path)).version, version);
  assert.equal(calls, 2);
  const next = write('other');
  version = '159.0.0.2';
  await assert.rejects(registry.probe(KERNEL_ID, path), /SHA-256/);
  await verifiedKernel(next, registry);
  assert.equal(registry.cachedReport(), undefined);
  assert.equal((await registry.probe(KERNEL_ID, path)).version, version);
  assert.equal(calls, 4);
});

test('a registration cannot be redirected through a mutable setting or an unrelated path', async t => {
  const { pin, path } = fixture(t);
  const other = path + '.other';
  writeFileSync(other, 'first');
  let calls = 0;
  const registry = new EngineProviderRegistry([], { run: async () => { calls++; return ''; } });
  await verifiedKernel(pin, registry);
  pin.path = other;
  assert.equal(registry.detect(KERNEL_ID), path);
  await assert.rejects(registry.probe(KERNEL_ID, other), /path/i);
  await assert.rejects(verifyKernelFile(pin, path), /path/i);
  assert.equal(calls, 0);
});

test('a configured Chromium path cannot run the rejected kernel as another provider', async t => {
  const { pin, write, path } = fixture(t);
  let calls = 0;
  const registry = new EngineProviderRegistry([{
    id: 'chromium', channel: 'browser.cdp', label: 'Chromium', family: 'chromium', version: 'flag',
    builtin: [], candidates: (_, configured) => configured ? [configured] : []
  }], { run: async () => { calls++; return ''; } });
  await verifiedKernel(pin, registry);
  write('replacement');
  const rows = await registry.report(path);
  const alias = path + '.alias';
  linkSync(path, alias);
  await assert.rejects(registry.probe('chromium', alias), /SHA-256/);
  assert.equal(calls, 0);
  assert.deepEqual(rows.map(row => row.executablePath), [undefined, undefined]);
});

test('a user-supplied probe with no verifier is refused even for an existing file', async t => {
  const { pin, path } = fixture(t);
  let calls = 0;
  const registry = new EngineProviderRegistry([{ ...kernelDescriptor(pin), integrity: undefined }], {
    run: async () => { calls++; return ''; }
  });
  await assert.rejects(registry.probe(KERNEL_ID, path), /pin/);
  assert.equal(calls, 0);
});

test('a report started before pin rotation cannot publish the previous version afterwards', async t => {
  const { pin, path, write } = fixture(t);
  let calls = 0;
  const registry = new EngineProviderRegistry([], { run: async () => {
    calls++;
    if (calls === 1) {
      await verifiedKernel(write('other'), registry);
      return 'Chromium 159.0.0.1';
    }
    return 'Chromium 159.0.0.2';
  } });
  await verifiedKernel(pin, registry);
  assert.equal((await registry.report())[0].version, '159.0.0.2');
  assert.equal(registry.cachedReport()?.[0].version, '159.0.0.2');
  assert.equal((await registry.probe(KERNEL_ID, path)).version, '159.0.0.2');
  assert.equal(calls, 3);
});
