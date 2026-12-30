import type { Owner } from '../adapters/types.js';
import type { Endpoints } from './compile.js';
import { evidenceFor, type ChangeRow, type ExecIn, type FactRequest, type SiteEvidence, type SiteState } from './evidence.js';
import { SITES, type Site } from './rawManifest.js';
import type { SiteStates } from './rules.js';
import { SiteProxy, type ProxyOptions } from './siteProxy.js';
import { CookieJar, logIn, SiteClient } from './siteSession.js';
import { SITE_SPECS } from './sites.js';
import type { PoolSeed, ReplicaInfo, SiteLease, SitePool } from './sitePool.js';

/**
 * The deployed sites of one lease, from nothing to "ready for the attempt" (review r6 §5.1 环境). Order, the same for the
 * lock (lock.ts), an attempt (adapters/webarena.ts) and the judge's copy: entries open first (their addresses are what
 * the sites are told and the task texts name) → copies start and answer → the account logs in → the change log goes in
 * and its position is noted → the initial state is read. Everything after that position is the attempt's.
 */

export type EntryOptions = (site: Site, jar: CookieJar) => Omit<ProxyOptions, 'spec' | 'jar'>;

/** One set of entries and, once bound, the copies behind them. */
export class SiteEntries {
  readonly proxies = new Map<Site, SiteProxy>();
  readonly jars = new Map<Site, CookieJar>();

  static async open(sites: readonly Site[], options: EntryOptions, opened: (site: Site, origin: string) => void = () => undefined): Promise<SiteEntries> {
    const out = new SiteEntries();
    try {
      for (const site of sites) {
        const jar = new CookieJar(), proxy = new SiteProxy({ spec: SITE_SPECS[site], jar, ...options(site, jar) });
        out.jars.set(site, jar); out.proxies.set(site, proxy);
        opened(site, await proxy.open());
      }
      return out;
    } catch (err) { await out.retire().catch(() => undefined); throw err; }
  }

  origins(): Partial<Record<Site, string>> { return Object.fromEntries([...this.proxies].map(([site, p]) => [site, p.origin])); }

  /** Logs in on every site that has an account (through the copy, under the entry's address), then opens the entries. */
  async bind(replicas: readonly ReplicaInfo[]): Promise<Record<string, string | null>> {
    const principals: Record<string, string | null> = {};
    for (const r of replicas) {
      const login = SITE_SPECS[r.site].login, proxy = this.proxies.get(r.site)!;
      principals[r.site] = login ? await logIn(new SiteClient(r.origin, proxy.origin, this.jars.get(r.site)!), login) : null;
      proxy.bind(r.origin);
    }
    return principals;
  }

  /** Closes every entry; rejects when one could not be closed (after trying all of them). */
  async retire(): Promise<void> {
    const failed: string[] = [];
    for (const [site, p] of this.proxies) { try { await p.retire(); } catch (err) { failed.push(`${site}: ${(err as Error).message}`); } }
    if (failed.length) throw new Error(failed.join('; '));
  }
}

/** What reads the sites' own data, for the live copies or the frozen ones. */
export class SiteData {
  private readonly readers = new Map<Site, SiteEvidence | null>();
  constructor(private readonly sites: readonly Site[], exec: (site: Site) => ExecIn, private readonly positions = new Map<Site, number>()) {
    for (const site of sites) this.readers.set(site, evidenceFor(SITE_SPECS[site], exec(site)));
  }

  async install(): Promise<Map<Site, number>> {
    for (const [site, reader] of this.readers) if (reader) { await reader.install(); this.positions.set(site, await reader.position()); }
    return new Map(this.positions);
  }

  /** Changes of one site since `from` (default: since the attempt began); null: the site has no change log. */
  changes(site: Site, from?: number): Promise<ChangeRow[]> | null {
    const reader = this.readers.get(site);
    return reader ? reader.changesSince(from ?? this.positions.get(site) ?? 0) : null;
  }

  async states(facts: ReadonlyMap<Site, readonly FactRequest[]>, imageIds: Record<string, string>, principals: Record<string, string | null>, withChanges: boolean): Promise<SiteStates> {
    const sites: SiteStates['sites'] = {};
    for (const site of this.sites) {
      const reader = this.readers.get(site), principal = principals[site] ?? null;
      const state: SiteState = { image_id: imageIds[site], ...(reader ? await reader.read(facts.get(site) ?? [], principal) : { schema_sha256: '', principal, counts: {}, facts: {} }) };
      sites[site] = withChanges ? { ...state, changes: (await this.changes(site)) ?? [] } : state;
    }
    return { schema: 'wm-site-state/1', sites };
  }
}

export interface OpenSites { lease: SiteLease; entries: SiteEntries; data: SiteData; principals: Record<string, string | null>; image_ids: Record<string, string>; /** Position of each site's change log when the attempt began. */ positions: Map<Site, number> }

/** Opens a lease's sites; on any failure everything opened is closed again and the error says which step failed. */
export async function openSites(o: { pool: SitePool; owner: Owner; lease_id: string; sites: Site[]; seed: PoolSeed; entry: EntryOptions; opened?: (site: Site, origin: string) => void; started?: (replica: ReplicaInfo) => void }): Promise<OpenSites> {
  const entries = await SiteEntries.open(o.sites, o.entry, o.opened);
  let lease: SiteLease | undefined;
  try {
    lease = await o.pool.acquire(o.owner, o.sites, o.pool.revision, o.seed, { lease_id: o.lease_id, public_origins: entries.origins() });
    const held = lease, replicas = lease.replicas();
    replicas.forEach(r => o.started?.(r));
    const principals = await entries.bind(replicas);
    const data = new SiteData(replicas.map(r => r.site), site => (argv, options) => held.exec(site, argv, options));
    const positions = await data.install();
    return { lease, entries, data, principals, positions, image_ids: Object.fromEntries(replicas.map(r => [r.site, r.image_id])) };
  } catch (err) {
    await entries.retire().catch(() => undefined);
    const released = await lease?.release();
    throw new Error(`${(err as Error).message}${released && !released.clean ? ` (and its copies could not be removed: ${released.quarantine_reason})` : ''}`);
  }
}

/** Where each site of the task texts is found: the lease's entries, and refusing endpoints for every other site. */
export function endpointsOf(origins: Partial<Record<Site, string>>, lease: SiteLease): Endpoints {
  const pool = lease.endpoints();
  return Object.fromEntries(SITES.map(site => [site, { origin: origins[site] ?? pool[site].origin, deployed: origins[site] !== undefined, ...(SITE_SPECS[site].base_path ? { base_path: SITE_SPECS[site].base_path } : {}) }])) as Endpoints;
}
