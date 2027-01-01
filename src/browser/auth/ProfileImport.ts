import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { BrowserContext, Page } from 'playwright-core';
import { atomicRenameSync } from '../../core/atomicWrite.js';
import { inThread } from '../../core/thread.js';
import { DEFAULT_PROFILE, engineStorageKey, profileDataDir } from '../../profiles.js';
import { swap } from '../backup/restorer.js';
import { domainMatches } from '../Cookies.js';
import { mergeBookmarks } from '../cookies/bookmarks.js';
import { addressOf, settleDatabase, type mergeHistoryOf } from '../cookies/browserDatabases.js';
import { chromiumLockHeld, type DiscoveredSource } from '../cookies/browserDiscovery.js';
import { blankPageOf, databasesOf, dropDatabase, loadDatabase, makeBlank, saveDatabase, type SavedDatabase } from '../cookies/idbTransfer.js';
import { databaseFolders, readDatabases, type SiteDatabases } from '../cookies/readerBrowser.js';
import type { readLocalStorage, readSessionStorage } from '../cookies/siteStorage.js';
import { copyOutAside, READABLE, scratchFolder } from '../cookies/sourceFiles.js';
import type { StorageItems } from '../cookies/storageTransfer.js';
import { openContextOf } from '../session/liveContexts.js';
import { profileExternalEngine } from '../session/profileCookieJar.js';
import type { RuntimeState } from '../session/RuntimeState.js';

// What goes through all that a site or a history holds runs in a thread of its own (#262).
const STORAGE = new URL('../cookies/siteStorage.js', import.meta.url).href, DATABASES = new URL('../cookies/browserDatabases.js', import.meta.url).href;

/**
 * What an import from an installed browser takes besides cookies (#87): the storage of the named sites, bookmarks and
 * history. All of it is read first, from copies; the source is never opened and never changes. Then each part goes in by
 * itself, as a whole or not at all: bookmarks and history into the files of a closed browser, site storage through the
 * running one. Reports name sites, counts and reasons, never a value.
 */
export const IMPORT_PARTS = ['cookies', 'storage', 'bookmarks', 'history'] as const;
export type ImportPart = typeof IMPORT_PARTS[number];

interface SiteReport { origin: string; keys: number; databases?: Array<{ name: string; records: number; left?: Record<string, number> }>; session?: { keys: number; page: number } }
interface Skip { domain: string; reason: string }
interface Site { origin: string; local?: StorageItems['items']; session?: StorageItems['items']; databases: SavedDatabase[] }
interface Staged { file: string; report: Record<string, unknown> }
const because = (error: unknown) => error instanceof Error ? error.message.split('\n')[0] : String(error);

export class ProfileImport {
  private scratch!: Awaited<ReturnType<typeof scratchFolder>>;
  private readonly sites: Site[] = [];
  private readonly skipped: Skip[] = [];
  readonly report: Record<string, unknown> = {};

  constructor(private readonly s: RuntimeState, private readonly profile: string, private readonly source: DiscoveredSource, private readonly parts: readonly ImportPart[], private readonly domains: readonly string[]) {}

  /** Everything that can be read without a browser of the profile, and the files that a closed one takes. */
  async files(): Promise<void> {
    this.scratch = await scratchFolder();
    if (this.parts.includes('storage')) await this.readSites();
    for (const part of ['bookmarks', 'history'] as const) {
      if (!this.parts.includes(part)) continue;
      try { this.report[part] = await this.placeFile(part); } catch (error) { this.report[part] = { skipped: because(error) }; }
    }
  }

  async drop(): Promise<void> { await this.scratch?.drop(); }

  // ----------------------------------------------------------------------------------------------- reading the source
  private async readSites(): Promise<void> {
    const { source, domains } = this, copy = join(this.scratch.folder, 'source');
    if (source.family === 'firefox') { this.skipped.push({ domain: domains.join(', '), reason: 'Firefox keeps site storage in a form that is not read here' }); return; }
    const attempt = async <T>(what: string, none: T, work: () => T | Promise<T>): Promise<T> => {
      try { return await work(); } catch (error) { this.skipped.push({ domain: domains.join(', '), reason: `${what}: ${because(error)}` }); return none; }
    };
    const local = await attempt<StorageItems[]>('Local Storage', [], async () => { await copyOutAside(source.profileDir, READABLE.local, copy); return await inThread<typeof readLocalStorage>(STORAGE, 'readLocalStorage', copy, [...domains]); });
    const session = await attempt<StorageItems[]>('Session Storage', [], async () => { await copyOutAside(source.profileDir, READABLE.session, copy); return await inThread<typeof readSessionStorage>(STORAGE, 'readSessionStorage', copy, [...domains]); });
    const folders = databaseFolders(source.profileDir, domains);
    const databases = folders.size ? await attempt<SiteDatabases[]>('IndexedDB', [], () => readDatabases(source, folders, this.scratch.folder, (origin, error) => this.skipped.push({ domain: origin, reason: `IndexedDB: ${because(error)}` }), this.s.config.browser.executablePath)) : [];
    for (const origin of new Set([...local, ...session, ...databases].map(item => item.origin))) {
      this.sites.push({ origin, local: local.find(item => item.origin === origin)?.items, session: session.find(item => item.origin === origin)?.items, databases: databases.find(item => item.origin === origin)?.databases ?? [] });
    }
    const known = [...this.sites.map(({ origin }) => origin), ...folders.keys()].map(origin => new URL(origin).hostname);
    if (!this.skipped.some(({ domain }) => domain === domains.join(', '))) for (const domain of domains) if (!known.some(host => domainMatches(host, [domain]))) this.skipped.push({ domain, reason: 'the source browser has no storage of this site' });
  }

  // --------------------------------------------------------------------------------------------- the files of a profile
  /** The profile's folder in its closed browser, or why its files cannot be changed now. */
  private closedFolder(): string {
    const { s, profile } = this, engine = profileExternalEngine(s, profile);
    if (s.shards?.isEnabled()) throw new Error('with engine shards the files of a profile cannot be changed while Waymark runs');
    if (engine === 'camoufox' || engine === 'firefox' || !engine && s.driver) throw new Error(`the ${engine ?? 'Electron'} engine keeps none that this import could write; use a profile with Chrome, Edge or Chromium`);
    const userDir = join(profileDataDir(s.config, profile), engine ? `engine-${engineStorageKey(s.config, profile, engine)}` : '');
    if (openContextOf(s, profile) || s.openingProfiles.has(profile) || s.updatingProfiles.has(profile) || chromiumLockHeld(userDir)) {
      throw new Error(`the browser of profile ${profile} runs and would write over them; ${profile === DEFAULT_PROFILE && !s.driver ? 'import before its first tab opens' : `close it with profiles {"action":"park","profile":"${profile}"} and import again`}`);
    }
    return join(userDir, 'Default');
  }

  private async placeFile(part: 'bookmarks' | 'history'): Promise<Record<string, unknown>> {
    const { s, profile } = this, folder = this.closedFolder(), name = part === 'bookmarks' ? 'Bookmarks' : 'History', target = join(folder, name);
    s.updatingProfiles.add(profile);
    try {
      putBack(folder, name);
      const { file, report } = part === 'bookmarks' ? await this.bookmarks(target) : await this.history(target);
      const stamp = `import-${Date.now()}`, staged = `${target}.${stamp}`;
      mkdirSync(folder, { recursive: true });
      try {
        await copyFile(file, staged);
        const { failure, stuck, aside } = swap([{ target, staged }], stamp, atomicRenameSync);
        if (failure) throw new Error(`${because(failure)}. ${stuck.length ? `What was there is kept in ${stuck.join(', ')}` : 'Nothing was changed'}`);
        for (const path of aside) rmSync(path, { force: true });
      } finally { rmSync(staged, { force: true }); }
      return report;
    } finally { s.updatingProfiles.delete(profile); }
  }

  private async copyOfSource(part: 'bookmarks' | 'history'): Promise<string> {
    if (this.source.family === 'firefox') throw new Error('Firefox keeps them in a form that is not read here');
    const copy = join(this.scratch.folder, 'source'), file = join(copy, READABLE[part][0]);
    await copyOutAside(this.source.profileDir, READABLE[part], copy);
    if (!existsSync(file)) throw new Error('the source browser has none');
    return file;
  }

  private async bookmarks(target: string): Promise<Staged> {
    const { text, ...counts } = mergeBookmarks(readFileSync(await this.copyOfSource('bookmarks'), 'utf8'), existsSync(target) ? readFileSync(target, 'utf8') : undefined, this.source.displayName, addressOf(this.domains));
    const file = join(this.scratch.folder, 'Bookmarks');
    writeFileSync(file, text, { mode: 0o600 });
    return { file, report: { ...counts, folder: this.source.displayName } };
  }

  private async history(target: string): Promise<Staged> {
    if (!existsSync(target)) throw new Error('this profile has no history yet that could take them: open a page in it once, close its browser and import again');
    const source = await this.copyOfSource('history'), file = join(this.scratch.folder, 'History');
    settleDatabase(target);
    await copyFile(target, file);
    return { file, report: await inThread<typeof mergeHistoryOf>(DATABASES, 'mergeHistoryOf', source, file, [...this.domains]) };
  }

  // -------------------------------------------------------------------------------- site storage, in the running browser
  async storage(jar: object): Promise<{ origins: SiteReport[]; skipped: Skip[] }> {
    const context = jar as Partial<BrowserContext>, origins: SiteReport[] = [];
    if (typeof context.newPage !== 'function') return { origins, skipped: [...this.skipped, ...this.sites.map(({ origin }) => ({ domain: origin, reason: 'this profile\'s browser takes no site storage from Waymark (desktop app profile)' }))] };
    for (const site of this.sites) {
      try { origins.push(await this.placeSite(jar as BrowserContext, site)); } catch (error) { this.skipped.push({ domain: site.origin, reason: `${because(error)}. Its storage in this profile is as it was` }); }
    }
    return { origins, skipped: this.skipped };
  }

  private async placeSite(context: BrowserContext, { origin, local, session, databases }: Site): Promise<SiteReport> {
    if (databases.length) {
      const open = context.pages().find(page => !page.isClosed() && page.url().startsWith(`${origin}/`));
      if (open) throw new Error(`the site is open in ${this.s.ids.has(open) ? `page ${this.s.ids.get(open)}` : 'a tab'} of this profile and holds its databases; close it and import again`);
    }
    const page = await blankPageOf(context, origin, page => this.s.helperPages.add(page));
    try { await this.replace(page, local ?? [], databases); } finally { await page.close().catch(() => undefined); }
    return { origin, keys: local?.length ?? 0, ...(databases.length ? { databases: databases.map(({ name, records, left }) => ({ name, records, ...(left ? { left } : {}) })) } : {}),
      ...(session ? { session: await this.placeSession(context, origin, session) } : {}) };
  }

  /** Puts the site's items and databases in, or everything back as it was. */
  private async replace(page: Page, items: StorageItems['items'], databases: SavedDatabase[]): Promise<void> {
    const there = databases.length ? await databasesOf(page) : [], before = new Map<string, SavedDatabase>();
    for (const [at, { name }] of databases.entries()) {
      if (!there.includes(name)) continue;
      const saved = await saveDatabase(page, name, join(this.scratch.folder, `before-${at}`));
      if (saved.left) throw new Error(`the database ${name} that this profile has already could not be put back if something went wrong (${Object.keys(saved.left).join('; ')})`);
      before.set(name, saved);
    }
    const had = await page.evaluate(() => Object.entries(localStorage)), begun: string[] = [];
    try {
      for (const database of databases) { begun.push(database.name); await loadDatabase(page, database); }
      await page.evaluate(entries => { for (const [key, value] of entries) localStorage.setItem(key, value); }, items);
    } catch (error) {
      await page.evaluate(entries => { localStorage.clear(); for (const [key, value] of entries) localStorage.setItem(key, value); }, had);
      for (const name of begun) { const old = before.get(name); await (old ? loadDatabase(page, old) : dropDatabase(page, name)); }
      throw error;
    }
  }

  /** Session Storage is a tab's: a tab that stays open at the site has it, for whoever asked to go on in. */
  private async placeSession(context: BrowserContext, origin: string, items: StorageItems['items']): Promise<SiteReport['session'] | undefined> {
    const { id } = await this.s.ops.tabs('new', undefined, undefined, { profile: this.profile }) as { id: number }, page = this.s.page(id);
    await makeBlank(context, page, origin);
    await page.evaluate(entries => { for (const [key, value] of entries) sessionStorage.setItem(key, value); }, items);
    return { keys: items.length, page: id };
  }
}

/** What an import that was killed between two renames left: the file is put back where it is missing. */
function putBack(folder: string, name: string): void {
  if (!existsSync(folder)) return;
  for (const left of readdirSync(folder)) {
    if (!left.startsWith(`${name}.`) || !/\.(?:restore-rollback-)?import-\d+$/.test(left)) continue;
    const path = join(folder, left);
    if (left.includes('restore-rollback') && !existsSync(join(folder, name))) atomicRenameSync(path, join(dirname(path), name)); else rmSync(path, { force: true });
  }
}
