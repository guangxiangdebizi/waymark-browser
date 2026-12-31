import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { CookieAuthService } from '../src/browser/auth/CookieAuthService.js';
import { loadConfig } from '../src/config.js';
import { removeDir } from './fixtures/removeDir.js';

test('#510: cookies come from a browser nearby; an address on the internet is refused before anybody hears from this computer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-exits-')), asked: string[] = [];
  const away = mock.method(globalThis, 'fetch', async (address: string | URL | Request) => { asked.push(String(address)); throw new Error('nobody there'); });
  const base = loadConfig('server', { quiet: true }), jar = { cookies: async () => [], addCookies: async () => undefined };
  const service = new CookieAuthService({
    config: { ...base, audit: { ...base.audit, directory: dir } }, audit: { record: () => undefined }, jarFor: async () => jar, privilegedHook: async () => undefined,
    ops: { launch: async () => undefined }, helperPages: new WeakSet()
  } as never);
  try {
    for (const fromCdp of ['http://shop.example', 'https://shop.example:9222/', 'wss://shop.example/devtools/browser/1', 'http://203.0.113.7:9222', 'http://[2001:4860::1]:9222']) {
      await assert.rejects(service.cookies('import', { fromCdp }), (error: { data?: { reason?: string }; message: string }) => error.data?.reason === 'devtools-far' && error.message.includes('ssh -L'), fromCdp);
    }
    await assert.rejects(service.cookies('import', { fromCdp: 'nonsense' }), /such as http:\/\/127\.0\.0\.1:9222/);
    assert.deepEqual(asked, []);
    for (const fromCdp of ['http://127.0.0.1:9222', 'http://[::1]:9222', 'http://localhost:9222', 'http://192.168.1.20:9222', 'http://studio.local:9222']) await assert.rejects(service.cookies('import', { fromCdp }), /nobody there/, fromCdp);
    assert.equal(asked.length, 5);
  } finally { away.mock.restore(); removeDir(dir); }
});
