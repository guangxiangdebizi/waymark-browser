import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type BrowserContext } from 'playwright-core';
import { engineRegistry, sameExecutable } from '../engine/EngineProviderRegistry.js';
import { blankPageOf, databasesOf, saveDatabase, type SavedDatabase } from './idbTransfer.js';
import { NotCopied, copyOutAside } from './sourceFiles.js';
import { wantedOrigin } from './siteStorage.js';

/**
 * IndexedDB from another browser's profile (#87). Its files have more than one form and hold values as V8 writes them, so
 * a browser reads them: one without a window and without a network, in a folder that has a copy of these databases and
 * nothing else. A profile is only read by a browser that is as new as the one that wrote it.
 */
interface Reader { exe: string; major?: number }
export async function readerFor(browser: string, wrote: number | undefined, configured?: string): Promise<Reader> {
  const found: Array<Reader & { id: string }> = [];
  const providers = engineRegistry.list();
  for (const { id, family, userSupplied } of providers) {
    // An opt-in per-profile binary must never inherit access to unrelated site data.
    if (userSupplied) continue;
    const exe = family === 'chromium' ? engineRegistry.detect(id, id === 'chromium' ? configured : undefined) : undefined;
    if (!exe || providers.some(p => p.integrity && sameExecutable(p.integrity.path, exe))) continue;
    const probe = await engineRegistry.probe(id, exe).catch(() => undefined);
    if (probe) found.push({ id, exe, major: probe.major });
  }
  const own = found.find(({ id }) => id === browser) ?? found.sort((a, b) => (b.major ?? 0) - (a.major ?? 0))[0];
  if (!own) throw new NotCopied('no Chrome, Edge or Chromium is installed that could read its databases');
  if (wrote && own.major && own.major < wrote) throw new NotCopied(`version ${wrote} wrote its databases, and the newest browser here that could read them is version ${own.major}`);
  return own;
}

/** The version that used a user-data folder last. */
export function lastVersion(userDataDir: string): number | undefined {
  try { return Number(/^(\d+)\./.exec(readFileSync(join(userDataDir, 'Last Version'), 'utf8').trim())?.[1]) || undefined; } catch { return undefined; }
}

/** The names of a profile's IndexedDB folders say of which site they are: https_example.com_0.indexeddb.leveldb, or https_example.com_0. */
export function databaseFolders(profileDir: string, domains: readonly string[]): Map<string, string[]> {
  const wanted = wantedOrigin(domains), found = new Map<string, string[]>();
  let names: string[] = [];
  try { names = readdirSync(join(profileDir, 'IndexedDB')); } catch { /* it has none */ }
  for (const name of names) {
    const [, scheme, host, port] = /^(https?)_(.+)_(\d+)(?:\.indexeddb\.(?:leveldb|blob))?$/.exec(name) ?? [];
    if (!scheme) continue;
    // An address in IPv6 notation is written with "_" for ":".
    const address = `${scheme}://${/^\[.*\]$/.test(host) ? host.replaceAll('_', ':') : host}${port === '0' ? '' : `:${port}`}`;
    if (!wanted(address)) continue;
    const { origin } = new URL(address);
    found.set(origin, [...found.get(origin) ?? [], `IndexedDB/${name}`]);
  }
  return found;
}

const START_MS = 30_000;
export interface SiteDatabases { origin: string; databases: SavedDatabase[] }

/** Reads the databases of the named sites into files of `folder`. A site whose files cannot be copied is told to `without`; the others still come. */
export async function readDatabases(source: { profileDir: string; userDataDir: string; browser: string }, folders: Map<string, string[]>, folder: string, without: (origin: string, error: unknown) => void, configured?: string): Promise<SiteDatabases[]> {
  const { exe } = await readerFor(source.browser, lastVersion(source.userDataDir), configured), userDir = join(folder, 'reader');
  const origins: string[] = [];
  for (const [origin, paths] of folders) {
    try { await copyOutAside(source.profileDir, paths, join(userDir, 'Default')); origins.push(origin); } catch (error) { without(origin, error); }
  }
  if (!origins.length) return [];
  let context: BrowserContext | undefined;
  try {
    const start = () => chromium.launchPersistentContext(userDir, { executablePath: exe, headless: true, timeout: START_MS, args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--disable-extensions', '--disable-sync'] });
    // On a busy computer a browser now and then does not come up. It is a small one: a second one is quicker than waiting.
    context = await start().catch(start);
    const sites: SiteDatabases[] = [];
    let number = 0;
    for (const origin of origins) {
      const page = await blankPageOf(context, origin), databases: SavedDatabase[] = [];
      try { for (const name of await databasesOf(page)) databases.push(await saveDatabase(page, name, join(folder, `database-${++number}`))); } finally { await page.close().catch(() => undefined); }
      if (databases.length) sites.push({ origin, databases });
    }
    return sites;
  } finally { await context?.close().catch(() => undefined); }
}
