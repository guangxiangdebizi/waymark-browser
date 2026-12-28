import { existsSync, readFileSync } from 'node:fs';
import { atomicWriteFileSync } from '../atomicWrite.js';

/** auto: a saved sign-in is used when a task needs it. ask: a person says yes to every use. */
export const LOGIN_APPROVALS = ['auto', 'ask'] as const;
export type LoginApproval = typeof LOGIN_APPROVALS[number];
export interface LoginSettings { enabled: boolean; autoSave: boolean; approval: LoginApproval }
export type LoginSettingsPort = (patch?: unknown) => LoginSettings;

export const DEFAULT_LOGIN_SETTINGS: LoginSettings = { enabled: true, autoSave: true, approval: 'auto' };

function checked(patch: unknown): Partial<LoginSettings> {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('Invalid login settings');
  const entries = Object.entries(patch);
  const fits = ([key, value]: [string, unknown]) => key === 'approval' ? (LOGIN_APPROVALS as readonly unknown[]).includes(value) : ['enabled', 'autoSave'].includes(key) && typeof value === 'boolean';
  if (!entries.length || !entries.every(fits)) throw new Error('Invalid login settings');
  return Object.fromEntries(entries);
}

/**
 * The person's settings for saved sign-ins. The file is read whenever it is asked, so an engine shard goes by what was
 * set in the main process. A setting an older release did not write yet has its default; a file that cannot be read
 * switches saved sign-ins off, because it may have said so.
 */
export class LoginPolicy {
  constructor(private readonly file: string) {}

  settings: LoginSettingsPort = patch => {
    const current = this.read();
    if (patch === undefined) return current;
    const next = { ...current, ...checked(patch) };
    atomicWriteFileSync(this.file, JSON.stringify(next), { mode: 0o600 });
    return next;
  };

  private read(): LoginSettings {
    if (!existsSync(this.file)) return { ...DEFAULT_LOGIN_SETTINGS };
    try { return { ...DEFAULT_LOGIN_SETTINGS, ...checked(JSON.parse(readFileSync(this.file, 'utf8'))) }; }
    catch { return { ...DEFAULT_LOGIN_SETTINGS, enabled: false, autoSave: false }; }
  }
}
