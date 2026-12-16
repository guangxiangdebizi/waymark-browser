import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { LoginVault, type LoginSecret } from '../../core/login/Vault.js';
import { LoginPolicy } from '../../core/login/Policy.js';
import type { LoginDriver, LoginHandle } from '../../browser/login/ProtectedClick.js';
import { inspect, matches, recheck, type ResolveTab, type Target } from './target.js';
import { sendLogin } from './transport.js';

const command = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('state') }),
  z.strictObject({ op: z.literal('settings'), enabled: z.boolean().optional(), autoSave: z.boolean().optional() }),
  z.strictObject({ op: z.literal('select'), id: z.uuidv4().nullable() }),
  z.strictObject({ op: z.literal('remove'), id: z.uuidv4() }),
  z.strictObject({ op: z.literal('use') }),
  z.strictObject({ op: z.literal('confirmUpdate') }),
  z.strictObject({ op: z.literal('discard') }),
  z.strictObject({ op: z.literal('signin'), label: z.string().max(64), remember: z.boolean(),
    user: z.string().min(1).max(512).regex(/^[^\r\n\0]+$/).refine(s => !!s.trim()),
    secret: z.string().min(1).max(4096).regex(/^[^\r\n\0]+$/) })
]);

type Status = 'submitted' | 'saved' | 'unverified' | 'changed' | 'unavailable' | 'failed' | 'busy' | 'invalid' | 'disabled' | 'confirmUpdate';
type SignIn = Extract<z.infer<typeof command>, { op: 'signin' }>;

export class LoginBroker {
  readonly policy: LoginPolicy;
  private readonly vault: LoginVault;
  private enrolled: boolean;
  private readonly busy = new Set<object>();
  private readonly attempts = new WeakMap<object, Map<string, number>>();

  constructor(root: string, cipher: ConstructorParameters<typeof LoginVault>[1], changed: () => void) {
    const file = join(root, 'waymark-login.bin');
    this.vault = new LoginVault(file, cipher);
    this.enrolled = existsSync(file);
    this.policy = new LoginPolicy(join(root, 'waymark-login-policy.json'), changed);
  }

  driver(tab: (id: LoginHandle) => ResolveTab): LoginDriver {
    return {
      hasAccounts: () => this.enrolled && this.policy.settings().enabled,
      offer: async id => {
        const resolve = tab(id);
        const signal = this.policy.signal;
        if (!this.policy.settings().enabled) return;
        const target = await inspect(resolve);
        if (!target?.ref || this.recent(target)) return;
        const account = await this.vault.selected(target.scope);
        if (!account || signal.aborted) return;
        const expires = Date.now() + 60000;
        let spent = false;
        return { ref: target.ref, execute: async (guard, call) => {
          if (spent || signal.aborted || Date.now() >= expires || this.recent(target)) return false;
          spent = true;
          const active = call ? AbortSignal.any([signal, call]) : signal;
          const status = await this.login(resolve, target, active, account, guard);
          return status === 'submitted';
        } };
      }
    };
  }

  private recent(target: Target, record = false) {
    const session = target.session;
    let entries = this.attempts.get(session);
    if (!entries) this.attempts.set(session, entries = new Map());
    for (const [key, expires] of entries) if (expires <= Date.now()) entries.delete(key);
    const origin = target.scope.origin;
    if (record) entries.set(origin, Date.now() + 60000);
    return entries.has(origin);
  }

  private async login(resolve: ResolveTab, target: Target, signal: AbortSignal, source: string | SignIn,
                      guard?: () => void, defer?: (save: () => Promise<Status>) => void): Promise<Status> {
    if (!this.policy.settings().enabled || signal.aborted) return 'disabled';
    const session = target.session;
    if (this.busy.has(session)) return 'busy';
    this.busy.add(session);
    try {
      const submit = async (entry: LoginSecret): Promise<Status> => {
        const form = await recheck(resolve, target, !!guard);
        if (!form || signal.aborted) return 'changed';
        guard?.();
        this.recent(target, true);
        if (!await sendLogin(target, form, entry, signal)) return 'unverified';
        if (typeof source === 'string' || !source.remember || signal.aborted) return 'submitted';
        const save = async (): Promise<Status> => {
          if (signal.aborted) return 'changed';
          await this.vault.save(target.scope, source.label, entry);
          this.enrolled = true;
          this.policy.invalidate();
          return 'saved';
        };
        if (await this.vault.replacesPassword(target.scope, entry)) {
          if (!defer || signal.aborted) return 'changed';
          defer(save);
          return 'confirmUpdate';
        }
        return save();
      };
      if (typeof source === 'string') return await this.vault.use(target.scope, source, submit);
      const entry = { user: source.user, secret: source.secret };
      if (source.remember) {
        try { await this.vault.validate(target.scope, source.label, entry); }
        catch { return 'invalid'; }
      }
      return await submit(entry);
    } catch { return 'failed'; }
    finally { this.busy.delete(session); }
  }

  private async state(target?: Target, status?: Status) {
    const available = await this.vault.available();
    const scope = target?.scope;
    const engine = target && 'page' in target.tab ? target.tab.engine : 'electron';
    const site = scope && { profile: scope.profile, engine, origin: scope.origin, path: scope.path, action: scope.action };
    const accounts = available && scope ? await this.vault.list(scope) : [];
    return { ...this.policy.settings(), available, site, accounts, status };
  }

  // Only the private native panel can create this closure. Its scope cannot follow a tab switch or reload.
  async panel(resolve: ResolveTab, closed: AbortSignal) {
    const original = await inspect(resolve).catch(() => undefined);
    const live = async () => original && matches(original, await inspect(resolve)) ? original : undefined;
    let pending = false;
    let update: (() => Promise<Status>) | undefined;
    let expiry: NodeJS.Timeout | undefined;
    const discard = () => { clearTimeout(expiry); update = undefined; };
    const defer = (save: () => Promise<Status>) => {
      update = save;
      expiry = setTimeout(discard, 120000).unref();
      this.policy.signal.addEventListener('abort', discard, { once: true, signal: closed });
    };
    closed.addEventListener('abort', discard, { once: true });
    return async (raw: unknown) => {
      const parsed = command.safeParse(raw);
      if (!parsed.success || closed.aborted) return this.state(undefined, 'invalid');
      const input = parsed.data;
      if (pending) return this.state(undefined, 'busy');
      pending = true;
      try {
        if (input.op === 'confirmUpdate' || input.op === 'discard') {
          const save = update;
          discard();
          return await this.state(undefined, input.op === 'discard' ? undefined : save ? await save() : 'changed');
        }
        if (input.op !== 'state') discard();
        if (input.op === 'settings') {
          const { op, ...patch } = input;
          this.policy.settings(patch);
        }
        const current = await live();
        if (input.op === 'state' || input.op === 'settings') return await this.state(current);
        if (!current || closed.aborted) return await this.state(undefined, 'changed');
        if (input.op === 'select' || input.op === 'remove') {
          this.policy.invalidate();
          if (input.op === 'select') await this.vault.select(current.scope, input.id);
          else await this.vault.remove(current.scope, input.id);
          this.policy.invalidate();
          return await this.state(current);
        }
        const signal = AbortSignal.any([this.policy.signal, closed]);
        const source = input.op === 'use' ? await this.vault.selected(current.scope) : input;
        const status = source ? await this.login(resolve, current, signal, source, undefined, defer) : 'invalid';
        return await this.state(await live(), status);
      } catch {
        return { ...this.policy.settings(), available: false, accounts: [], status: 'failed' };
      } finally { pending = false; }
    };
  }
}
