import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { usage, WaymarkError } from '../../errors.js';
import { isScope, SCOPES, type Principal, type Scope } from './policy.js';

/**
 * Access tokens (#112): `wmk_<id>_<secret>`. The id is public (lists, the ledger, the health proof); the secret is shown
 * once and only the SHA-256 of the whole token is kept, so neither the file nor a backup of it lets anyone in.
 */
export const TOKEN_PATTERN = /^wmk_([a-z0-9]{8,16})_([A-Za-z0-9_-]{43})$/;
export const MASTER_ID = 'master00';
const NAME_LIMIT = 60;
const TOUCH_MS = 60_000;

export interface TokenRecord {
  id: string;
  name: string;
  scopes: Scope[];
  profiles: string[] | '*';
  createdAt: string;
  expiresAt?: string;
  revokedAt?: string;
  lastUsedAt?: string;
}
export interface NewToken { name?: string; scopes: string[]; profiles?: string[] | '*'; ttlMs?: number }
export type Lookup = { ok: true; record: TokenRecord; principal: Principal } | { ok: false; code: 'TOKEN_INVALID' | 'TOKEN_REVOKED' | 'TOKEN_EXPIRED'; tokenId?: string };

export const hashToken = (token: string): Buffer => createHash('sha256').update(token).digest();
export const mintToken = (id = randomBytes(5).toString('hex')): string => `wmk_${id}_${randomBytes(32).toString('base64url')}`;
export const tokenIdOf = (token: string): string | undefined => TOKEN_PATTERN.exec(token)?.[1];
export const sameHash = (a: Buffer, b: Buffer): boolean => a.length === b.length && timingSafeEqual(a, b);

/**
 * Answers `GET /health?challenge=…`: only a Waymark that holds the token's hash can compute it, so a client can tell its
 * own Waymark from another program on the port before it sends the token. The address is part of the proof: a program on
 * another port that passes the challenge on gets an answer that does not fit its own.
 */
export const healthProof = (tokenHash: Buffer, address: string, challenge: string): string =>
  createHmac('sha256', tokenHash).update(`waymark-health-v1\n${address}\n${challenge}`).digest('hex');
export const isChallenge = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(value);

type Row = { id: string; hash: Uint8Array; name: string; scopes: string; profiles: string; created: number; expires: number | null; revoked: number | null; used: number | null };
const iso = (ms: number | null) => ms === null ? undefined : new Date(ms).toISOString();
function toRecord(row: Row): TokenRecord {
  const optional = { expiresAt: iso(row.expires), revokedAt: iso(row.revoked), lastUsedAt: iso(row.used) };
  return {
    id: row.id, name: row.name, scopes: JSON.parse(row.scopes), profiles: JSON.parse(row.profiles), createdAt: iso(row.created)!,
    ...Object.fromEntries(Object.entries(optional).filter(([, value]) => value !== undefined))
  };
}

function checkNew(input: NewToken): { name: string; scopes: Scope[]; profiles: string[] | '*' } {
  const scopes = [...new Set(input.scopes)];
  const unknown = scopes.filter(scope => !isScope(scope));
  if (!scopes.length || unknown.length) throw usage(`Token scopes are ${SCOPES.join(', ')}.${unknown.length ? ` Unknown: ${unknown.join(', ')}.` : ''}`, { scopes: ['read', 'act'], profiles: ['work'] });
  const profiles = input.profiles ?? '*';
  if (profiles !== '*' && (!Array.isArray(profiles) || !profiles.length || !profiles.every(name => typeof name === 'string' && name))) throw usage('Token profiles are a list of profile names, or "*" for every profile.');
  if (scopes.includes('admin') && profiles !== '*') throw usage('The "admin" scope covers settings every profile shares, so it cannot be limited to some profiles.');
  if (input.ttlMs !== undefined && !(Number.isFinite(input.ttlMs) && input.ttlMs > 0)) throw usage('The lifetime of a token must be positive.');
  return { name: (input.name ?? '').trim().slice(0, NAME_LIMIT) || scopes.join('+'), scopes: scopes as Scope[], profiles: profiles === '*' ? '*' : [...new Set(profiles)] };
}

export class TokenStore {
  private db?: DatabaseSync;
  /** By id. */
  private readonly lent = new Map<string, { hash: Buffer; record: TokenRecord; until: number }>();

  /** The file is made with the first token: a Waymark that uses none leaves no trace of this. */
  constructor(private readonly file: string, private readonly now: () => number = Date.now) {}

  private open(create: boolean): DatabaseSync | undefined {
    if (this.db) return this.db;
    if (!create && !existsSync(this.file)) return undefined;
    let db: DatabaseSync;
    try {
      const { DatabaseSync: Database } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
      mkdirSync(dirname(this.file), { recursive: true });
      db = new Database(this.file);
      if (process.platform !== 'win32') chmodSync(this.file, 0o600);
      db.exec('PRAGMA busy_timeout=1000; CREATE TABLE IF NOT EXISTS tokens (id TEXT PRIMARY KEY, hash BLOB NOT NULL, name TEXT NOT NULL, ' +
        'scopes TEXT NOT NULL, profiles TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER, revoked INTEGER, used INTEGER)');
    } catch (error) {
      throw new WaymarkError('UNSUPPORTED', `Access tokens cannot be read from ${this.file}: ${(error as Error).message}`);
    }
    return this.db = db;
  }

  private row(id: string): Row | undefined {
    return this.open(false)?.prepare('SELECT * FROM tokens WHERE id=?').get(id) as Row | undefined;
  }

  create(input: NewToken): { token: string; record: TokenRecord } {
    const { name, scopes, profiles } = checkNew(input);
    const token = mintToken(), id = tokenIdOf(token)!, created = this.now();
    this.open(true)!.prepare('INSERT INTO tokens (id,hash,name,scopes,profiles,created,expires) VALUES (?,?,?,?,?,?,?)')
      .run(id, hashToken(token), name, JSON.stringify(scopes), JSON.stringify(profiles), created, input.ttlMs === undefined ? null : created + input.ttlMs);
    return { token, record: toRecord(this.row(id)!) };
  }

  /** A token for a program Waymark starts itself. It is in memory only, and ends with the program, or with this process. */
  lend(input: NewToken & { ttlMs: number }): { token: string; end(): void } {
    const { name, scopes, profiles } = checkNew(input), token = mintToken(), id = tokenIdOf(token)!, created = this.now(), until = created + input.ttlMs;
    this.lent.set(id, { hash: hashToken(token), until, record: { id, name, scopes, profiles, createdAt: iso(created)!, expiresAt: iso(until) } });
    return { token, end: () => { this.lent.delete(id); } };
  }

  list(): TokenRecord[] {
    return ((this.open(false)?.prepare('SELECT * FROM tokens ORDER BY created DESC, id').all() ?? []) as Row[]).map(toRecord);
  }

  revoke(id: string): TokenRecord | undefined {
    this.open(false)?.prepare('UPDATE tokens SET revoked=? WHERE id=? AND revoked IS NULL').run(this.now(), id);
    const row = this.row(id);
    return row && toRecord(row);
  }

  private verifyLent(token: string, { hash, record, until }: { hash: Buffer; record: TokenRecord; until: number }): Lookup {
    if (!sameHash(hash, hashToken(token))) return { ok: false, code: 'TOKEN_INVALID' };
    if (until <= this.now()) return { ok: false, code: 'TOKEN_EXPIRED', tokenId: record.id };
    return { ok: true, record, principal: { kind: 'token', tokenId: record.id, name: record.name, scopes: record.scopes, profiles: record.profiles, expiresAt: until } };
  }

  /** The hash a health proof is made with. A revoked or expired token has one too: its client then sends it, and is told what became of it. */
  proofHash(id: string): Buffer | undefined {
    const lent = this.lent.get(id);
    if (lent) return lent.hash;
    const row = this.row(id);
    return row && Buffer.from(row.hash);
  }

  /** An unknown token and a wrong secret look the same; "revoked" and "expired" are told only to who holds the token. */
  verify(token: string): Lookup {
    const id = tokenIdOf(token), lent = id ? this.lent.get(id) : undefined;
    if (lent) return this.verifyLent(token, lent);
    const row = id ? this.row(id) : undefined;
    if (!row || !sameHash(Buffer.from(row.hash), hashToken(token))) return { ok: false, code: 'TOKEN_INVALID' };
    if (row.revoked !== null) return { ok: false, code: 'TOKEN_REVOKED', tokenId: row.id };
    const now = this.now();
    if (row.expires !== null && row.expires <= now) return { ok: false, code: 'TOKEN_EXPIRED', tokenId: row.id };
    if (row.used === null || now - row.used > TOUCH_MS) this.db!.prepare('UPDATE tokens SET used=? WHERE id=?').run(now, row.id);
    const record = toRecord(row);
    return { ok: true, record, principal: { kind: 'token', tokenId: record.id, name: record.name, scopes: record.scopes, profiles: record.profiles, ...(row.expires !== null ? { expiresAt: row.expires } : {}) } };
  }

  close(): void { this.db?.close(); this.db = undefined; }
}
