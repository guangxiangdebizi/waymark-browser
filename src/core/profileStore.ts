import { randomInt } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { ProfileOptions } from './options.js';
import { plaintextSecrets } from './secrets/settingsSecrets.js';

/**
 * What a profile is beyond its settings (#114): when it was made, its group, the key another system knows it by, the
 * templates to make new ones from, the trash and the folders still to be removed. The settings of a profile that runs
 * stay in the settings file (docs/profiles.md): that file is what runs and what an older release reads. What has left
 * it (a trashed profile, a template) is kept here, with its secrets as references into src/core/secrets.
 */
export const PROFILE_STORE_FILE = 'profiles.sqlite';
export const PROFILE_STORE_SCHEMA = 1;

export interface ProfileRecord { name: string; group?: string; externalId?: string; template?: string; createdAt: string; updatedAt: string }
export interface DirectoryIdentity { dir: string; identity?: string }
export interface TrashedProfile extends DirectoryIdentity { name: string; options: ProfileOptions; group?: string; externalId?: string; trashedAt: string }
export interface ProfileTemplate { name: string; options: ProfileOptions; createdAt: string }
export interface PendingCleanup extends DirectoryIdentity { id: number; profile: string; createdAt: string; attempts: number; lastError?: string }
export interface ProfileGroup { name: string; members: string[] }

type Row = Record<string, SQLInputValue>;
const now = () => new Date().toISOString();
const optional = <T extends string>(key: T, value: unknown): Partial<Record<T, string>> => typeof value === 'string' && value ? { [key]: value } as Record<T, string> : {};

const TABLES = [
  'CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS profile_groups (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS profile_templates (name TEXT PRIMARY KEY, options TEXT NOT NULL, created_at TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS profiles (name TEXT PRIMARY KEY, group_id INTEGER REFERENCES profile_groups(id) ON DELETE SET NULL,' +
    ' external_id TEXT, template TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)',
  'CREATE UNIQUE INDEX IF NOT EXISTS profiles_external_id ON profiles(external_id) WHERE external_id IS NOT NULL',
  'CREATE TABLE IF NOT EXISTS trashed_profiles (name TEXT PRIMARY KEY, options TEXT NOT NULL, group_name TEXT, external_id TEXT,' +
    ' dir TEXT NOT NULL, identity TEXT, trashed_at TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS pending_profile_cleanups (id INTEGER PRIMARY KEY, profile TEXT NOT NULL, dir TEXT NOT NULL, identity TEXT,' +
    ' created_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT)',
  // Additive (#180): an older release does not look at it, so the schema keeps its number.
  'CREATE TABLE IF NOT EXISTS profile_habits (name TEXT PRIMARY KEY, seed INTEGER NOT NULL, created_at TEXT NOT NULL)'
];

/** Settings that are about to be written here: a password in plain text is refused, since only src/core/secrets keeps one. */
function sealedText(options: ProfileOptions, where: string): string {
  if (plaintextSecrets({ profiles: { [where]: options } }).length) throw new Error(`${where}: a password reached the profile store unsealed; nothing was written`);
  return JSON.stringify(options);
}

export class ProfileStore {
  private readonly db: DatabaseSync;

  constructor(readonly file: string) {
    const { DatabaseSync: Database } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    mkdirSync(dirname(file), { recursive: true });
    this.db = new Database(file);
    this.db.exec('PRAGMA busy_timeout=2000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF;');
    const found = this.schemaOf();
    if (found > PROFILE_STORE_SCHEMA) {
      this.db.close();
      throw new Error(`${file} was written by a later Waymark (profile store schema ${found}; this release knows ${PROFILE_STORE_SCHEMA}). Start that release, or restore the copy in state-backups.`);
    }
    this.transaction(() => {
      for (const sql of TABLES) this.db.exec(sql);
      this.db.prepare("INSERT INTO schema_meta(key, value) VALUES('schema', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(PROFILE_STORE_SCHEMA));
    });
  }

  private schemaOf(): number {
    const known = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_meta'").get();
    if (!known) return 0;
    const row = this.db.prepare("SELECT value FROM schema_meta WHERE key='schema'").get() as { value: string } | undefined;
    return Number(row?.value ?? 0);
  }

  close(): void { if (this.db.isOpen) this.db.close(); }

  /** Everything inside happens or nothing does. Nested calls join the outer one. */
  transaction<T>(work: () => T): T {
    if (this.db.isTransaction) return work();
    this.db.exec('BEGIN IMMEDIATE');
    try { const value = work(); this.db.exec('COMMIT'); return value; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  private all(sql: string, ...values: SQLInputValue[]): Row[] { return this.db.prepare(sql).all(...values) as Row[]; }
  private one(sql: string, ...values: SQLInputValue[]): Row | undefined { return this.db.prepare(sql).get(...values) as Row | undefined; }
  private run(sql: string, ...values: SQLInputValue[]): number { return Number(this.db.prepare(sql).run(...values).changes); }

  // ----- profiles -----
  private static record(row: Row): ProfileRecord {
    return { name: String(row.name), ...optional('group', row.group_name), ...optional('externalId', row.external_id), ...optional('template', row.template),
      createdAt: String(row.created_at), updatedAt: String(row.updated_at) };
  }
  private static readonly SELECT = 'SELECT p.*, g.name AS group_name FROM profiles p LEFT JOIN profile_groups g ON g.id = p.group_id';

  list(): ProfileRecord[] { return this.all(`${ProfileStore.SELECT} ORDER BY p.created_at, p.name`).map(ProfileStore.record); }
  get(name: string): ProfileRecord | undefined { const row = this.one(`${ProfileStore.SELECT} WHERE p.name = ?`, name); return row && ProfileStore.record(row); }
  byExternalId(id: string): ProfileRecord | undefined { const row = this.one(`${ProfileStore.SELECT} WHERE p.external_id = ?`, id); return row && ProfileStore.record(row); }

  /** Notes a profile the store has not seen; one it knows keeps its record. True when it was new. */
  register(name: string, meta: { group?: string; externalId?: string; template?: string; createdAt?: string } = {}): boolean {
    return this.transaction(() => {
      if (this.get(name)) return false;
      const at = meta.createdAt ?? now();
      this.run('INSERT INTO profiles(name, group_id, external_id, template, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?)',
        name, meta.group ? this.groupId(meta.group) : null, meta.externalId || null, meta.template || null, at, at);
      return true;
    });
  }

  /** A group or key of `undefined` stays; an empty one is cleared. */
  update(name: string, meta: { group?: string; externalId?: string }): void {
    this.transaction(() => {
      if (!this.get(name)) this.register(name);
      if (meta.group !== undefined) this.run('UPDATE profiles SET group_id = ? WHERE name = ?', meta.group ? this.groupId(meta.group) : null, name);
      if (meta.externalId !== undefined) this.run('UPDATE profiles SET external_id = ? WHERE name = ?', meta.externalId || null, name);
      this.run('UPDATE profiles SET updated_at = ? WHERE name = ?', now(), name);
    });
  }

  /** The seed of how this profile types and points (#180), drawn at its first use and kept until the profile is removed for good. */
  habitSeed(name: string): number {
    const kept = this.one('SELECT seed FROM profile_habits WHERE name = ?', name);
    if (kept) return Number(kept.seed);
    // Another process may have drawn one in between: the first one stays.
    this.run('INSERT INTO profile_habits(name, seed, created_at) VALUES(?, ?, ?) ON CONFLICT(name) DO NOTHING', name, randomInt(1, 2 ** 32 - 1), now());
    return Number(this.one('SELECT seed FROM profile_habits WHERE name = ?', name)!.seed);
  }

  forget(name: string): boolean { return this.run('DELETE FROM profiles WHERE name = ?', name) > 0; }

  // ----- groups -----
  private groupId(name: string): number {
    const found = this.one('SELECT id FROM profile_groups WHERE name = ?', name);
    if (found) return Number(found.id);
    return Number(this.db.prepare('INSERT INTO profile_groups(name, created_at) VALUES(?, ?)').run(name, now()).lastInsertRowid);
  }

  groups(): ProfileGroup[] {
    const members = this.all('SELECT g.name AS grp, p.name AS profile FROM profile_groups g LEFT JOIN profiles p ON p.group_id = g.id ORDER BY g.name, p.name');
    const groups = new Map<string, string[]>();
    for (const row of members) {
      const list = groups.get(String(row.grp)) ?? [];
      if (row.profile !== null) list.push(String(row.profile));
      groups.set(String(row.grp), list);
    }
    return [...groups].map(([name, list]) => ({ name, members: list }));
  }

  renameGroup(from: string, to: string): boolean {
    return this.transaction(() => {
      if (this.one('SELECT id FROM profile_groups WHERE name = ?', to)) throw new Error(`There is a group ${JSON.stringify(to)} already.`);
      return this.run('UPDATE profile_groups SET name = ? WHERE name = ?', to, from) > 0;
    });
  }

  /** Its profiles stay, in no group. */
  removeGroup(name: string): boolean { return this.run('DELETE FROM profile_groups WHERE name = ?', name) > 0; }

  // ----- templates -----
  templates(): ProfileTemplate[] {
    return this.all('SELECT * FROM profile_templates ORDER BY name').map(row => ({ name: String(row.name), options: JSON.parse(String(row.options)) as ProfileOptions, createdAt: String(row.created_at) }));
  }
  template(name: string): ProfileTemplate | undefined { return this.templates().find(item => item.name === name); }
  saveTemplate(name: string, options: ProfileOptions): void {
    this.run('INSERT INTO profile_templates(name, options, created_at) VALUES(?, ?, ?) ON CONFLICT(name) DO UPDATE SET options = excluded.options',
      name, sealedText(options, `templates.${name}`), now());
  }
  removeTemplate(name: string): boolean { return this.run('DELETE FROM profile_templates WHERE name = ?', name) > 0; }

  // ----- trash -----
  private static trashed(row: Row): TrashedProfile {
    return { name: String(row.name), options: JSON.parse(String(row.options)) as ProfileOptions, ...optional('group', row.group_name), ...optional('externalId', row.external_id),
      dir: String(row.dir), ...optional('identity', row.identity), trashedAt: String(row.trashed_at) };
  }

  /** The profile leaves the list for the trash, with its settings, group and key; its folder stays where it is. */
  trash(entry: Omit<TrashedProfile, 'trashedAt'>): TrashedProfile {
    return this.transaction(() => {
      const trashedAt = now();
      this.run('INSERT INTO trashed_profiles(name, options, group_name, external_id, dir, identity, trashed_at) VALUES(?, ?, ?, ?, ?, ?, ?)',
        entry.name, sealedText(entry.options, `trash.${entry.name}`), entry.group ?? null, entry.externalId ?? null, entry.dir, entry.identity ?? null, trashedAt);
      this.forget(entry.name);
      return { ...entry, trashedAt };
    });
  }
  trashedProfiles(): TrashedProfile[] { return this.all('SELECT * FROM trashed_profiles ORDER BY trashed_at DESC').map(ProfileStore.trashed); }
  trashedProfile(name: string): TrashedProfile | undefined { const row = this.one('SELECT * FROM trashed_profiles WHERE name = ?', name); return row && ProfileStore.trashed(row); }

  /** Back to the list, with its record as it was. `live`: the settings have it already, so it comes without a key that went to another profile. */
  untrash(name: string, live = false): TrashedProfile {
    return this.transaction(() => {
      const entry = this.trashedProfile(name);
      if (!entry) throw new Error(`There is no profile ${JSON.stringify(name)} in the trash.`);
      const holder = entry.externalId ? this.byExternalId(entry.externalId) : undefined;
      if (holder && !live) throw new Error(`Profile ${holder.name} has its external id now.`);
      if (holder) delete entry.externalId;
      this.run('DELETE FROM trashed_profiles WHERE name = ?', name);
      this.register(name, { ...(entry.group ? { group: entry.group } : {}), ...(entry.externalId ? { externalId: entry.externalId } : {}) });
      return entry;
    });
  }

  /** First half of a removal: the folder is noted as one to remove in the same step that the trash entry goes. */
  purge(name: string): PendingCleanup {
    return this.transaction(() => {
      const entry = this.trashedProfile(name);
      if (!entry) throw new Error(`There is no profile ${JSON.stringify(name)} in the trash.`);
      this.run('DELETE FROM trashed_profiles WHERE name = ?', name);
      this.run('DELETE FROM profile_habits WHERE name = ?', name);
      return this.addCleanup(name, entry);
    });
  }

  // ----- folders to remove -----
  addCleanup(profile: string, place: DirectoryIdentity): PendingCleanup {
    const createdAt = now();
    const id = Number(this.db.prepare('INSERT INTO pending_profile_cleanups(profile, dir, identity, created_at) VALUES(?, ?, ?, ?)').run(profile, place.dir, place.identity ?? null, createdAt).lastInsertRowid);
    return { id, profile, dir: place.dir, ...optional('identity', place.identity), createdAt, attempts: 0 };
  }
  cleanups(): PendingCleanup[] {
    return this.all('SELECT * FROM pending_profile_cleanups ORDER BY id').map(row => ({ id: Number(row.id), profile: String(row.profile), dir: String(row.dir),
      ...optional('identity', row.identity), createdAt: String(row.created_at), attempts: Number(row.attempts), ...optional('lastError', row.last_error) }));
  }
  /** The folder of a cleanup moved before it was removed: where to find it now. */
  movedCleanup(id: number, place: DirectoryIdentity): void { this.run('UPDATE pending_profile_cleanups SET dir = ?, identity = ? WHERE id = ?', place.dir, place.identity ?? null, id); }
  finishCleanup(id: number): void { this.run('DELETE FROM pending_profile_cleanups WHERE id = ?', id); }
  failCleanup(id: number, error: string): void { this.run('UPDATE pending_profile_cleanups SET attempts = attempts + 1, last_error = ? WHERE id = ?', error.slice(0, 500), id); }
}

/** The profile names a settings file declares; a file that cannot be read declares none here (the start reports it). */
function declaredNames(file: string): string[] {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as { profiles?: unknown };
    return data?.profiles && typeof data.profiles === 'object' && !Array.isArray(data.profiles) ? Object.keys(data.profiles).filter(name => name !== 'default') : [];
  } catch { return []; }
}

/**
 * The first start of a release with the profile store (#114): every profile of the settings files gets its record, and
 * the store is read back before the start goes on. The settings files are not changed, so an older release still
 * finds every profile there. Runs inside the upgrade of src/core/state, after its copy, which it takes back on a throw.
 */
export function adoptProfiles(file: string, settingsFiles: string[]): boolean {
  const names = [...new Set(settingsFiles.flatMap(declaredNames))];
  const store = new ProfileStore(file);
  try {
    store.transaction(() => { for (const name of names) store.register(name); });
    const kept = new Set(store.list().map(record => record.name));
    const missing = names.filter(name => !kept.has(name));
    if (missing.length) throw new Error(`the profile store did not keep ${missing.join(', ')}`);
    return true;
  } finally { store.close(); }
}
