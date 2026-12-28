import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { AppConfig } from './options.js';
import { settingsCandidates } from './settingsProvenance.js';

type Raw = Record<string, any> | null;

/**
 * Settings that hold without a restart, besides the profiles (SettingsSync.ts): how many modules run side by side
 * (modulesAtOnce.ts) and the hashes of trusted code. The files are read again only when one of them has changed, which costs a stat
 * call each; `apply` hears what they hold now. While somebody is still writing one, what runs stays, and the next look
 * reads it.
 */
export function followFiles(files: () => string[], apply: (raws: Raw[]) => void): () => void {
  const stamp = () => files().map(file => { try { const { mtimeMs, size } = statSync(file); return `${mtimeMs} ${size}`; } catch { return ''; } }).join('|');
  let seen = stamp();
  return () => {
    const now = stamp();
    if (now === seen) return;
    let raws: Raw[];
    try { raws = files().filter(file => existsSync(file)).map(file => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as Raw); } catch { return; }
    seen = now;
    apply(raws);
  };
}

const HASH = /^[0-9a-f]{64}$/i;
/** The hashes among these values; whatever else stands in the list trusts nothing. */
export const moduleHashes = (value: unknown[]): string[] => value.filter((hash): hash is string => typeof hash === 'string' && HASH.test(hash));

/** The files a start reads, in the order they apply. One that did not exist then counts from the day it does. */
const layersOf = (config: Pick<AppConfig, 'settingsFile' | 'mode' | 'configProvenance'>) => [...new Set([...config.configProvenance?.sources ?? [], ...settingsCandidates(config)].map(file => resolve(file)))];

/**
 * The hashes of workflow code this user trusts, as the files name them now. They mean what they mean at a start: the last
 * file with a list decides, and a hash taken out of it is trusted no longer. `changed` hears of every other list.
 */
export function followTrustedModules(config: Pick<AppConfig, 'ecosystem' | 'settingsFile' | 'mode' | 'configProvenance'>, changed: (now: string[], before: string[]) => void = () => undefined): () => string[] {
  const listed = (raws: Raw[]) => { const lists = raws.map(raw => raw?.ecosystem?.trustedModules).filter(Array.isArray); return lists.length ? moduleHashes(lists.at(-1)!) : []; };
  const read = () => layersOf(config).filter(file => existsSync(file)).map(file => { try { return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as Raw; } catch { return null; } });
  let before = listed(read());
  const look = followFiles(() => layersOf(config), raws => {
    const now = listed(raws);
    // Another setting was saved: the list is the one that holds.
    if (isDeepStrictEqual(now, before)) return;
    const was = before;
    before = now;
    config.ecosystem = { ...config.ecosystem, trustedModules: now };
    changed(now, was);
  });
  return () => { look(); return config.ecosystem?.trustedModules ?? []; };
}
