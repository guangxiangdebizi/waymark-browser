import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import express from 'express';
import { hasLegacyElectronBrowsingData } from '../src/core/engineState.js';
import { LoginVault } from '../src/core/login/Vault.js';
import { cipherStorage, sealedStorage } from '../src/core/login/vaultStorage.js';
import type { AppConfig } from '../src/core/options.js';
import { ENCRYPTED_ARTIFACT_REGISTRY, ENGINE_COOKIES, SYNC_SECRETS } from '../src/core/secrets/artifacts.js';
import { SYNC_JAR_FILE } from '../src/core/syncPorts.js';
import { secretsOf, useSecretStore } from '../src/core/secrets/instance.js';
import { dpapiBackend, fileBackend, keychainBackend, libsecretBackend, type Run } from '../src/core/secrets/keyBackends.js';
import { recoverInterruptedRotation, rotateKeys, type RotationStep } from '../src/core/secrets/KeyRotation.js';
import { describeProtection, protectStoredSecrets } from '../src/core/secrets/protect.js';
import { keyId, newKey, seal, sealedBy, unseal } from '../src/core/secrets/SecretCipher.js';
import { SecretStore } from '../src/core/secrets/SecretStore.js';
import { saveSettings } from '../src/core/secrets/settingsSecrets.js';
import { loadConfig } from '../src/config.js';
import { readSnapshot, writeSnapshot } from '../src/browser/sessionSnapshot.js';
import { nodeCache } from '../src/browser/network/runtime.js';
import { attachSecretsApi } from '../src/http/secretsApi.js';
import { profileSettings } from '../src/profiles.js';
import { fakeKeyStore, fakeSecretStore, filesWith } from './fixtures/secretStores.js';
import { removeDir } from './fixtures/removeDir.js';

const unavailable = { code: 'SECRET_STORE_UNAVAILABLE' };
const SECRETS = { proxy: 'proxy-pass-91', rule: 'rule-pass-92', feed: 'sub-token-93', node: 'node-pass-94', cookie: 'cookie-value-95', vault: 'vault-pass-96' };
const FEED = `https://provider.example/sub?token=${SECRETS.feed}`;
const scope = { profile: 'default', origin: 'https://login.example.test', path: '/login', action: 'https://login.example.test/submit', username: 'user', password: 'pass' };
const NODES = JSON.stringify([{ name: 'N1', type: 'http', server: 'n1.example', port: 8080, password: SECRETS.node }]);
const snapshot = (value: string) => ({ savedAt: Date.now(), cookies: [{ name: 'sid', value, domain: 'shop.example', path: '/', secure: true, httpOnly: true, session: true }] });

/** Electron's safeStorage as an older version used it, with a key of its own. */
function safeStorage() {
  const key = randomBytes(32);
  return {
    isAsyncEncryptionAvailable: async () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
    async encryptStringAsync(value: string) { const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', key, iv); return Buffer.concat([iv, c.update(value), c.final(), c.getAuthTag()]); },
    async decryptStringAsync(bytes: Buffer) { const d = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12)); d.setAuthTag(bytes.subarray(-16)); return { result: Buffer.concat([d.update(bytes.subarray(12, -16)), d.final()]).toString(), shouldReEncrypt: false }; }
  };
}

/** An instance as version 0.29 left it: every secret but the login vault in plain text. */
async function instance(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'wm-secrets-'));
  const keys = mkdtempSync(join(tmpdir(), 'wm-secrets-os-'));
  t.after(() => { removeDir(root); removeDir(keys); });
  const data = join(root, 'data');
  const profile = join(data, 'profile');
  const folders = { default: profile, work: join(profile, 'profiles', 'work'), gone: join(profile, 'profiles', 'gone'), far: join(root, 'far', 'shop') };
  for (const folder of Object.values(folders)) mkdirSync(folder, { recursive: true });
  const defaults = JSON.parse(readFileSync('config/default.json', 'utf8'));
  writeFileSync(join(root, 'default.json'), JSON.stringify({ ...defaults, settingsFile: join(data, 'settings.json'), browser: { ...defaults.browser, userDataDir: profile } }));
  const settings = '\uFEFF' + `{
  "uiLanguage": "en",
  "proxy": { "default": "direct", "rules": [ { "match": "*.example.com",   "server": "http://bob:${SECRETS.rule}@proxy.example:8080" } ] },
  "profiles": {
    "work": { "proxy": "http://alice:${SECRETS.proxy}@proxy.example:3128", "label": "Work" },
    "shop": { "userDataDir": ${JSON.stringify(folders.far)} }
  },
  "network": { "subscriptions": ["${FEED}"] }
}
`;
  writeFileSync(join(data, 'settings.json'), settings);
  mkdirSync(join(data, 'network', 'run-old'), { recursive: true });
  writeFileSync(join(data, 'network', 'nodes.json'), NODES);
  writeFileSync(join(data, 'network', 'run-old', 'config.yaml'), NODES);
  for (const [name, folder] of Object.entries(folders)) writeFileSync(join(folder, 'waymark-session-cookies.json'), JSON.stringify(snapshot(`${SECRETS.cookie}-${name}`)));
  const before = safeStorage();
  const vaultFile = join(profile, 'waymark-login.bin');
  const original = JSON.stringify({ version: 1, groups: [{ scope, accounts: [{ id: '3f1f6a0e-5b0c-4c6e-9a51-0d5c2f1f0a01', label: 'Editorial', user: 'ada', secret: SECRETS.vault }] }] });
  assert.equal(await cipherStorage(before).write(vaultFile, original, () => !existsSync(vaultFile)), true);

  const open = () => {
    const { store, backend } = fakeSecretStore(data, keys);
    useSecretStore(store);
    const load = () => loadConfig('server', { defaults: join(root, 'default.json'), form: join(root, 'default.json'), local: join(root, 'none.json'), quiet: true });
    return { store, backend, load, vault: new LoginVault(vaultFile, sealedStorage(store, before)) };
  };
  /** Everything a start needs, read through the running code. */
  const readAll = async () => {
    const { store, load, vault } = open();
    const config = load();
    const work = profileSettings(config).profiles.get('work')!.proxy as { username?: string; password?: string };
    return {
      proxy: work.password, user: work.username, rule: (profileSettings(config).rules[0].server as { password?: string }).password, feed: config.network?.subscriptions[0],
      nodes: nodeCache(store, join(data, 'network')).read(),
      cookies: Object.entries(folders).map(([, folder]) => readSnapshot(store, folder)?.cookies[0].value),
      vault: (await vault.usable(scope))?.secret
    };
  };
  return { root, data, keys, folders, vaultFile, settings, open, readAll, config: join(data, 'settings.json') };
}
const EVERYTHING = {
  proxy: SECRETS.proxy, user: 'alice', rule: SECRETS.rule, feed: FEED, nodes: NODES,
  cookies: ['default', 'work', 'gone', 'far'].map(name => `${SECRETS.cookie}-${name}`), vault: SECRETS.vault
};
const needles = Object.values(SECRETS);
const start = async (box: Awaited<ReturnType<typeof instance>>) => {
  const { store, load, vault, backend } = box.open();
  const config = load();
  const protection = protectStoredSecrets(config);
  await vault.adopt();
  return { store, config, protection, vault, backend, load };
};

test('the first start seals every stored secret, loses none, and leaves no plain text in the data folder', async t => {
  const box = await instance(t);
  assert.ok(filesWith(box.data, needles).length >= 6, 'the fixture starts out readable');
  const { protection, store, load } = await start(box);
  assert.deepEqual(protection.plaintext, []);
  assert.equal(protection.problem, undefined);
  assert.equal(protection.sealed.length, 6, 'settings, nodes and four cookie snapshots');
  assert.deepEqual(filesWith(box.root, needles), []);
  assert.deepEqual(await box.readAll(), EVERYTHING);
  const text = readFileSync(box.config, 'utf8');
  assert.equal(text.replace(/\{secret:[a-z]+-[0-9a-f]{16}\}/g, '*'), box.settings.replace(`bob:${SECRETS.rule}`, '*').replace(`alice:${SECRETS.proxy}`, '*').replace(FEED, '*'), 'the rest of the settings file stays as written');
  if (process.platform !== 'win32') for (const file of [store.ringFile, join(box.data, 'secrets', 'settings.enc'), join(box.data, 'network', 'nodes.enc')]) assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual({ ...store.health(), keyId: undefined }, { state: 'ready', backend: 'os-libsecret', keyId: undefined, sealedFiles: 7 });
  // The next start has nothing to do, and a password typed into the file is sealed by the one after.
  const again = readFileSync(join(box.data, 'secrets', 'settings.enc'));
  assert.deepEqual(protectStoredSecrets(load()).sealed, []);
  assert.deepEqual(readFileSync(join(box.data, 'secrets', 'settings.enc')), again);
  writeFileSync(box.config, text.replace('"uiLanguage": "en"', '"uiLanguage": "en", "extra": 1').replace('"default": "direct"', '"default": "http://carol:typed-pass-97@late.example:1"'));
  assert.deepEqual(protectStoredSecrets(load()).sealed, [box.config]);
  assert.deepEqual(filesWith(box.root, ['typed-pass-97']), []);
  assert.equal(load().proxy?.default, 'http://carol:typed-pass-97@late.example:1');
});

test('an empty cookie snapshot is not turned into evidence of an older session', async t => {
  const box = await instance(t);
  writeFileSync(join(box.folders.work, 'waymark-session-cookies.json'), JSON.stringify({ savedAt: 1, cookies: [] }));
  const { store } = await start(box);
  assert.equal(hasLegacyElectronBrowsingData(box.folders.work), false);
  assert.equal(hasLegacyElectronBrowsingData(box.folders.default), true, 'a sealed snapshot counts like the plain one did (#90)');
  writeSnapshot(store, box.folders.default, { savedAt: 2, cookies: [] });
  assert.equal(existsSync(join(box.folders.default, 'waymark-session-cookies.enc')), false);
  assert.equal(hasLegacyElectronBrowsingData(box.folders.default), false);
});

test('a missing key with sealed files stops the start and overwrites nothing', async t => {
  for (const lose of ['key', 'ring', 'broken ring'] as const) {
    const box = await instance(t);
    await start(box);
    const sealed = new Map(filesWith(box.root, ['wmenc:v1:']).map(path => [path, readFileSync(path)]));
    assert.equal(sealed.size, 7);
    if (lose === 'key') for (const id of readdirSync(box.keys)) rmSync(join(box.keys, id));
    if (lose === 'ring') rmSync(join(box.data, 'secrets', 'keyring.json'));
    if (lose === 'broken ring') writeFileSync(join(box.data, 'secrets', 'keyring.json'), '{');
    const { store, load, backend, vault } = box.open();
    store.sealedFiles = () => [...sealed.keys()].map(path => ({ path, kind: 'pool-nodes' }));
    assert.throws(load, unavailable, `${lose}: settings that need the key are not guessed`);
    // Without references in the settings, the other sealed files alone stop the start as well.
    writeFileSync(box.config, '{}');
    assert.throws(() => protectStoredSecrets(load()), unavailable, lose);
    assert.throws(() => nodeCache(store, join(box.data, 'network')).write('[]'), unavailable, lose);
    assert.throws(() => writeSnapshot(store, box.folders.default, snapshot('new')), unavailable, lose);
    assert.equal(await vault.available(), false);
    await assert.rejects(vault.save(scope, { user: 'eve', secret: 'x' }));
    for (const [path, content] of sealed) assert.deepEqual(readFileSync(path), content, `${lose}: ${path}`);
    assert.equal(backend.ids().length, lose === 'key' ? 0 : 1, 'no new key was made');
  }
});

test('a key store that fails to keep the key: an error, nothing half done, no key and no new plain text on disk', async t => {
  const box = await instance(t);
  const { store, backend, load } = box.open();
  backend.refuse = 'the keyring is read-only';
  const before = readFileSync(box.config);
  const protection = protectStoredSecrets(load());
  assert.match(protection.problem ?? '', /os-libsecret did not keep a new key: the keyring is read-only/);
  assert.match(describeProtection(protection).join('\n'), /plain text: .*settings\.json/);
  assert.equal(existsSync(store.ringFile), false);
  assert.deepEqual(backend.ids(), []);
  assert.deepEqual(readFileSync(box.config), before, 'the settings were not touched');
  assert.deepEqual(filesWith(box.data, ['wmenc:']), []);
  assert.equal(store.health().state, 'unavailable');
  assert.ok(store.health().plaintext?.includes(box.config));
  assert.throws(() => writeSnapshot(store, box.folders.work, snapshot('never-on-disk')), unavailable);
  assert.deepEqual(filesWith(box.root, ['never-on-disk']), []);
  // The old plain copies are still used, so nothing is lost until the key store works again.
  assert.equal(readSnapshot(store, box.folders.work)?.cookies[0].value, `${SECRETS.cookie}-work`);
  backend.refuse = undefined;
  assert.deepEqual(protectStoredSecrets(load()).plaintext, []);
  assert.deepEqual((await box.readAll()).cookies, EVERYTHING.cookies);
});

test('#337 a computer that keeps no key now: what Windows said, that nothing was saved, and the two ways out', t => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-secrets-'));
  t.after(() => removeDir(dir));
  const frame = '\r\nAt line:1 char:72\r\n+ ... $scope,\'CurrentUser\')\r\n    + CategoryInfo          : NotSpecified: (:) [], ParentContainsErrorRecordException\r\n    + FullyQualifiedErrorId : CryptographicException';
  for (const [stderr, said] of [
    [`Exception calling "Protect" with "3" argument(s): "The computer must be trusted for delegation.\r\n"${frame}`, 'The computer must be trusted for delegation.'],
    [`使用“3”个参数调用“Protect”时发生异常:“参数错误。\r\n”${frame.replace('At line:1 char:72', '所在位置 行:1 字符: 72')}`, '参数错误。']
  ]) {
    const store = new SecretStore(join(dir, 'secrets'), { backends: [dpapiBackend(() => ({ status: 1, stdout: '', stderr }), 'win32')], preferred: () => undefined });
    assert.throws(() => store.write(join(dir, 'a.enc'), 'settings', 'x'), (error: { code: string; message: string }) => {
      assert.equal(error.code, 'SECRET_STORE_UNAVAILABLE');
      assert.ok(error.message.startsWith(`The key store os-dpapi did not keep a new key: DPAPI: ${said} Nothing was saved. `), error.message);
      assert.match(error.message, /restart Waymark\. Where nobody signs in, set WAYMARK_KEY_BACKEND=file/);
      assert.doesNotMatch(error.message, /FullyQualified|Stored passwords stay/);
      return true;
    });
    assert.match(store.health().error!, new RegExp(said));
  }
});

test('a key store that does not open the key is asked once, not at every change of a cookie; whoever waits for it asks again', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-secrets-')), data = join(dir, 'data'), file = join(data, 'a.enc');
  t.after(() => removeDir(dir));
  fakeSecretStore(data, join(dir, 'os')).store.write(file, 'login-vault', 'v');
  const { backend, store } = fakeSecretStore(data, join(dir, 'os')), load = backend.load.bind(backend);
  let asked = 0, locked = true;
  backend.load = id => { asked++; if (locked) throw new Error('the keyring is locked'); return load(id); };
  for (let look = 0; look < 5; look++) assert.equal(store.usable(), false);
  for (let write = 0; write < 5; write++) assert.throws(() => store.write(join(data, 'b.enc'), 'session-cookies', 'v'), /the keyring is locked/);
  assert.deepEqual([asked, store.health().state], [1, 'unavailable']);
  const vault = sealedStorage(store);
  await assert.rejects(vault.ready());
  locked = false;
  assert.equal(store.usable(), false, 'left alone for a while');
  await vault.ready();
  assert.deepEqual([asked, store.usable(), store.read(file, 'login-vault'), store.health().state], [3, true, 'v', 'ready'], 'the person has opened it');
  const after = fakeSecretStore(data, join(dir, 'os'));
  after.backend.load = () => { throw new Error('no answer'); };
  assert.equal(after.store.usable(), false);
  after.backend.load = load;
  after.store.retry();
  assert.equal(after.store.usable(), true, 'a start and a rotation ask again');
});

test('a key store that answers with another key is not believed', t => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-secrets-'));
  t.after(() => removeDir(dir));
  const liar = { ...fakeKeyStore(join(dir, 'os')), load: () => newKey() };
  const store = new SecretStore(join(dir, 'data', 'secrets'), { backends: [liar], preferred: () => undefined });
  assert.throws(() => store.write(join(dir, 'data', 'x.enc'), 'settings', 'value'), /could not be read back/);
  assert.deepEqual(liar.ids(), []);
  assert.equal(existsSync(join(dir, 'data', 'x.enc')), false);
});

test('a plain key file is used only when asked for, is private, and health says so', t => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-secrets-'));
  t.after(() => removeDir(dir));
  const root = join(dir, 'secrets');
  const none = { ...fakeKeyStore(join(dir, 'os')), unusable: () => 'no keyring' };
  let wanted: string | undefined;
  const store = new SecretStore(root, { backends: [none, fileBackend(root)], preferred: () => wanted });
  assert.throws(() => store.write(join(dir, 'a.enc'), 'settings', 'v'), /no usable key store \(os-libsecret: no keyring\)/);
  assert.deepEqual(readdirSync(root), []);
  let asked = 0;
  none.unusable = () => { asked++; return 'no keyring'; };
  for (let write = 0; write < 5; write++) assert.throws(() => store.write(join(dir, 'a.enc'), 'settings', 'v'), /no keyring/);
  assert.equal(asked, 0, 'a cookie change does not start a process each time to ask again');
  wanted = 'keyfile';
  assert.throws(() => store.write(join(dir, 'a.enc'), 'settings', 'v'), /WAYMARK_KEY_BACKEND=keyfile is unknown/);
  wanted = 'file';
  store.write(join(dir, 'a.enc'), 'settings', 'v');
  assert.equal(store.read(join(dir, 'a.enc'), 'settings'), 'v');
  const { backend, weak, state, keyId: id } = store.health();
  assert.deepEqual({ backend, weak, state }, { backend: 'file', weak: true, state: 'ready' });
  if (process.platform !== 'win32') assert.equal(statSync(join(root, `${id}.key`)).mode & 0o777, 0o600);
  // A key store that has come back takes over with the next rotation, and the key file goes.
  wanted = undefined;
  none.unusable = () => undefined as never;
  rotateKeys(store);
  assert.equal(store.health().backend, 'os-libsecret');
  assert.deepEqual(readdirSync(root).filter(name => name.endsWith('.key')), []);
  assert.equal(store.read(join(dir, 'a.enc'), 'settings'), 'v');
});

test('sealed values are bound to their kind and notice every change', () => {
  const key = newKey();
  const sealed = seal(key, 'pool-nodes', 'töken');
  assert.equal(unseal(key, 'pool-nodes', sealed), 'töken');
  assert.notEqual(seal(key, 'pool-nodes', 'töken'), sealed);
  assert.equal(sealedBy(sealed), keyId(key));
  assert.throws(() => unseal(key, 'settings', sealed), unavailable);
  assert.throws(() => unseal(newKey(), 'pool-nodes', sealed), unavailable);
  const last = sealed.slice(0, -2) + (sealed.at(-2) === 'A' ? 'B' : 'A') + sealed.at(-1);
  assert.throws(() => unseal(key, 'pool-nodes', last), unavailable);
});

test('a key change reaches every sealed file and drops the old key', async t => {
  const box = await instance(t);
  const { store, backend } = await start(box);
  const [old] = backend.ids();
  const other = fakeSecretStore(box.data, box.keys).store;
  assert.equal(readSnapshot(other, box.folders.far)?.cookies.length, 1, 'a second process knows the old key');
  const engine = join(box.folders.work, ENGINE_COOKIES);
  store.write(engine, 'session-cookies', JSON.stringify(snapshot('engine')));
  // The passphrases of synced profiles, and cookies on their way into a browser (#123).
  const passphrases = join(box.data, 'secrets', SYNC_SECRETS), jar = join(box.folders.work, SYNC_JAR_FILE);
  store.write(passphrases, 'sync', 'correct horse battery');
  store.write(jar, 'session-cookies', '[]');
  const seen: RotationStep[] = [];
  const result = rotateKeys(store, step => seen.push(step));
  assert.deepEqual([...new Set(seen)], ['backup', 'pending', ...new Set(ENCRYPTED_ARTIFACT_REGISTRY.map(({ kind }) => `sealed:${kind}` as const)), 'promoted'].sort((a, b) => seen.indexOf(a as RotationStep) - seen.indexOf(b as RotationStep)));
  assert.equal(result.files, 10);
  for (const file of [engine, passphrases, jar]) assert.equal(sealedBy(readFileSync(file, 'utf8')), result.keyId);
  assert.equal(store.read(passphrases, 'sync'), 'correct horse battery');
  assert.deepEqual(JSON.parse(store.read(engine, 'session-cookies')!).cookies, snapshot('engine').cookies);
  assert.deepEqual(backend.ids(), [result.keyId]);
  assert.notEqual(result.keyId, old);
  assert.deepEqual(filesWith(box.data, [old]), [], 'nothing sealed with the old key is left, copies included');
  assert.deepEqual(await box.readAll(), EVERYTHING);
  writeSnapshot(other, box.folders.work, snapshot('written-later'));
  assert.equal(sealedBy(readFileSync(join(box.folders.work, 'waymark-session-cookies.enc'), 'utf8')), result.keyId, 'the second process notices the new key before it writes');
});

test('a key change that crashes at any step is finished at the next start: all four kinds open with the new key only', async t => {
  const steps: RotationStep[] = ['backup', 'pending', 'sealed:settings', 'sealed:pool-nodes', 'sealed:session-cookies', 'sealed:login-vault', 'promoted'];
  await Promise.all(steps.map(async step => {
    const box = await instance(t);
    const { backend } = await start(box);
    const [old] = backend.ids();
    const fixture = resolve('tests/fixtures/rotate_crash.ts');
    const child = spawn(process.execPath, ['--import', pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href, fixture, box.keys, step], { cwd: box.root, stdio: ['ignore', 'ignore', 'pipe'] });
    let errors = '';
    child.stderr.on('data', chunk => { errors += chunk; });
    const signal = await new Promise(done => child.once('exit', (_code, name) => done(name)));
    assert.ok(signal === 'SIGKILL' || process.platform === 'win32', `${step}: ${errors}`);
    const { protection, store } = await start(box);
    const [current, ...rest] = backend.ids();
    assert.deepEqual(rest, [], `${step}: one key is left`);
    assert.equal(protection.recovered, step === 'backup' || step === 'promoted' ? 'none' : 'finished', step);
    assert.equal(current === old, step === 'backup', step);
    assert.equal(store.health().keyId, current);
    if (step !== 'backup') assert.deepEqual(filesWith(box.data, [old]), [], step);
    assert.equal(existsSync(join(box.data, 'secrets', 'rotation')), false);
    assert.deepEqual(await box.readAll(), EVERYTHING, step);
    assert.deepEqual(filesWith(box.root, needles), [], step);
  }));
});

test('a key change that fails is taken back at once', async t => {
  const box = await instance(t);
  const { store, backend } = await start(box);
  const before = new Map(filesWith(box.data, ['wmenc:v1:']).map(path => [path, readFileSync(path)]));
  const [old] = backend.ids();
  for (const failAt of ['pending', 'sealed:session-cookies'] as const) {
    assert.throws(() => rotateKeys(store, step => { if (step === failAt) throw new Error('disk full'); }), /disk full/);
    assert.deepEqual(backend.ids(), [old]);
    for (const [path, content] of before) assert.deepEqual(readFileSync(path), content);
    assert.equal(recoverInterruptedRotation(store), 'none');
  }
  backend.refuse = 'locked';
  assert.throws(() => rotateKeys(store), unavailable);
  assert.deepEqual(await box.readAll(), EVERYTHING);
  // The pending key was noted, and then its key store lost it: the old key still opens everything.
  backend.refuse = undefined;
  const ring = JSON.parse(readFileSync(store.ringFile, 'utf8'));
  writeFileSync(store.ringFile, JSON.stringify({ ...ring, pending: 'f'.repeat(16), keys: { ...ring.keys, ['f'.repeat(16)]: ring.keys[old] } }));
  assert.equal((await start(box)).protection.recovered, 'taken-back');
  assert.deepEqual(await box.readAll(), EVERYTHING);
});

test('files on an absent disk keep the old key alive until they are reached', async t => {
  const box = await instance(t);
  const { store, backend } = await start(box);
  const [old] = backend.ids();
  const away = join(box.root, 'unplugged');
  const { atomicRenameSync } = await import('../src/core/atomicWrite.js');
  atomicRenameSync(join(box.root, 'far'), away);
  const result = rotateKeys(store);
  assert.deepEqual(result.unreachable, [join(box.folders.far, 'waymark-session-cookies.enc')]);
  assert.deepEqual(backend.ids().sort(), [old, result.keyId].sort());
  atomicRenameSync(away, join(box.root, 'far'));
  assert.deepEqual(await box.readAll(), EVERYTHING);
  assert.deepEqual(rotateKeys(store).unreachable, []);
  assert.equal(backend.ids().length, 1);
  assert.deepEqual(await box.readAll(), EVERYTHING);
});

test('changing other settings does not write a proxy password back', async t => {
  const box = await instance(t);
  const { store, config, backend, load } = await start(box);
  // What the profile API does: it merges the change into the running settings, which hold the password.
  const next = { proxy: config.proxy, profiles: { ...config.profiles, work: { ...config.profiles?.work, label: 'Renamed' } }, network: config.network };
  assert.ok(JSON.stringify(next).includes(SECRETS.proxy));
  saveSettings(store, box.config, next);
  assert.deepEqual(filesWith(box.root, needles), []);
  assert.equal(load().profiles?.work.label, 'Renamed');
  assert.deepEqual((await box.readAll()).proxy, SECRETS.proxy);
  // Without a key store an unrelated change is still saved; a new password is refused.
  removeDir(join(box.data, 'secrets'));
  for (const id of backend.ids()) backend.remove(id);
  backend.refuse = 'locked';
  const plain = { profiles: { work: { proxy: `http://alice:${SECRETS.proxy}@proxy.example:3128` } } } as Partial<AppConfig>;
  writeFileSync(box.config, JSON.stringify(plain));
  saveSettings(store, box.config, { ...plain, uiLanguage: 'de' });
  assert.equal(JSON.parse(readFileSync(box.config, 'utf8')).uiLanguage, 'de');
  assert.throws(() => saveSettings(store, box.config, { profiles: { work: { proxy: 'http://alice:brand-new@proxy.example:3128' } } }), unavailable);
  assert.deepEqual(filesWith(box.root, ['brand-new']), []);
});

test('a reference without its value names the setting and stops', async t => {
  const box = await instance(t);
  const { load } = box.open();
  writeFileSync(box.config, JSON.stringify({ profiles: { work: { proxy: `http://{secret:login-${'0'.repeat(16)}}@proxy.example:1` } } }));
  assert.throws(load, (error: Error & { data?: { setting?: string } }) => /profiles\.work\.proxy refers to the stored secret/.test(error.message) && error.data?.setting === 'profiles.work.proxy');
});

test('key store commands never carry the key in their arguments, and "not found" is told from "cannot say"', () => {
  const key = newKey();
  const forms = [key.toString('hex'), key.toString('base64')];
  const calls: Array<{ args: string[]; input: string }> = [];
  let reply = { status: 0 as number | null, stdout: '', stderr: '' };
  const exec: Run = (_file, args, input) => { calls.push({ args, input }); return reply; };
  const id = keyId(key);
  reply.stdout = 'd3JhcHBlZA==';
  const dpapi = dpapiBackend(exec, 'win32');
  assert.equal(dpapi.store(id, key), 'd3JhcHBlZA==');
  assert.match(calls.at(-1)!.args.join(' '), /ProtectedData\]::Protect\(\$data,\$scope,'CurrentUser'\)/);
  reply.stdout = key.toString('base64');
  assert.deepEqual(dpapi.load(id, 'd3JhcHBlZA=='), key);
  for (const backend of [keychainBackend(exec, 'darwin'), libsecretBackend(exec, 'linux')]) {
    reply = { status: 0, stdout: '', stderr: '' };
    assert.equal(backend.store(id, key), undefined);
    reply.stdout = `${key.toString('hex')}\n`;
    assert.deepEqual(backend.load(id), key);
    reply = { status: backend.name === 'os-keychain' ? 44 : 1, stdout: '', stderr: '' };
    assert.equal(backend.load(id), undefined);
    reply = { status: 1, stdout: '', stderr: 'Cannot autolaunch D-Bus without X11 $DISPLAY' };
    assert.throws(() => backend.load(id), /D-Bus/);
  }
  assert.ok(calls.filter(({ input }) => forms.some(form => input.includes(form))).length >= 3, 'the key travels over stdin');
  for (const { args } of calls) assert.ok(!forms.some(form => args.join('\0').includes(form)));
  assert.equal(dpapiBackend(exec, 'linux').unusable(), 'only on Windows');
  assert.match(libsecretBackend(exec, 'linux').unusable() ?? '', /D-Bus/);
});

test('only the CLI may change the key over HTTP; answers and ledger name no secret', async t => {
  const box = await instance(t);
  const { config, backend } = await start(box);
  const [old] = backend.ids();
  const app = express().use(express.json());
  const records: unknown[] = [];
  attachSecretsApi(app, config, { record: (event: unknown) => { records.push(event); } } as never);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/secrets`;
  const local = { 'X-Waymark-Local-Settings': '1' };
  for (const headers of [{}, { ...local, origin: 'http://127.0.0.1' }, { ...local, referer: 'http://page.example/' }] as Array<Record<string, string>>) {
    assert.equal((await fetch(`${url}/rotate`, { method: 'POST', headers })).status, 403);
  }
  assert.deepEqual(backend.ids(), [old]);
  const answer = await (await fetch(`${url}/rotate`, { method: 'POST', headers: local })).text();
  assert.equal(JSON.parse(answer).files, 7);
  assert.notDeepEqual(backend.ids(), [old]);
  const state = await (await fetch(url)).text();
  for (const secret of [...needles, readFileSync(join(box.keys, backend.ids()[0])).toString('hex')]) assert.ok(!(answer + state + JSON.stringify(records)).includes(secret));
  assert.deepEqual(await box.readAll(), EVERYTHING);
});

test('the real Secret Service keeps, returns and removes a key', { skip: !process.env.WAYMARK_TEST_KEYRING }, () => {
  const backend = libsecretBackend();
  assert.equal(backend.unusable(), undefined);
  const key = newKey();
  const id = keyId(key);
  assert.equal(backend.load(id), undefined);
  backend.store(id, key);
  assert.deepEqual(backend.load(id), key);
  backend.remove(id);
  assert.equal(backend.load(id), undefined);
});

test('the store of an instance is beside its settings file and touches nothing until it is used', t => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-secrets-'));
  t.after(() => removeDir(dir));
  const store = secretsOf({ settingsFile: join(dir, 'settings.json') });
  assert.equal(store.root, join(dir, 'secrets'));
  assert.deepEqual(store.health(), { state: 'unused', sealedFiles: 0 });
  assert.deepEqual(readdirSync(dir), []);
});
