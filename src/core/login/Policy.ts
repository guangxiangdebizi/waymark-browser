import { existsSync, readFileSync } from 'node:fs';
import { atomicWriteFileSync } from '../atomicWrite.js';

export interface LoginSettings { enabled: boolean; autoSave: boolean }
export type LoginSettingsPort = (patch?: unknown) => LoginSettings;

function checked(patch: unknown): Partial<LoginSettings> {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('Invalid login settings');
  const entries = Object.entries(patch);
  if (!entries.length || entries.some(([key, value]) => !['enabled', 'autoSave'].includes(key) || typeof value !== 'boolean')) {
    throw new Error('Invalid login settings');
  }
  return Object.fromEntries(entries);
}

export class LoginPolicy {
  private current: LoginSettings = { enabled: true, autoSave: true };
  private controller = new AbortController();
  get signal() { return this.controller.signal; }

  constructor(private readonly file: string, private readonly changed: () => void) {
    if (existsSync(file)) {
      try {
        const saved = checked(JSON.parse(readFileSync(file, 'utf8')));
        if (saved.enabled === undefined || saved.autoSave === undefined) throw new Error();
        this.current = { enabled: saved.enabled, autoSave: saved.autoSave };
      } catch {
        this.current = { enabled: false, autoSave: false };
      }
    }
  }

  settings: LoginSettingsPort = patch => {
    if (patch !== undefined) {
      const next = { ...this.current, ...checked(patch) };
      atomicWriteFileSync(this.file, JSON.stringify(next), { mode: 0o600 });
      this.current = next;
      this.invalidate();
      this.changed();
    }
    return { ...this.current };
  };

  invalidate(): void {
    this.controller.abort();
    this.controller = new AbortController();
  }
}
