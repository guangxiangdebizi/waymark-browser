import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import express from 'express';
import { scanSource, scanTree } from '../scripts/check-arch-gates.mjs';
import { SQLITE_STORES } from '../scripts/state-gates.mjs';
import { secretsOf, useSecretStore } from '../src/core/secrets/instance.js';
import { revealSettings } from '../src/core/secrets/settingsSecrets.js';
import { attachSafetyApi } from '../src/http/safetyApi.js';
import type { AppConfig } from '../src/types.js';
import { fakeSecretStore } from './fixtures/secretStores.js';
import { removeDir } from './fixtures/removeDir.js';

const rules = (path: string, code: string) => scanSource(path, code).map(({ rule, line, message }) => ({ rule, line, message }));

test('#117 no-plaintext-secret-write: a settings file is written only through src/core/secrets, and the gate names where', () => {
  const direct = rules('src/http/newApi.ts', "import { atomicWriteFileSync } from '../core/atomicWrite.js';\nconst path = fromRoot(config.settingsFile);\natomicWriteFileSync(path, JSON.stringify(current));");
  assert.deepEqual(direct.map(({ rule, line }) => [rule, line]), [['no-plaintext-secret-write', 3]]);
  assert.match(direct[0].message, /atomicWriteFileSync\(path\).*saveSettings \(src\/core\/secrets\/settingsSecrets\.ts\)/);
  assert.equal(rules('src/x.ts', "writeFileSync(join(dir, 'electron-settings.json'), text);")[0]?.rule, 'no-plaintext-secret-write');
  assert.deepEqual(rules('src/core/secrets/settingsSecrets.ts', 'atomicWriteFileSync(file, JSON.stringify(copy));'), []);
  assert.deepEqual(rules('src/x.ts', "atomicWriteFileSync(join(dir, 'tabs.json'), text);"), [], 'other files are not settings');
});

test('#117 no-raw-sqlite-outside-stores: SQLite is opened by the listed stores only; types may be imported anywhere', () => {
  assert.deepEqual(rules('src/http/notes.ts', "import { DatabaseSync } from 'node:sqlite';\nconst db = new DatabaseSync(file);").map(({ rule, line }) => [rule, line]), [['no-raw-sqlite-outside-stores', 1]]);
  assert.equal(rules('src/x.ts', "const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');")[0]?.rule, 'no-raw-sqlite-outside-stores');
  assert.equal(rules('src/x.ts', "const m = await import('node:sqlite');")[0]?.rule, 'no-raw-sqlite-outside-stores');
  assert.deepEqual(rules('src/x.ts', "import type { DatabaseSync } from 'node:sqlite';"), []);
  assert.deepEqual(rules('src/x.ts', "import { type DatabaseSync } from 'node:sqlite';"), []);
  assert.deepEqual(rules('src/core/profileStore.ts', "import { DatabaseSync } from 'node:sqlite';"), []);
  for (const path of Object.keys(SQLITE_STORES)) assert.ok(readFileSync(path, 'utf8').includes('node:sqlite'), `${path} is listed but opens no database: take it off SQLITE_STORES`);
});

test('#117 the source passes both gates', () => {
  assert.deepEqual(scanTree('src').filter(item => /secret|sqlite/.test(item.rule)), []);
});

test('#117 saving the safety settings seals a proxy login that was typed into the settings file by hand', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wm-117-'));
  t.after(() => removeDir(root));
  const data = join(root, 'data'), settingsFile = join(data, 'settings.json');
  mkdirSync(data, { recursive: true });
  useSecretStore(fakeSecretStore(data, join(root, 'os-keys')).store);
  writeFileSync(settingsFile, JSON.stringify({ profiles: { shop: { proxy: 'http://ann:hunter22@proxy.test:8080' } } }));
  const app = express();
  app.use(express.json());
  const config = { settingsFile, safety: {} } as unknown as AppConfig;
  attachSafetyApi(app, { config, runtime: { setSafetyConfig: () => undefined, safetyStatus: () => undefined, audit: { record: () => undefined } } as never });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise(resolve => server.once('listening', resolve));
  const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/safety`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'review' }) });
  assert.equal(response.status, 200, await response.text());
  const written = readFileSync(settingsFile, 'utf8');
  assert.equal(written.includes('hunter22'), false, 'the password stayed in the settings file');
  const settings = JSON.parse(written);
  assert.equal(settings.safety.mode, 'review');
  assert.equal(revealSettings(() => secretsOf(config), settings, settingsFile).profiles.shop.proxy, 'http://ann:hunter22@proxy.test:8080');
});
