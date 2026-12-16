import assert from 'node:assert/strict';
import test from 'node:test';
import { chromiumUserAgent } from '../src/app/userAgent.js';

test('desktop UA retains the native Chromium product and platform only', () => {
  const chrome = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.1.2 Safari/537.36';
  const electron = chrome.replace(' Safari', ' Electron/45.3.0 packaged-app/0.9.0 Safari');
  assert.equal(chromiumUserAgent(electron), chrome);
  assert.equal(chromiumUserAgent(chrome + ' Electron/45.3.0'), chrome);
  assert.equal(chromiumUserAgent(chrome), chrome);
  assert.equal(chromiumUserAgent(chrome.replace('147.0.1.2', '147.0.0.0'), '147.0.1.2'), chrome);
  assert.equal(chromiumUserAgent('Other product'), 'Other product');
});
