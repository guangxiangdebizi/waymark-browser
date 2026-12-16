import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { z } from 'zod';
import { atomicWriteFile } from '../atomicWrite.js';

/** Main-process only. The scope names the form fields, never their contents. */
export interface LoginScope {
  profile: string;
  partition?: string;
  origin: string;
  path: string;
  action: string;
  username: string;
  password: string;
}

export interface LoginSecret { user: string; secret: string }

interface Cipher {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  getSelectedStorageBackend?(): string;
  encryptStringAsync(value: string): Promise<Buffer>;
  decryptStringAsync(value: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>;
}

const fieldName = z.string().min(1).max(512).regex(/^[^\p{Cc}]+$/u);
const scopeSchema = z.object({
  profile: z.string().regex(/^[a-z0-9_-]{1,32}$/),
  partition: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  origin: z.string().max(2048),
  path: z.string().max(4096),
  action: z.string().max(6144),
  username: fieldName,
  password: fieldName
}).refine(scope => {
  try {
    const origin = new URL(scope.origin), action = new URL(scope.action);
    return origin.protocol === 'https:' && origin.origin === scope.origin &&
      action.origin === scope.origin && action.origin + action.pathname === scope.action &&
      scope.path.startsWith('/') && !scope.path.startsWith('//') &&
      new URL(scope.path, origin).pathname === scope.path && scope.username !== scope.password;
  } catch { return false; }
});

const secretSchema = z.object({
  user: z.string().min(1).max(512).regex(/^[^\r\n\x00]+$/).refine(text => !!text.trim()),
  secret: z.string().min(1).max(4096).regex(/^[^\r\n\x00]+$/)
});
const labelSchema = z.string().trim().min(1).max(64).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const normalized = (text: string) => text.normalize('NFKC').toLowerCase();
const idSchema = z.uuidv4();
const groupSchema = z.strictObject({
  scope: scopeSchema,
  accounts: z.array(z.strictObject({ id: idSchema, label: labelSchema, ...secretSchema.shape })).min(1),
  // undefined: auto-pick only if unique. null: explicitly off, even with one account.
  selection: idSchema.nullable().optional()
});
type Group = z.infer<typeof groupSchema>;

function labelsSafe(accounts: Group['accounts']): boolean {
  const labels = new Set(accounts.map(account => normalized(account.label)));
  return labels.size === accounts.length && accounts.every(({ user, secret }) => {
    const name = normalized(user), password = normalized(secret);
    for (const label of labels) if (label.includes(name) || label.includes(password)) return false;
    return true;
  });
}

const scopeKey = (s: LoginScope) => JSON.stringify([s.profile, s.partition, s.origin, s.path, s.action, s.username, s.password]);
const vaultSchema = z.strictObject({ version: z.literal(1), groups: z.array(groupSchema) }).refine(({ groups }) => {
  const scopes = new Set<string>(), ids = new Set<string>();
  for (const group of groups) {
    const key = scopeKey(group.scope);
    if (scopes.has(key) || !labelsSafe(group.accounts)) return false;
    scopes.add(key);
    const names = new Set<string>();
    for (const account of group.accounts) {
      if (ids.has(account.id) || names.has(account.user)) return false;
      ids.add(account.id);
      names.add(account.user);
    }
    if (group.selection && !group.accounts.some(a => a.id === group.selection)) return false;
  }
  return true;
});

function chosen(group?: Group): string | undefined {
  if (!group || group.selection === null) return undefined;
  return group.selection ?? (group.accounts.length === 1 ? group.accounts[0].id : undefined);
}

function validate<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error('LOGIN_VAULT_INVALID');
  return parsed.data;
}

// The desktop holds the user-data lock. Serialize read-modify-write across callers in that instance.
const queue = new Map<string, Promise<void>>();
async function serialize<T>(file: string, work: () => Promise<T>): Promise<T> {
  const pending = (queue.get(file) ?? Promise.resolve()).then(work);
  const tail = pending.then(() => {}, () => {});
  queue.set(file, tail);
  try { return await pending; }
  finally { if (queue.get(file) === tail) queue.delete(file); }
}

async function readOptional(file: string): Promise<Buffer | undefined> {
  try { return await readFile(file); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

export class LoginVault {
  private readonly file: string;
  constructor(file: string, private readonly cipher: Cipher) {
    this.file = resolve(file);
  }

  async available(): Promise<boolean> {
    try { await serialize(this.file, () => this.read()); return true; }
    catch { return false; }
  }

  private async read(): Promise<{ groups: Group[]; rotate: boolean }> {
    try {
      if (!await this.cipher.isAsyncEncryptionAvailable()) throw new Error();
      const backend = this.cipher.getSelectedStorageBackend?.();
      if (backend === 'basic_text' || (process.platform === 'linux' && (!backend || backend === 'unknown'))) throw new Error();
      const bytes = await readOptional(this.file);
      if (bytes === undefined) return { groups: [], rotate: false };
      if (!bytes.length) throw new Error();
      const { result, shouldReEncrypt } = await this.cipher.decryptStringAsync(bytes);
      const { groups } = vaultSchema.parse(JSON.parse(result));
      return { groups, rotate: shouldReEncrypt };
    } catch { throw new Error('LOGIN_VAULT_UNAVAILABLE'); }
  }

  private async write(groups: Group[]): Promise<void> {
    try {
      const bytes = await this.cipher.encryptStringAsync(JSON.stringify({ version: 1, groups }));
      if (!Buffer.isBuffer(bytes) || !bytes.length) throw new Error();
      await atomicWriteFile(this.file, bytes, { mode: 0o600 });
    } catch { throw new Error('LOGIN_VAULT_UNAVAILABLE'); }
  }

  private async run<T>(scope: LoginScope, mode: 'read' | 'validate' | 'write', fn: (match: Group | undefined, groups: Group[]) => T): Promise<T> {
    const key = scopeKey(validate(scopeSchema, scope));
    return serialize(this.file, async () => {
      const { groups, rotate } = await this.read();
      if (rotate && mode === 'read') await this.write(groups);
      const result = fn(groups.find(group => scopeKey(group.scope) === key), groups);
      if (mode === 'write') await this.write(groups);
      return result;
    });
  }

  list(scope: LoginScope): Promise<Array<{ id: string; label: string; selected: boolean }>> {
    return this.run(scope, 'read', group => {
      const selected = chosen(group);
      return group?.accounts.map(({ id, label }) => ({ id, label, selected: id === selected })) ?? [];
    });
  }

  selected(scope: LoginScope): Promise<string | undefined> {
    return this.run(scope, 'read', chosen);
  }

  async validate(scope: LoginScope, label: string, value: LoginSecret): Promise<void> {
    await this.change(scope, label, value, 'validate');
  }

  replacesPassword(scope: LoginScope, entry: LoginSecret): Promise<boolean> {
    return this.run(scope, 'read', group => group?.accounts.some(a => a.user === entry.user && a.secret !== entry.secret) ?? false);
  }

  save(scope: LoginScope, label: string, value: LoginSecret): Promise<string> {
    return this.change(scope, label, value, 'write');
  }

  private async change(scope: LoginScope, label: string, value: LoginSecret, mode: 'validate' | 'write'): Promise<string> {
    const target = validate(scopeSchema, scope), safeLabel = validate(labelSchema, label);
    const entry = validate(secretSchema, value);
    return this.run(target, mode, (match, groups) => {
      const group: Group = match ?? { scope: target, accounts: [] };
      const previous = group.accounts.find(a => a.user === entry.user);
      const id = previous?.id ?? randomUUID();
      const account = { id, label: safeLabel, ...entry };
      if (previous) Object.assign(previous, account);
      else group.accounts.push(account);
      if (!labelsSafe(group.accounts)) throw new Error('LOGIN_VAULT_LABEL_CONFLICT');
      if (!match) groups.push(group);
      return id;
    });
  }

  select(scope: LoginScope, id: string | null): Promise<void> {
    return this.run(scope, 'write', group => {
      if (!group || (id !== null && !group.accounts.some(a => a.id === id))) throw new Error('LOGIN_VAULT_INVALID');
      group.selection = id;
    });
  }

  remove(scope: LoginScope, id: string): Promise<void> {
    return this.run(scope, 'write', (group, groups) => {
      const index = group?.accounts.findIndex(a => a.id === id) ?? -1;
      if (!group || index < 0) throw new Error('LOGIN_VAULT_INVALID');
      group.accounts.splice(index, 1);
      if (group.selection === id) group.selection = null;
      if (!group.accounts.length) groups.splice(groups.indexOf(group), 1);
    });
  }

  async use<T>(scope: LoginScope, id: string, fn: (entry: LoginSecret) => T | Promise<T>): Promise<T> {
    const { result } = await this.run(scope, 'read', group => {
      const account = group?.accounts.find(a => a.id === id);
      if (!account || chosen(group) !== id) throw new Error('LOGIN_VAULT_NOT_SELECTED');
      // Start the trusted callback while selection is current, release the queue before network I/O.
      try { return { result: fn({ user: account.user, secret: account.secret }) }; }
      catch { throw new Error('LOGIN_VAULT_USE_FAILED'); }
    });
    try { return await result; }
    catch { throw new Error('LOGIN_VAULT_USE_FAILED'); }
  }
}
