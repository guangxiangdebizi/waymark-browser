import assert from 'node:assert/strict';
import test from 'node:test';
import type { Page } from 'playwright-core';
import { captureToolScreenshot } from '../src/browser/media/screenshots.js';
import { windowUrl } from '../src/mcp/tools/windows.js';

test('only explicit local HTML previews are allowed in desktop windows (#65)', () => {
  const local = 'file:///D:/layout%20report.html';
  assert.equal(windowUrl('https://example.test/'), 'https://example.test/');
  assert.equal(windowUrl(local, true), local);
  assert.throws(() => windowUrl(local), /allowLocalFile/);
  for (const url of ['file://example.test/share/report.html', 'file:////example.test/share/report.htm', 'file:///D:/notes.txt', 'file:///D:/test%00.html']) {
    assert.throws(() => windowUrl(url, true), /local/i);
  }
});

test('when normal capture fails, request the whole document, not a cached viewport (#65)', async () => {
  const page = {
    screenshot: async () => { throw new Error('renderer unavailable'); },
    evaluate: async () => ({ width: 700, height: 500, fullWidth: 730, fullHeight: 3500 })
  } as unknown as Page;
  const driver = {
    isExternal: false,
    targetIdOf: async () => 'fixture',
    driverCapture: async (target: string, params: Record<string, unknown>) => {
      assert.equal(target, 'fixture');
      assert.equal(params.captureBeyondViewport, true);
      assert.deepEqual(params.clip, { x: 0, y: 0, width: 730, height: 3500, scale: 1 });
      return Buffer.from('full').toString('base64');
    }
  };
  const result = await captureToolScreenshot(page, { type: 'png', fullPage: true, offscreen: false }, driver);
  assert.equal(result.bytes?.toString(), 'full');
  for (const reason of ['screen locked', 'window minimized']) {
    const fail = { ...driver, driverCapture: async () => { throw new Error(reason); } };
    await assert.rejects(captureToolScreenshot(page, { type: 'jpeg', fullPage: false, offscreen: true }, fail), { message: reason });
  }
});
