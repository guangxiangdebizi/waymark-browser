import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ExtractRequest } from '../../browser/perception/extractSpec.js';
import { atomicWriteFileSync } from '../../core/atomicWrite.js';
import { parseManifest, type PackageManifest } from '../../core/plaza/manifest.js';
import { EXTRACTION_NAME, type SiteExtraction, type SitePackRef } from '../../core/plaza/sitePack.js';
import { usage, WaymarkError } from '../../errors.js';
import { MANIFEST_FILE } from './sources.js';

/** Values to read from a site, by name (#186): where they are kept, and what `read` is asked for. */
export interface NamedExtraction { name: string; pack: string; version: number; lastVerified?: string; request: ExtractRequest }
export interface SavedExtraction { name: string; pack: string; version: number; /** It took the place of an earlier one. */ replaced?: number }

const originOf = (url: string): string | undefined => { try { const { protocol, origin } = new URL(url); return /^https?:$/.test(protocol) ? origin : undefined; } catch { return undefined; } };
const today = () => new Date().toISOString().slice(0, 10);
const asked = ({ each, fields, key, whole }: Pick<SiteExtraction, 'each' | 'fields' | 'key' | 'whole'>) => JSON.stringify([each, fields, key, whole]);

/**
 * The extractions of the site packs, and those that agents saved. An agent installs nothing (registry.ts), and a pack that
 * is installed or built in is not changed under a person's hands: what agents save goes into a pack of its own for each
 * site, `own.<host>`. It holds nothing but selectors, which only read, so it counts at once. It is a package like any
 * other, which a person can look at, install, or put into a folder for others.
 */
export class SiteExtractions {
  constructor(readonly root: string, private readonly packs: () => SitePackRef[], private readonly audit?: { record(event: Record<string, unknown>): unknown }) {}

  /** Everything there is for the site of this address: what was saved here first, then the packs in force. */
  of(url: string): NamedExtraction[] {
    const origin = originOf(url), found = new Map<string, NamedExtraction>();
    if (!origin) return [];
    const own = this.own(origin);
    for (const { id, sitePack } of [...own?.sitePack ? [{ id: own.id, sitePack: own.sitePack }] : [], ...this.packs().filter(({ sitePack: { origins } }) => origins.includes(origin))]) {
      for (const [name, { path: _path, version, lastVerified, ...request }] of Object.entries(sitePack.extractions ?? {})) if (!found.has(name)) found.set(name, { name, pack: id, version, ...(lastVerified ? { lastVerified } : {}), request });
    }
    return [...found.values()];
  }

  find(url: string, name: string): NamedExtraction {
    const all = this.of(url), found = all.find(item => item.name === name);
    if (found) return found;
    throw new WaymarkError('USAGE', `Nothing is saved as ${JSON.stringify(name)} for ${originOf(url) ?? 'this page'}. ${all.length ? `There is: ${all.map(item => item.name).join(', ')}.` : 'Read it once with fields and pass the name along: then it is saved.'}`, { reason: 'EXTRACTION_UNKNOWN', name, names: all.map(item => item.name) });
  }

  /** Keeps what has just been read for the site of the page. The same request again only gets the date of today; another one is the next version. */
  save(url: string, name: string, request: ExtractRequest, layout: string | undefined, askedFor?: string): SavedExtraction {
    const origin = originOf(url);
    if (!origin) throw usage('Values can be saved for a page with an http(s) address.');
    // An address that leads to the site from elsewhere, as example.com to www.example.com, is found as well.
    const origins = [origin, originOf(askedFor ?? '') ?? origin], before = this.own(origin), known = before?.sitePack?.extractions?.[name], { each, fields, key, whole } = request;
    const next = { ...(each === undefined ? {} : { each }), fields, ...(key ? { key } : {}), ...(whole ? { whole } : {}) } as SiteExtraction, same = known && asked(known) === asked(next);
    const version = same ? known.version : (known?.version ?? 0) + 1, id = this.idOf(origin), folder = join(this.root, id);
    const manifest = parseManifest({
      kind: 'site-pack', id, version: this.after(before?.version, same ? 'same' : known ? 'patch' : 'minor'), name: new URL(origin).host, description: `Values to read from ${new URL(origin).host}, saved while working there.`, author: 'saved by agents',
      sitePack: { ...before?.sitePack, origins: [...new Set([...before?.sitePack?.origins ?? [], ...origins])], lastVerified: today(),
        extractions: { ...before?.sitePack?.extractions, [name]: { ...next, ...(layout ? { layout } : {}), path: new URL(url).pathname.slice(0, 400), version, lastVerified: today() } } }
    }, `site pack ${id}`, { own: true });
    mkdirSync(folder, { recursive: true });
    // The version before stays beside it, to go back to.
    if (before && !same) atomicWriteFileSync(join(folder, `${before.version}.json`), JSON.stringify(before, null, 2) + '\n');
    atomicWriteFileSync(join(folder, MANIFEST_FILE), JSON.stringify(manifest, null, 2) + '\n');
    this.audit?.record({ action: 'site_pack.extraction_saved', status: 'info', detail: { pack: id, name, version, fields: Object.keys(fields).length } });
    return { name, pack: id, version, ...(known && !same ? { replaced: known.version } : {}) };
  }

  private own(origin: string): PackageManifest | undefined {
    const read = (id: string) => {
      const file = join(this.root, id, MANIFEST_FILE);
      return existsSync(file) ? parseManifest(JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')), file, { own: true }) : undefined;
    }, first = read(this.idOf(origin));
    if (first || !existsSync(this.root)) return first;
    for (const id of readdirSync(this.root)) { const manifest = read(id); if (manifest?.sitePack?.origins.includes(origin)) return manifest; }
    return undefined;
  }
  /** The scheme and the port belong to the site, so they are in the name where they are not the usual ones. */
  private idOf(origin: string): string { const { protocol, host } = new URL(origin); return `own.${host.replace(/[^a-z0-9.-]/g, '-')}${protocol === 'http:' ? '.http' : ''}`; }
  private after(version: string | undefined, change: 'same' | 'patch' | 'minor'): string {
    if (!version) return '1.0.0';
    const [major, minor, patch] = version.split('.').map(Number);
    return change === 'same' ? version : change === 'patch' ? `${major}.${minor}.${patch + 1}` : `${major}.${minor + 1}.0`;
  }
}

/** A name for `read {as}` and what is to be kept under it, checked before the page is read for it. */
export function checkSaving(name: string, { whole }: Pick<ExtractRequest, 'whole'>): void {
  if (!EXTRACTION_NAME.test(name)) throw usage('as is a name of up to 60 letters, digits, spaces, dots and dashes.', { as: 'products' });
  if (typeof whole === 'string' && /^e\d+$/.test(whole)) throw usage(`whole: ${JSON.stringify(whole)} is a ref, which is only good for this page as it is now. To save this, name what scrolls by a selector, or pass whole: true.`, { whole: '#results' });
}
