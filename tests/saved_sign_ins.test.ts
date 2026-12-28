import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { LoginPolicy } from '../src/core/login/Policy.js';
import { LoginVault, maskAccount, parseVault } from '../src/core/login/Vault.js';
import { sealedStorage, type Cipher } from '../src/core/login/vaultStorage.js';
import { fakeSecretStore } from './fixtures/secretStores.js';
import { removeDir } from './fixtures/removeDir.js';

const SITE = { profile: 'work', origin: 'https://shop.example' };
function folder(t: TestContext) { const root = mkdtempSync(join(tmpdir(), 'wm-signins-')); t.after(() => removeDir(root)); return root; }
function vaultIn(root: string, before?: Cipher, clock?: () => Date) {
  const { store, backend } = fakeSecretStore(root, join(root, '..', `${root.split(/[\\/]/).at(-1)}-keys`));
  return { file: join(root, 'waymark-login.bin'), store, backend, vault: new LoginVault(join(root, 'waymark-login.bin'), sealedStorage(store, before), clock) };
}

test('a saved sign-in is sealed, listed in part, and used by its profile and site alone', async t => {
  const root = folder(t), { vault, file } = vaultIn(root);
  await vault.save(SITE, { user: 'anna@shop.example', secret: 'invented-secret' });
  assert.equal(readFileSync(file).includes('invented-secret') || readFileSync(file).includes('anna@'), false);
  const [item] = await vault.list();
  assert.equal(item.account, 'an***@shop.example');
  assert.equal(JSON.stringify(item).includes('invented-secret'), false);
  assert.equal((await vault.usable(SITE))?.secret, 'invented-secret');
  for (const where of [{ ...SITE, profile: 'home' }, { ...SITE, origin: 'https://www.shop.example' }, { ...SITE, origin: 'https://shop.example:8443' }]) assert.equal(await vault.usable(where), undefined);
  assert.equal((await vaultIn(root).vault.usable(SITE))?.user, 'anna@shop.example', 'another process reads it too');
  await assert.rejects(vault.save({ ...SITE, origin: 'http://shop.example' }, { user: 'a', secret: 'b' }), 'only https');
});

test('the latest account of a site is used; refused and paused ones are not replaced by another', async t => {
  let now = Date.parse('2026-12-24T00:00:00Z');
  const { vault } = vaultIn(folder(t), undefined, () => new Date(now += 60_000));
  const { id: anna } = await vault.save(SITE, { user: 'anna', secret: 'one-secret' }), { id: ben } = await vault.save(SITE, { user: 'ben', secret: 'two-secret' });
  assert.equal((await vault.usable(SITE))?.id, ben);
  assert.equal((await vault.usable(SITE, ' ANNA '))?.id, anna, 'the page names one');
  assert.equal(await vault.usable(SITE, 'carl'), undefined);
  await vault.used(ben, 'Task', 'refused');
  assert.equal(await vault.usable(SITE), undefined, 'no other account is tried in its place');
  assert.deepEqual(await vault.save(SITE, { user: 'ben', secret: 'new-secret' }), { id: ben, result: 'updated' });
  assert.equal((await vault.usable(SITE))?.secret, 'new-secret');
  assert.deepEqual(await vault.save(SITE, { user: 'ben', secret: 'new-secret' }), { id: ben, result: 'known' });
  await vault.choose(anna);
  assert.equal((await vault.usable(SITE))?.id, anna);
  await vault.pause(anna, true);
  assert.equal(await vault.usable(SITE), undefined);
  await vault.remove(anna);
  assert.equal((await vault.usable(SITE))?.id, ben);
  await vault.forget('work');
  assert.deepEqual(await vault.list(), []);
  await assert.rejects(vault.remove(ben), /UNKNOWN/);
});

test('changes that come at once are all kept', async t => {
  const { vault } = vaultIn(folder(t));
  await Promise.all(Array.from({ length: 12 }, (_, n) => vault.save(SITE, { user: `user-${n}`, secret: `secret-${n}` })));
  assert.equal((await vault.list()).length, 12);
});

const OLD = JSON.stringify({ version: 1, groups: [
  { scope: { profile: 'work', partition: 'a'.repeat(64), origin: SITE.origin, path: '/login', action: `${SITE.origin}/session`, username: 'u', password: 'p' },
    accounts: [{ id: '3f1f6a0e-5b0c-4c6e-9a51-0d5c2f1f0a01', label: 'Mine', user: 'anna', secret: 'old-one' }, { id: '3f1f6a0e-5b0c-4c6e-9a51-0d5c2f1f0a02', label: 'Shop', user: 'ben', secret: 'old-two' }], selection: '3f1f6a0e-5b0c-4c6e-9a51-0d5c2f1f0a01' },
  { scope: { profile: 'work', origin: SITE.origin, path: '/other', action: `${SITE.origin}/other`, username: 'u', password: 'p' },
    accounts: [{ id: '3f1f6a0e-5b0c-4c6e-9a51-0d5c2f1f0a03', label: 'Mine', user: 'anna', secret: 'older-one' }] },
  { scope: { profile: 'default', origin: 'https://off.example', path: '/', action: 'https://off.example/', username: 'u', password: 'p' },
    accounts: [{ id: '3f1f6a0e-5b0c-4c6e-9a51-0d5c2f1f0a04', label: 'Off', user: 'cara', secret: 'old-three' }], selection: null }
] });

test('accounts of an older release survive: chosen stays chosen, switched off stays off', async t => {
  const { accounts } = parseVault(OLD);
  assert.deepEqual(accounts.map(({ user, secret, origin, paused }) => [user, secret, origin, paused ?? false]), [['anna', 'old-one', SITE.origin, false], ['ben', 'old-two', SITE.origin, false], ['cara', 'old-three', 'https://off.example', true]]);
  // Sealed by the shared store, and by Electron's safeStorage as up to 0.29.
  const root = folder(t), { vault, store, file } = vaultIn(root);
  store.write(file, 'login-vault', OLD);
  await vault.adopt();
  assert.equal((await vault.usable(SITE))?.secret, 'old-one');
  assert.equal(JSON.parse(store.read(file, 'login-vault')!).version, 2);
  const second = folder(t), cipher: Cipher = { isAsyncEncryptionAvailable: async () => true, getSelectedStorageBackend: () => 'gnome_libsecret', encryptStringAsync: async text => Buffer.from(text).reverse(), decryptStringAsync: async bytes => ({ result: Buffer.from(bytes).reverse().toString(), shouldReEncrypt: false }) };
  const other = vaultIn(second, cipher);
  mkdirSync(second, { recursive: true });
  writeFileSync(other.file, await cipher.encryptStringAsync(OLD));
  await other.vault.adopt();
  assert.equal((await other.vault.list()).length, 3);
  assert.equal(JSON.parse(other.store.read(other.file, 'login-vault')!).version, 2);
});

test('without a key store nothing is kept, and nothing is written in the clear', async t => {
  const root = folder(t), { vault, backend, file } = vaultIn(root);
  backend.refuse = 'locked';
  await assert.rejects(vault.save(SITE, { user: 'anna', secret: 'invented-secret' }), /UNAVAILABLE/);
  assert.equal(existsSync(file), false);
});

test('settings: automatic by default, an older file reads as automatic, a broken one as off', t => {
  const file = join(folder(t), 'waymark-login-policy.json'), policy = new LoginPolicy(file);
  assert.deepEqual(policy.settings(), { enabled: true, autoSave: true, approval: 'auto' });
  writeFileSync(file, '{"enabled":true,"autoSave":false}');
  assert.deepEqual(policy.settings(), { enabled: true, autoSave: false, approval: 'auto' });
  assert.equal(policy.settings({ approval: 'ask' }).approval, 'ask');
  assert.deepEqual(new LoginPolicy(file).settings(), { enabled: true, autoSave: false, approval: 'ask' });
  for (const bad of [{}, { approval: 'never' }, { enabled: 1 }, { other: true }, [], null]) assert.throws(() => policy.settings(bad));
  writeFileSync(file, 'not json');
  assert.equal(policy.settings().enabled, false);
});

test('an account is shown so that two can be told apart', () => {
  assert.deepEqual(['anna.fixture@example.test', 'bo@example.org', '10000000078', 'root', 'x', '', '张三丰'].map(maskAccount), ['ann***@example.test', 'b***@example.org', '100***78', 'ro***', 'x***', '', '张***']);
});
