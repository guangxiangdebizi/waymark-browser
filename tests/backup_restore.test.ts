import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createBackup } from '../src/browser/backup/exporter.js';
import { RESTORE_LIMITS, restoreBackup } from '../src/browser/backup/restorer.js';
import { ZipReader, ZipWriter } from '../src/core/archive/zip.js';
import { ProfileStore } from '../src/core/profileStore.js';
import { useSecretStore } from '../src/core/secrets/instance.js';
import { revealSettings, saveSettings } from '../src/core/secrets/settingsSecrets.js';
import { WaymarkError } from '../src/errors.js';
import { fakeSecretStore } from './fixtures/secretStores.js';
import { removeDir } from './fixtures/removeDir.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
const PASSPHRASE = 'correct horse battery';

function put(file: string, content: string | Buffer) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, content); }
function table(file: string, sql: string) { mkdirSync(dirname(file), { recursive: true }); const db = new DatabaseSync(file); db.exec(sql); db.close(); }

/** One Waymark instance: its data folder and the key store of "its" computer. */
function instance(t: TestContext, keys = 'os-keys') {
  const root = mkdtempSync(join(tmpdir(), 'wm-116-'));
  t.after(() => removeDir(root));
  const data = join(root, 'data'), profile = join(data, 'profile');
  const { store } = fakeSecretStore(data, join(root, keys));
  useSecretStore(store);
  const config = { settingsFile: join(data, 'settings.json'), audit: { directory: join(data, 'audit') }, browser: { userDataDir: profile } };
  return { root, data, profile, store, config };
}

function populate(lab: ReturnType<typeof instance>) {
  const { data, profile, store } = lab;
  mkdirSync(data, { recursive: true });
  saveSettings(store, join(data, 'settings.json'), { profiles: { shop: { proxy: 'http://u:pw-secret-1@127.0.0.1:7890', userDataDir: join(profile, 'profiles', 'shop') }, jp: {} } });
  const records = new ProfileStore(join(data, 'profiles.sqlite')); records.register('shop', { group: 'eu' }); records.close();
  table(join(data, 'tasks/schedules-abc.sqlite'), 'CREATE TABLE plans(id); INSERT INTO plans VALUES(1),(2)');
  put(join(data, 'skills/order/SKILL.md'), '# order');
  table(join(profile, 'Default/Network/Cookies'), "CREATE TABLE cookies(name); INSERT INTO cookies VALUES('sid')");
  put(join(profile, 'Default/Local Storage/leveldb/000003.log'), 'local storage');
  put(join(profile, 'Default/Local Storage/leveldb/LOCK'), '');
  // Chrome 159 keeps all sites' Local Storage in this one file (#123).
  table(join(profile, 'Default/LocalStorage'), "CREATE TABLE items(name); INSERT INTO items VALUES('theme')");
  mkdirSync(join(profile, 'Default/Cache/Cache_Data'), { recursive: true });
  // 100 MB of cache, which no backup takes.
  writeFileSync(join(profile, 'Default/Cache/Cache_Data/data_1'), ''); truncateSync(join(profile, 'Default/Cache/Cache_Data/data_1'), 100 * 1024 * 1024);
  put(join(profile, 'persona.json'), '{"seed":"x"}');
  store.write(join(profile, 'profiles/shop/waymark-session-cookies.enc'), 'session-cookies', '[{"name":"sid","value":"cookie-secret-2"}]');
  // A key that WAYMARK_KEY_BACKEND=file would keep beside the sealed files.
  put(join(data, 'secrets/0123456789abcdef.key'), 'plain-key-bytes-3');
}

const everything = (file: string) => { const zip = new ZipReader(file, RESTORE_LIMITS); try { return zip.entries.map(entry => [entry.name, zip.data(entry)] as const); } finally { zip.close(); } };
const refused = (pattern: RegExp) => (error: unknown) => error instanceof WaymarkError && pattern.test(error.message);

test('#116 a backup leaves out caches, locks and keys, and holds no password or key in plain text', t => {
  const lab = instance(t); populate(lab);
  for (const passphrase of [undefined, PASSPHRASE]) {
    const file = join(lab.root, `backup-${passphrase ? 'portable' : 'local'}.zip`);
    const result = createBackup(lab.config, file, passphrase ? { passphrase } : {});
    const entries = everything(file), names = entries.map(([name]) => name);
    assert.ok(names.includes('profile/default/Default/Network/Cookies') && names.includes('profile/default/Default/LocalStorage') && names.includes('skills/order/SKILL.md') && names.includes('data/profiles.sqlite'), names.join(', '));
    assert.deepEqual(names.filter(name => /Cache|LOCK|\.key$/.test(name)), []);
    assert.ok(readFileSync(file).length < 1024 * 1024, 'the 100 MB cache stayed out');
    for (const [name, content] of entries) assert.doesNotMatch(content.toString('latin1'), /pw-secret-1|cookie-secret-2|plain-key-bytes-3/, name);
    assert.equal(names.includes('data/secrets/keyring.json'), !passphrase, 'the key list is only in a backup for this machine');
    assert.equal(result.signed, true);
  }
  assert.throws(() => createBackup(lab.config, join(lab.root, 'short.zip'), { passphrase: 'short' }), /at least 12/);
});

test('#116 a portable backup opens on another computer: profiles, secrets and cookie copies come back under its own key', t => {
  const from = instance(t, 'keys-a'); populate(from);
  const file = join(from.root, 'portable.zip');
  createBackup(from.config, file, { passphrase: PASSPHRASE });
  const to = instance(t, 'keys-b');
  mkdirSync(to.profile, { recursive: true });
  put(join(to.data, 'settings.json'), '{"profiles":{"other":{}}}');

  const dry = restoreBackup(to.config, file, { passphrase: PASSPHRASE, dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.ok(dry.units.some(unit => unit.place === join(to.data, 'settings.json') && unit.replaces));
  assert.deepEqual(JSON.parse(readFileSync(join(to.data, 'settings.json'), 'utf8')), { profiles: { other: {} } }, 'a dry run changes nothing');

  assert.throws(() => restoreBackup(to.config, file, { passphrase: 'wrong passphrase!' }), refused(/passphrase is wrong/));
  assert.throws(() => restoreBackup(to.config, file, {}), refused(/give its passphrase/));
  const done = restoreBackup(to.config, file, { passphrase: PASSPHRASE });
  assert.ok(done.restored > 4 && done.sealed === 2, JSON.stringify(done));
  const settings = JSON.parse(readFileSync(join(to.data, 'settings.json'), 'utf8'));
  assert.deepEqual(Object.keys(settings.profiles).sort(), ['jp', 'shop']);
  assert.equal(settings.profiles.shop.userDataDir, undefined, "the other computer's folder stays behind");
  assert.equal(revealSettings(() => to.store, settings, 'settings').profiles.shop.proxy, 'http://u:pw-secret-1@127.0.0.1:7890');
  assert.match(String(to.store.read(join(to.profile, 'profiles/shop/waymark-session-cookies.enc'), 'session-cookies')), /cookie-secret-2/);
  const records = new ProfileStore(join(to.data, 'profiles.sqlite'));
  assert.equal(records.get('shop')?.group, 'eu'); records.close();
  assert.deepEqual(readdirSync(to.data).filter(name => name.includes('.restore')), []);
});

test('#116 a backup for this computer does not open on another one', t => {
  const from = instance(t, 'keys-a'); populate(from);
  const file = join(from.root, 'local.zip');
  createBackup(from.config, file);
  const to = instance(t, 'keys-b');
  to.store.write(join(to.data, 'secrets/settings.enc'), 'settings', '{"values":{}}');
  assert.throws(() => restoreBackup(to.config, file, { dryRun: true }), refused(/another computer/));
  useSecretStore(from.store);
  assert.equal(restoreBackup(from.config, file, { dryRun: true }).mode, 'local');
});

/** The archive with one entry changed in place: same length, so every offset still holds. */
function patched(file: string, out: string, from: string, to: string | Buffer, also?: (bytes: Buffer) => void) {
  const bytes = readFileSync(file);
  let at = bytes.indexOf(from);
  while (at >= 0) { (typeof to === 'string' ? Buffer.from(to) : to).copy(bytes, at); at = bytes.indexOf(from, at + 1); }
  also?.(bytes);
  writeFileSync(out, bytes);
  return out;
}

test('#116 a backup with an entry outside its folder, a link, a bomb or a changed entry is refused, and nothing changes', t => {
  const lab = instance(t); populate(lab);
  const file = join(lab.root, 'b.zip');
  createBackup(lab.config, file, { passphrase: PASSPHRASE });
  const before = readFileSync(join(lab.data, 'settings.json'), 'utf8');
  const climb = patched(file, join(lab.root, 'climb.zip'), 'skills/order/SKILL.md', 'skills/../../../xy.md');
  assert.throws(() => restoreBackup(lab.config, climb, { passphrase: PASSPHRASE }), refused(/outside the folder/));

  const linked = join(lab.root, 'link.zip'), zip = new ZipWriter(linked);
  zip.add('skills/a/SKILL.md', Buffer.from('x')); zip.close();
  const bytes = readFileSync(linked), central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  bytes.writeUInt32LE((0o120777 << 16) >>> 0, central + 38); writeFileSync(linked, bytes);
  assert.throws(() => restoreBackup(lab.config, linked, { passphrase: PASSPHRASE }), refused(/is a link/));

  const bomb = join(lab.root, 'bomb.zip'), writer = new ZipWriter(bomb);
  writer.add('skills/a/big', Buffer.alloc(8 * 1024 * 1024)); writer.close();
  assert.throws(() => restoreBackup(lab.config, bomb, { passphrase: PASSPHRASE }), refused(/zip bomb/));
  const liar = readFileSync(bomb), table = liar.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  liar.writeUInt32LE(100, table + 24); liar.writeUInt32LE(100, 22); writeFileSync(bomb, liar);
  assert.throws(() => restoreBackup(lab.config, bomb, { passphrase: PASSPHRASE }), refused(/inflates to more than it claims|manifest/));

  // One byte of a sealed entry, which is stored as it is, flipped where it lies in the file.
  const reader = new ZipReader(file, RESTORE_LIMITS), sealed = reader.entries.find(entry => entry.name.startsWith('sealed/'))!; reader.close();
  const changed = patched(file, join(lab.root, 'changed.zip'), 'unused-needle', '', bytes => { bytes[sealed.offset + 30 + sealed.name.length + 20] ^= 0xff; });
  assert.throws(() => restoreBackup(lab.config, changed, { passphrase: PASSPHRASE }), refused(/not what the backup was made with|checksum/));
  assert.equal(readFileSync(join(lab.data, 'settings.json'), 'utf8'), before);
  assert.deepEqual(readdirSync(lab.data).filter(name => name.includes('.restore')), []);
});

test('#116 an I/O failure half way puts everything back; when that fails too the old files are kept aside and named', t => {
  const lab = instance(t); populate(lab);
  const file = join(lab.root, 'b.zip');
  createBackup(lab.config, file, { passphrase: PASSPHRASE });
  put(join(lab.data, 'skills/order/SKILL.md'), '# changed since');
  saveSettings(lab.store, join(lab.data, 'settings.json'), { profiles: { later: {} } });
  const before = [readFileSync(join(lab.data, 'settings.json'), 'utf8'), readFileSync(join(lab.data, 'skills/order/SKILL.md'), 'utf8')];
  const real = (from: string, to: string) => { const { renameSync } = createRequire(import.meta.url)('node:fs') as typeof import('node:fs'); renameSync(from, to); };
  let calls = 0;
  const failing = (from: string, to: string) => { if (++calls === 6) throw new Error('disk gone'); real(from, to); };
  assert.throws(() => restoreBackup(lab.config, file, { passphrase: PASSPHRASE, rename: failing }), refused(/disk gone.*put back/s));
  assert.deepEqual([readFileSync(join(lab.data, 'settings.json'), 'utf8'), readFileSync(join(lab.data, 'skills/order/SKILL.md'), 'utf8')], before);
  const leftovers = (folder: string) => readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter(name => name.includes('.restore'));
  assert.deepEqual(leftovers(lab.data), []);

  calls = 0;
  const broken = (from: string, to: string) => { if (++calls >= 6) throw new Error('disk gone'); real(from, to); };
  assert.throws(() => restoreBackup(lab.config, file, { passphrase: PASSPHRASE, rename: broken }), (error: unknown) =>
    error instanceof WaymarkError && /putting everything back failed too/.test(error.message) && Array.isArray(error.data.keptAside) && (error.data.keptAside as string[]).length > 0);
  assert.ok(leftovers(lab.data).some(name => /\.restore-rollback-/.test(name)));
});

test('#116 restore waits until Waymark has stopped; a dry run does not', t => {
  const lab = instance(t); populate(lab);
  const file = join(lab.root, 'b.zip');
  createBackup(lab.config, file);
  put(join(lab.profile, 'waymark-userdata.lock'), JSON.stringify({ pid: process.ppid, processStartTime: '', startedAt: '' }));
  assert.throws(() => restoreBackup(lab.config, file), refused(/Waymark is running/));
  assert.equal(restoreBackup(lab.config, file, { dryRun: true }).dryRun, true);
  assert.equal(existsSync(join(lab.data, 'settings.json')), true);
});
