import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import type { VaultStorage } from './vaultStorage.js';

export interface LoginSecret { user: string; secret: string }

/** One saved sign-in: an account of one site (its exact origin) in one profile. `user` is empty where a site asks for a password alone. */
export interface SavedAccount extends LoginSecret {
  id: string;
  profile: string;
  origin: string;
  savedAt: string;
  /** The last sign-in that worked, whoever typed it. The latest one of a site is the one that is used. */
  signedInAt?: string;
  /** The last use for a task, and the task's name. */
  usedAt?: string;
  usedBy?: string;
  paused?: boolean;
  /** The site did not take it. It is not tried again until a person signs in there or says so. */
  refusedAt?: string;
}

/** What may be shown of a saved sign-in: never the password, and the account only in part. */
export interface AccountInfo extends Omit<SavedAccount, 'user' | 'secret'> { account: string; current: boolean }

const plain = (max: number) => z.string().max(max).regex(/^[^\r\n\0]*$/);
const origin = z.string().max(2048).refine(text => { try { const url = new URL(text); return url.protocol === 'https:' && url.origin === text; } catch { return false; } });
const profile = z.string().regex(/^[a-z0-9_-]{1,32}$/);
const time = z.string().max(40);
const accountSchema = z.strictObject({
  id: z.uuidv4(), profile, origin, user: plain(512), secret: plain(4096).min(1), savedAt: time,
  signedInAt: time.optional(), usedAt: time.optional(), usedBy: z.string().max(200).optional(), paused: z.boolean().optional(), refusedAt: time.optional()
});
const vaultSchema = z.strictObject({ version: z.literal(2), accounts: z.array(accountSchema) });

/** Format 1, up to 0.33: accounts belonged to one form, named by its path, target and field names. */
const oldSchema = z.object({
  version: z.literal(1),
  groups: z.array(z.object({
    scope: z.object({ profile, origin }),
    accounts: z.array(z.object({ id: z.uuidv4(), user: plain(512).min(1), secret: plain(4096).min(1) })),
    selection: z.string().nullable().optional()
  }))
});

/** Reads either format. Nobody loses an account: the forms of one site become one list, and a switched-off form stays paused. */
export function parseVault(text: string, now = new Date().toISOString()): { accounts: SavedAccount[]; old: boolean } {
  const data = JSON.parse(text) as { version?: unknown };
  if (data.version !== 1) return { accounts: vaultSchema.parse(data).accounts, old: false };
  const accounts = new Map<string, SavedAccount>();
  for (const { scope, accounts: own, selection } of oldSchema.parse(data).groups) for (const account of own) {
    const chosen = selection === account.id, key = JSON.stringify([scope.profile, scope.origin, account.user]);
    const known = accounts.get(key);
    // The same account on two forms of a site: the password somebody chose there counts.
    if (known && !chosen) continue;
    accounts.set(key, { ...account, profile: scope.profile, origin: scope.origin, savedAt: known?.savedAt ?? now, ...(chosen ? { signedInAt: now } : {}), ...(selection === null ? { paused: true } : {}) });
  }
  return { accounts: [...accounts.values()], old: true };
}

/** Enough of an account name to tell two apart, and not enough to use it. */
export function maskAccount(user: string): string {
  const [, name, domain] = /^([^@]+)(@.+)$/.exec(user) ?? [undefined, user, ''], chars = [...name];
  if (!chars.length) return '';
  const first = chars.length > 7 ? 3 : chars.length > 3 ? 2 : 1, last = domain || chars.length < 8 ? 0 : 2;
  return `${chars.slice(0, first).join('')}***${last ? chars.slice(-last).join('') : ''}${domain}`;
}

const rank = (account: SavedAccount) => account.signedInAt ?? account.savedAt;
/** The accounts of one place, the one that is used first. */
const ordered = (accounts: SavedAccount[], where: { profile: string; origin: string }) =>
  accounts.filter(item => item.profile === where.profile && item.origin === where.origin).sort((a, b) => rank(b).localeCompare(rank(a)));

/**
 * The saved sign-ins of an instance, in one sealed file. Main process and engine shards read the same file: it is read
 * again whenever it has changed, and every change goes through one queue.
 */
export class LoginVault {
  private readonly file: string;
  private cached?: { mark: string; accounts: SavedAccount[] };
  private queue: Promise<unknown> = Promise.resolve();

  constructor(file: string, private readonly storage: VaultStorage, private readonly now = () => new Date()) { this.file = resolve(file); }

  /** Whether secrets can be kept at all on this computer now. */
  async available(): Promise<boolean> {
    try { await this.storage.ready(); await this.read(); return true; } catch { return false; }
  }

  private mark(): string {
    try { const { mtimeMs, size } = statSync(this.file); return `${mtimeMs}:${size}`; } catch { return ''; }
  }

  private async read(): Promise<SavedAccount[]> {
    const mark = this.mark();
    if (!mark) return [];
    if (this.cached?.mark === mark) return this.cached.accounts;
    try {
      await this.storage.ready();
      const kept = await this.storage.read(this.file), accounts = kept ? parseVault(kept.text, this.now().toISOString()).accounts : [];
      this.cached = { mark, accounts };
      return accounts;
    } catch { throw new Error('LOGIN_VAULT_UNAVAILABLE'); }
  }

  private change<T>(edit: (accounts: SavedAccount[]) => T): Promise<T> {
    const work = this.queue.then(async () => {
      for (;;) {
        const mark = this.mark(), accounts = structuredClone(await this.read()), result = edit(accounts);
        try {
          await this.storage.ready();
          // An engine shard has saved something in between: the change is made again on that.
          if (!await this.storage.write(this.file, JSON.stringify(vaultSchema.parse({ version: 2, accounts })), () => this.mark() === mark)) continue;
        } catch { throw new Error('LOGIN_VAULT_UNAVAILABLE'); }
        this.cached = { mark: this.mark(), accounts };
        return result;
      }
    });
    this.queue = work.catch(() => undefined);
    return work;
  }

  /** At the start: brings a file of an older release to the present form and seals it with the shared secret store. */
  async adopt(): Promise<void> {
    if (!this.mark()) return;
    await this.storage.ready();
    const kept = await this.storage.read(this.file);
    if (kept && (kept.reseal || parseVault(kept.text).old)) await this.change(() => undefined);
  }

  async list(): Promise<AccountInfo[]> {
    const accounts = await this.read();
    return accounts.map(({ user, secret: _secret, ...rest }) => ({ ...rest, account: maskAccount(user), current: ordered(accounts, rest)[0]?.id === rest.id }));
  }

  /**
   * The account to sign in with: the one last signed in with, or the one a page already names. One that is paused or
   * was refused is not replaced by another account, which nobody asked for.
   */
  async usable(where: { profile: string; origin: string }, named?: string): Promise<SavedAccount | undefined> {
    const accounts = ordered(await this.read(), where);
    const account = named ? accounts.find(item => item.user.toLowerCase() === named.trim().toLowerCase()) : accounts[0];
    return account && !account.paused && !account.refusedAt ? account : undefined;
  }

  async has(where: { profile: string; origin: string }): Promise<boolean> { return ordered(await this.read(), where).length > 0; }

  /** Keeps a sign-in that worked. The account's old password goes. */
  save(where: { profile: string; origin: string }, entry: LoginSecret): Promise<{ id: string; result: 'saved' | 'updated' | 'known' }> {
    return this.change(accounts => {
      const now = this.now().toISOString(), known = accounts.find(item => item.profile === where.profile && item.origin === where.origin && item.user === entry.user);
      if (!known) {
        const id = randomUUID();
        accounts.push({ id, profile: where.profile, origin: where.origin, user: entry.user, secret: entry.secret, savedAt: now, signedInAt: now });
        return { id, result: 'saved' };
      }
      const same = known.secret === entry.secret;
      Object.assign(known, { secret: entry.secret, signedInAt: now }, same ? {} : { savedAt: now });
      delete known.refusedAt;
      return { id: known.id, result: same ? 'known' : 'updated' };
    });
  }

  private edit(id: string, patch: (account: SavedAccount, now: string) => void): Promise<void> {
    return this.change(accounts => {
      const account = accounts.find(item => item.id === id);
      if (!account) throw new Error('LOGIN_VAULT_UNKNOWN');
      patch(account, this.now().toISOString());
    });
  }

  /** What came of a use for a task. */
  used(id: string, by: string | undefined, outcome: 'signed_in' | 'refused' | 'needs_code' | 'unknown'): Promise<void> {
    return this.edit(id, (account, now) => {
      account.usedAt = now;
      if (by) account.usedBy = by.slice(0, 200); else delete account.usedBy;
      if (outcome === 'signed_in') account.signedInAt = now;
      if (outcome === 'refused') account.refusedAt = now;
    });
  }

  pause(id: string, paused: boolean): Promise<void> {
    return this.edit(id, account => { if (paused) account.paused = true; else { delete account.paused; delete account.refusedAt; } });
  }

  /** A person chose this account of a site; it counts as the latest until another one signs in. */
  choose(id: string): Promise<void> {
    return this.edit(id, (account, now) => { account.signedInAt = now; delete account.paused; delete account.refusedAt; });
  }

  /** A person corrects the account name. If the account is there under that name already, the sign-in that worked last stays. */
  async rename(id: string, name: unknown): Promise<void> {
    const { data: user } = plain(512).trim().min(1).safeParse(name);
    if (user === undefined) throw new Error('LOGIN_NAME');
    await this.change(accounts => {
      const account = accounts.find(item => item.id === id);
      if (!account) throw new Error('LOGIN_VAULT_UNKNOWN');
      const twin = accounts.find(item => item !== account && item.profile === account.profile && item.origin === account.origin && item.user === user);
      account.user = user;
      delete account.refusedAt;
      if (twin) accounts.splice(accounts.indexOf(rank(twin) > rank(account) ? account : twin), 1);
    });
  }

  remove(id: string): Promise<void> {
    return this.change(accounts => {
      const index = accounts.findIndex(item => item.id === id);
      if (index < 0) throw new Error('LOGIN_VAULT_UNKNOWN');
      accounts.splice(index, 1);
    });
  }

  /** The profile is gone, and its sign-ins with it. */
  async forget(profileName: string): Promise<void> {
    if ((await this.read()).some(item => item.profile === profileName)) await this.change(accounts => { accounts.splice(0, accounts.length, ...accounts.filter(item => item.profile !== profileName)); });
  }
}
