import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from './atomicWrite.js';

export const SITE_PERMISSIONS_FILE = 'waymark-site-permissions.json';

/** What a site in a tab of the desktop window has to ask a person for. A profile with a browser of its own has that browser's questions. */
export const SITE_PERMISSIONS = ['camera', 'microphone', 'location', 'notifications', 'clipboard', 'midi', 'screens', 'presence', 'network', 'files'] as const;
export type SitePermission = typeof SITE_PERMISSIONS[number];
export interface SiteAnswer { site: string; permission: SitePermission; allowed: boolean; at: string }

const isAnswer = (item: unknown): item is SiteAnswer => {
  const { site, permission, allowed } = (item ?? {}) as Partial<SiteAnswer>;
  return typeof site === 'string' && SITE_PERMISSIONS.includes(permission as SitePermission) && typeof allowed === 'boolean';
};

/**
 * A person's answers to the sites of one profile (#477), in the profile's folder. Only the question on the tab adds one
 * (app/sitePermissions.ts); the console can take one back, and then the site asks again.
 */
export class SitePermissions {
  private readonly file: string;
  private known: { stamp: string; answers: SiteAnswer[] } = { stamp: '', answers: [] };

  constructor(folder: string) { this.file = join(folder, SITE_PERMISSIONS_FILE); }

  /** Read again whenever the file is another one: a restore or a sync may have put it there. */
  list(): readonly SiteAnswer[] {
    let stamp = '';
    try { const { mtimeMs, size } = statSync(this.file); stamp = `${mtimeMs} ${size}`; } catch { /* nothing was answered yet */ }
    if (stamp !== this.known.stamp) {
      let answers: SiteAnswer[] = [];
      try { answers = ((JSON.parse(readFileSync(this.file, 'utf8')) as { answers?: unknown[] }).answers ?? []).filter(isAnswer); } catch { /* without an answer the site asks */ }
      this.known = { stamp, answers };
    }
    return this.known.answers;
  }

  answer(site: string, permission: SitePermission): boolean | undefined {
    return this.list().find(item => item.site === site && item.permission === permission)?.allowed;
  }

  keep(site: string, permissions: readonly SitePermission[], allowed: boolean): void {
    const at = new Date().toISOString();
    this.write([...this.list().filter(item => item.site !== site || !permissions.includes(item.permission)), ...permissions.map(permission => ({ site, permission, allowed, at }))]);
  }

  /** How many answers went. */
  forget(site: string, permission: SitePermission): number {
    const all = this.list(), left = all.filter(item => item.site !== site || item.permission !== permission);
    if (left.length < all.length) this.write(left);
    return all.length - left.length;
  }

  private write(answers: SiteAnswer[]): void { atomicWriteFileSync(this.file, JSON.stringify({ version: 1, answers }, null, 2)); }
}
