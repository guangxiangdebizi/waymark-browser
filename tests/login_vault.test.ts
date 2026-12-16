import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { LoginVault, type LoginScope, type LoginSecret } from '../src/core/login/Vault.js';

const scope: LoginScope = {
  profile: 'default', origin: 'https://login.example.test', path: '/login',
  action: 'https://login.example.test/submit', username: 'identifier', password: 'passwd'
};

const sample = (): LoginSecret => ({ user: randomUUID() + '@example.test', secret: randomUUID() });

// No dependency on any user's OS key store. Match Electron 45's async interface.
function testCipher() {
  const key = randomBytes(32);
  return {
    enabled: true, backend: 'gnome_libsecret', rotate: false, fail: false,
    async isAsyncEncryptionAvailable() { return this.enabled; },
    getSelectedStorageBackend() { return this.backend; },
    async encryptStringAsync(value: string) {
      if (this.fail) throw new Error(value);
      const iv = randomBytes(12), encrypt = createCipheriv('aes-256-gcm', key, iv);
      return Buffer.concat([iv, encrypt.update(value), encrypt.final(), encrypt.getAuthTag()]);
    },
    async decryptStringAsync(bytes: Buffer) {
      const decrypt = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      decrypt.setAuthTag(bytes.subarray(-16));
      const result = Buffer.concat([decrypt.update(bytes.subarray(12, -16)), decrypt.final()]).toString();
      return { result, shouldReEncrypt: this.rotate };
    }
  };
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-vault-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'accounts.bin'), cipher = testCipher();
  return { dir, file, cipher, vault: new LoginVault(file, cipher) };
}

test('vault: no data at rest before save; one sealed file; only aliases and opaque IDs on list', async t => {
  const { dir, file, cipher, vault } = fixture(t);
  const value = sample();
  assert.equal(await vault.available(), true);
  assert.deepEqual(await vault.list(scope), []);
  await vault.validate(scope, 'Editorial', value);
  assert.equal(existsSync(file), false);
  const id = await vault.save(scope, 'Editorial', value);
  assert.deepEqual(readdirSync(dir), ['accounts.bin']);
  const bytes = readFileSync(file);
  for (const needle of [id, value.user, value.secret, scope.origin, 'Editorial']) assert.equal(bytes.includes(needle), false);
  const reopened = new LoginVault(file, cipher);
  assert.equal(await reopened.replacesPassword(scope, value), false);
  assert.equal(await reopened.replacesPassword(scope, { ...value, secret: randomUUID() }), true);
  assert.equal(await reopened.replacesPassword(scope, sample()), false);
  assert.deepEqual(await reopened.list(scope), [{ id, label: 'Editorial', selected: true }]);
  assert.equal(await reopened.selected(scope), id);
  assert.equal(await reopened.use(scope, id, entry => entry.user === value.user && entry.secret === value.secret), true);
  cipher.rotate = true;
  await reopened.validate(scope, 'Updated', value);
  assert.equal(readFileSync(file).equals(bytes), true);
  assert.equal(await reopened.selected(scope), id);
  assert.equal(readFileSync(file).equals(bytes), false);
});

test('vault: exact profile, storage partition, origin, path, endpoint and fields only', async t => {
  const { vault } = fixture(t);
  const bound = { ...scope, partition: 'a'.repeat(64) };
  const id = await vault.save(bound, 'Team', sample());
  const other = 'https://sub.login.example.test';
  for (const change of [
    { profile: 'second' }, { partition: undefined }, { partition: 'b'.repeat(64) },
    { origin: other, action: other + '/submit' }, { path: '/another' },
    { action: scope.origin + '/other' }, { username: 'email' }, { password: 'current' }
  ]) {
    const alternate = { ...bound, ...change };
    assert.deepEqual(await vault.list(alternate), []);
    assert.equal(await vault.selected(alternate), undefined);
    await assert.rejects(vault.select(alternate, id), /LOGIN_VAULT_INVALID/);
    await assert.rejects(vault.remove(alternate, id), /LOGIN_VAULT_INVALID/);
    await assert.rejects(vault.use(alternate, id, () => assert.fail()), /LOGIN_VAULT_NOT_SELECTED/);
  }
  for (const change of [
    { profile: '' }, { partition: 'x' }, { origin: 'http://login.example.test', action: 'http://login.example.test/submit' },
    { action: other + '/submit' }, { path: '/page?q=1' }, { path: '//login.example.test' },
    { action: scope.action + '#fragment' }, { action: scope.action + '?' },
    { action: 'https://user@login.example.test/submit' }, { username: scope.password }, { password: '' }
  ]) await assert.rejects(vault.save({ ...bound, ...change }, 'Bad', sample()), /LOGIN_VAULT_INVALID/);
  assert.equal(await vault.selected(bound), id);
});

test('vault: multiple accounts never guess, explicit selection sticks, disabling and removals fail closed', async t => {
  const { file, cipher, vault } = fixture(t);
  const first = sample(), second = sample();
  const a = await vault.save(scope, 'One', first), b = await vault.save(scope, 'Two', second);
  assert.notEqual(a, b);
  assert.equal(await vault.selected(scope), undefined);
  await assert.rejects(vault.use(scope, a, () => assert.fail()), /LOGIN_VAULT_NOT_SELECTED/);
  await vault.select(scope, b);
  const updated = { ...second, secret: randomUUID() };
  assert.equal(await vault.save(scope, 'New', updated), b);
  assert.equal(await vault.use(scope, b, value => value.secret === updated.secret), true);
  await assert.rejects(vault.use(scope, a, () => assert.fail()), /LOGIN_VAULT_NOT_SELECTED/);
  assert.deepEqual(await vault.list(scope), [
    { id: a, label: 'One', selected: false }, { id: b, label: 'New', selected: true }
  ]);
  await vault.remove(scope, b);
  assert.equal(await vault.selected(scope), undefined);
  await vault.select(scope, a);
  assert.equal(await vault.selected(scope), a);
  await vault.select(scope, null);
  assert.equal(await new LoginVault(file, cipher).selected(scope), undefined);
  await assert.rejects(vault.use(scope, a, () => assert.fail()), /LOGIN_VAULT_NOT_SELECTED/);
  await vault.remove(scope, a);
  assert.deepEqual(await vault.list(scope), []);
});

test('vault: reject sensitive labels, duplicates and invalid entries without changing previous contents', async t => {
  const { file, vault } = fixture(t);
  const value = sample();
  await vault.save(scope, 'Alias', value);
  const before = readFileSync(file);
  for (const label of ['alias', ' alias ', 'Alias', value.secret, value.user.toUpperCase()]) {
    const another = sample();
    await assert.rejects(vault.validate(scope, label, another), /LOGIN_VAULT_LABEL_CONFLICT/);
    await assert.rejects(vault.save(scope, label, another), /LOGIN_VAULT_LABEL_CONFLICT/);
  }
  for (const label of ['', '   ', 'A'.repeat(65), 'left\u202eright']) {
    await assert.rejects(vault.save(scope, label, sample()), /LOGIN_VAULT_INVALID/);
  }
  for (const change of [{ user: ' ' }, { user: 'a'.repeat(513) }, { secret: '' }, { secret: 'z'.repeat(4097) }]) {
    await assert.rejects(vault.validate(scope, 'New', { ...sample(), ...change }), /LOGIN_VAULT_INVALID/);
  }
  assert.equal(readFileSync(file).equals(before), true);
});

test('vault: no fallback to unencrypted storage; no silent resets on failed decrypt, corrupt bytes or schema', async t => {
  const { file, cipher, vault } = fixture(t);
  const value = sample();
  cipher.enabled = false;
  assert.equal(await vault.available(), false);
  await assert.rejects(vault.save(scope, 'One', value), /LOGIN_VAULT_UNAVAILABLE/);
  cipher.enabled = true;
  cipher.backend = 'basic_text';
  assert.equal(await vault.available(), false);
  await assert.rejects(vault.save(scope, 'One', value), /LOGIN_VAULT_UNAVAILABLE/);
  assert.equal(existsSync(file), false);
  cipher.backend = 'gnome_libsecret';
  await vault.save(scope, 'One', value);
  const lockout = new LoginVault(file, testCipher());
  assert.equal(await lockout.available(), false);
  await assert.rejects(lockout.save(scope, 'New', sample()), /LOGIN_VAULT_UNAVAILABLE/);
  const original = readFileSync(file);
  cipher.fail = true;
  await assert.rejects(vault.save(scope, 'New', sample()), { message: 'LOGIN_VAULT_UNAVAILABLE' });
  assert.equal(readFileSync(file).equals(original), true);
  cipher.fail = false;
  for (const bytes of [Buffer.alloc(0), randomBytes(50), await cipher.encryptStringAsync('{"version":2,"groups":[]}')]) {
    writeFileSync(file, bytes);
    assert.equal(await vault.available(), false);
    await assert.rejects(vault.save(scope, 'New', sample()), /LOGIN_VAULT_UNAVAILABLE/);
    assert.equal(readFileSync(file).equals(bytes), true);
  }
});

test('vault: serialized read-modify-write across instances, recheck selection immediately before use', async t => {
  const { file, cipher, vault } = fixture(t);
  const other = new LoginVault(file, cipher);
  const ids = await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 ? other : vault).save(scope, 'Team ' + i, sample())));
  assert.equal(new Set(ids).size, ids.length);
  assert.equal((await other.list(scope)).length, ids.length);
  await vault.select(scope, ids[0]);
  const changed = other.select(scope, ids[1]);
  await assert.rejects(vault.use(scope, ids[0], () => assert.fail()), /LOGIN_VAULT_NOT_SELECTED/);
  await changed;
  assert.equal(await vault.use(scope, ids[1], async () => {
    await other.select(scope, null);
    return 'complete';
  }), 'complete');
  assert.equal(await vault.selected(scope), undefined);
});

test('vault: callback and OS exceptions are not returned to callers', async t => {
  const { vault } = fixture(t);
  const id = await vault.save(scope, 'One', sample());
  const fail = (entry: LoginSecret) => { throw new Error(entry.secret); };
  await assert.rejects(vault.use(scope, id, fail), { message: 'LOGIN_VAULT_USE_FAILED' });
  await assert.rejects(vault.use(scope, id, async entry => fail(entry)), { message: 'LOGIN_VAULT_USE_FAILED' });
});
