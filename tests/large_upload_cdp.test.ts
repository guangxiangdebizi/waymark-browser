import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { mkdtempSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ExternalEnginePool, findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { Uploads, validateFiles } from '../src/browser/media/Uploads.js';
import { loadConfig } from '../src/config.js';

test('local CDP: failed setup releases the profile and both upload paths pass a large file by name', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wm-local-files-'));
  let teardown = async () => {};
  t.after(async () => {
    await teardown();
    await rm(root, { recursive: true, force: true, maxRetries: 10 });
  });
  const config = loadConfig('server', { quiet: true });
  const executable = findEngineExecutable('chromium', config.browser.executablePath);
  if (!executable) return t.skip('Chromium is not installed');
  const local = {
    ...config, profiles: { large: { proxy: 'direct' } }, network: { checkEgress: false },
    browser: { ...config.browser, userDataDir: join(root, 'profile'), headless: true, executablePath: executable },
    uploads: { allowedRoots: [root] }
  };
  const file = join(root, 'fixture.mp4');
  writeFileSync(file, '');
  truncateSync(file, 536870912);
  assert.equal((await validateFiles([file], local))[0].bytes, 536870912);
  await assert.rejects(validateFiles([file], { ...local, uploads: { ...local.uploads, maxBytes: 100 } }), /uploads.maxBytes/);
  truncateSync(file, 67108864);
  let fail = true;
  const pool = new ExternalEnginePool(local, async () => 0, () => {
    if (fail) throw new Error('simulated post-attach failure');
  });
  teardown = () => pool.closeAll();
  const open = () => pool.openPage('large', 'chromium', () => {});
  await assert.rejects(open(), /simulated post-attach failure/);
  fail = false;
  const page = await open();
  const picker = new Uploads();
  await page.goto('data:text/html,' + encodeURIComponent('<input type=file id=f><button onclick="g.click()">choose</button><input type=file id=g hidden>'));
  for (const [selector, input] of [['#f', '#f'], ['button', '#g']]) {
    const before = process.memoryUsage();
    const start = performance.now();
    await picker.select(page, 'worker', [file], page.locator(selector), 6000, () => {});
    const ms = Math.round(performance.now() - start);
    const after = process.memoryUsage();
    const heap = after.heapUsed - before.heapUsed, buffers = after.arrayBuffers - before.arrayBuffers;
    t.diagnostic(JSON.stringify({ selector, ms, heap, buffers }));
    assert.equal(await page.locator(input).evaluate(el => (el as HTMLInputElement).files![0].size), 67108864);
    assert.ok(ms < 2000);
    assert.ok(heap < 20 * 1024 ** 2 && buffers < 20 * 1024 ** 2);
  }
});
