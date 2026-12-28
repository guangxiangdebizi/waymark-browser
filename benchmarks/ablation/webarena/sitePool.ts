import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import type { Owner } from '../adapters/types.js';
import type { Endpoints } from './compile.js';
import { SITES, type Site } from './rawManifest.js';
import { startRejectingEndpoint, type RejectedHit, type RejectingEndpoint } from './rejecting.js';

/**
 * Site pool (review r6 §5.1, §6.2). Question: which copy of which sites does one attempt use, and is it the locked
 * revision in its initial state? Invariants:
 * - One attempt per copy: a site copy is created for one lease from the locked image and destroyed at release (the
 *   official rebuild principle, applied per attempt); it is never reused, restarted or pruned in bulk.
 * - A multi-site task gets all its sites or none: a failure half way removes what was created.
 * - Every site the task does not get answers from a distinct refusing local endpoint (rejecting.ts), never a public host.
 * - The revision asked for must be the pool's locked revision; another one is refused before anything is created.
 * - A release that cannot prove it removed exactly what it created quarantines the pool: no further lease.
 * The Docker-backed pool drives the docker CLI through an injected runner (argv arrays, never a shell); offline it is
 * exercised only with a fake runner (benchmarks/ablation/test/ablation_webarena_pool.test.ts). Seeds: a WebArena task has one initial
 * state, so only seed position 0 exists (webarenaSeed).
 */

/** Review r6 §5.1 Seed. */
export interface PoolSeed { task_id: string; position: number; official_seed: number | string | null; order: number; occurrence: number }

export interface ReplicaInfo { site: Site; replica_id: string; image_id: string; origin: string; created_at: string }

export interface SiteLease {
  readonly lease_id: string;
  readonly owner: Owner;
  readonly sites: Site[];
  readonly revision: string;
  readonly seed: PoolSeed;
  /** Every site's endpoint: this lease's own copy for its sites, a refusing endpoint for the others. */
  endpoints(): Endpoints;
  replicas(): ReplicaInfo[];
  /** Requests that reached a refusing endpoint (missing_dependency evidence). */
  missingDependencyHits(): RejectedHit[];
  release(): Promise<{ clean: boolean; quarantine_reason?: string }>;
}

export interface SitePool {
  acquire(owner: Owner, sites: Site[], revision: string, seed: PoolSeed): Promise<SiteLease>;
  readonly revision: string;
  readonly quarantined: string | null;
}

/** WebArena tasks have one initial state: position 0, no official seed (decision 7 mapping for this benchmark). */
export function webarenaSeed(taskId: string, position: number, order: number): PoolSeed {
  if (position !== 0) throw new Error(`WebArena task ${taskId} has one initial state; seed position ${position} does not exist`);
  return { task_id: taskId, position: 0, official_seed: null, order, occurrence: 0 };
}

/** Shared lease logic; subclasses create and destroy the copies. */
export abstract class BaseSitePool implements SitePool {
  private quarantineReason: string | null = null;
  private readonly held = new Set<Site>();

  constructor(readonly revision: string, private readonly deployable: readonly Site[]) {}

  get quarantined(): string | null { return this.quarantineReason; }
  protected quarantine(reason: string): void { this.quarantineReason ??= reason; }

  protected abstract create(site: Site, leaseId: string, owner: Owner): Promise<ReplicaInfo>;
  /** Removes exactly this replica; throws when that cannot be proven. */
  protected abstract destroy(replica: ReplicaInfo, leaseId: string): Promise<void>;

  async acquire(owner: Owner, sites: Site[], revision: string, seed: PoolSeed): Promise<SiteLease> {
    if (this.quarantineReason) throw new Error(`site pool is quarantined (${this.quarantineReason}); no lease`);
    if (revision !== this.revision) throw new Error(`site pool holds revision ${this.revision}, not ${revision}; nothing was created`);
    const want = [...new Set(sites)].sort() as Site[];
    if (!want.length || want.some(site => !SITES.includes(site))) throw new Error(`unknown site in ${JSON.stringify(sites)}`);
    const absent = want.filter(site => !this.deployable.includes(site));
    if (absent.length) throw new Error(`sites ${absent.join(', ')} are not deployed in this pool; the task is missing_dependency, nothing was created`);
    const busy = want.filter(site => this.held.has(site));
    if (busy.length) throw new Error(`sites ${busy.join(', ')} are leased to another attempt; one attempt per copy`);
    for (const site of want) this.held.add(site);
    const leaseId = `pl-${randomUUID()}`, created: ReplicaInfo[] = [], refusing: RejectingEndpoint[] = [];
    try {
      for (const site of want) created.push(await this.create(site, leaseId, owner));
      for (const site of SITES) if (!want.includes(site)) refusing.push(await startRejectingEndpoint(site));
    } catch (err) {
      await this.cleanup(created, refusing, leaseId);
      for (const site of want) this.held.delete(site);
      throw new Error(`acquire failed, everything created was removed: ${(err as Error).message}`);
    }
    return this.lease(leaseId, owner, want, revision, seed, created, refusing);
  }

  private async cleanup(created: ReplicaInfo[], refusing: RejectingEndpoint[], leaseId: string): Promise<string | null> {
    let problem: string | null = null;
    for (const replica of created) {
      try { await this.destroy(replica, leaseId); } catch (err) { problem ??= `${replica.site} ${replica.replica_id}: ${(err as Error).message}`; }
    }
    for (const endpoint of refusing) await endpoint.close();
    if (problem) this.quarantine(`cleanup failed: ${problem}`);
    return problem;
  }

  private lease(leaseId: string, owner: Owner, sites: Site[], revision: string, seed: PoolSeed, created: ReplicaInfo[], refusing: RejectingEndpoint[]): SiteLease {
    let released: Promise<{ clean: boolean; quarantine_reason?: string }> | null = null;
    const endpoints = Object.fromEntries([
      ...created.map(r => [r.site, { origin: r.origin, deployed: true }] as const),
      ...refusing.map(e => [e.site, { origin: e.origin, deployed: false }] as const)
    ]) as Endpoints;
    return {
      lease_id: leaseId, owner, sites, revision, seed,
      endpoints: () => structuredClone(endpoints),
      replicas: () => created.map(r => ({ ...r })),
      missingDependencyHits: () => refusing.flatMap(e => e.hits()),
      release: () => released ??= (async () => {
        const problem = await this.cleanup(created, refusing, leaseId);
        for (const site of sites) if (!problem) this.held.delete(site);
        return problem ? { clean: false, quarantine_reason: problem } : { clean: true };
      })()
    };
  }
}

/** A pool for offline tests: replicas are names and given origins; nothing is started except the refusing endpoints. */
export class FakeSitePool extends BaseSitePool {
  readonly log: string[] = [];
  private n = 0;
  constructor(revision: string, private readonly origins: Partial<Record<Site, string>>, private readonly faults: { createFails?: Site; destroyFails?: Site } = {}) {
    super(revision, Object.keys(origins) as Site[]);
  }
  protected async create(site: Site, leaseId: string): Promise<ReplicaInfo> {
    if (this.faults.createFails === site) throw new Error(`fake create of ${site} failed`);
    const replica = { site, replica_id: `fake-${site}-${++this.n}`, image_id: `fake-image-${site}`, origin: this.origins[site]!, created_at: new Date().toISOString() };
    this.log.push(`create ${replica.replica_id} for ${leaseId}`);
    return replica;
  }
  protected async destroy(replica: ReplicaInfo, leaseId: string): Promise<void> {
    if (this.faults.destroyFails === replica.site) throw new Error(`fake destroy of ${replica.replica_id} failed`);
    this.log.push(`destroy ${replica.replica_id} of ${leaseId}`);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Docker-backed pool (written; verified only with a fake runner offline; see README "WebArena on Docker")

export type CommandRunner = (argv: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
export type ReadinessProbe = (origin: string, image: DockerSiteImage) => Promise<{ ready: boolean; detail: string }>;

export interface DockerSiteImage {
  /** The image id as loaded (docker image inspect .Id), never a tag: tags can be overwritten by another load. */
  image_id: string;
  container_port: number;
  ready_path: string;
  /** Text the ready page must contain (a 200 from some other server is not this site). */
  ready_marker: string;
}

export interface DockerPoolOptions {
  context: string;
  revision: string;
  images: Partial<Record<Site, DockerSiteImage>>;
  runner: CommandRunner;
  probe: ReadinessProbe;
  readiness?: { interval_ms: number; timeout_ms: number };
  allocatePort?: () => Promise<number>;
  sleep?: (ms: number) => Promise<void>;
}

const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
const CONTAINER_ID = /^[0-9a-f]{64}$/;

export async function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { const { port } = server.address() as { port: number }; server.close(() => resolve(port)); });
  });
}

interface Inspected { Id: string; Image: string; Config: { Labels: Record<string, string> | null }; Mounts: Array<{ Type: string; Name?: string; Source?: string }>; State?: { Running?: boolean } }

export class DockerSitePool extends BaseSitePool {
  constructor(private readonly options: DockerPoolOptions) {
    super(options.revision, Object.keys(options.images) as Site[]);
    for (const [site, image] of Object.entries(options.images)) {
      if (!IMAGE_ID.test(image!.image_id)) throw new Error(`${site}: image_id must be a full sha256 image id, got ${JSON.stringify(image!.image_id)}`);
    }
    if (!/^[A-Za-z0-9._-]+$/.test(options.context)) throw new Error('docker context name');
  }

  private async docker(args: string[]): Promise<string> {
    const argv = ['--context', this.options.context, ...args];
    const result = await this.options.runner(argv);
    if (result.code !== 0) throw new Error(`docker ${args[0]} exited ${result.code}: ${result.stderr.trim().slice(0, 200)}`);
    return result.stdout.trim();
  }

  private async inspect(id: string): Promise<Inspected> {
    const text = await this.docker(['inspect', '--type', 'container', '--format', '{{json .}}', id]);
    return JSON.parse(text) as Inspected;
  }

  /** The container must be exactly this lease's: same id, locked image, owner label, no named volume or bind mount. */
  private checkOwned(info: Inspected, replica: { replica_id: string; image_id: string }, leaseId: string): void {
    if (info.Id !== replica.replica_id) throw new Error(`inspect returned ${info.Id}, not ${replica.replica_id}`);
    if (info.Image !== replica.image_id) throw new Error(`container runs ${info.Image}, not the locked ${replica.image_id}`);
    if (info.Config?.Labels?.['wm146.lease'] !== leaseId) throw new Error(`container ${info.Id} is not labelled for lease ${leaseId}`);
    const foreign = (info.Mounts ?? []).filter(m => m.Type !== 'volume' || !m.Name || !CONTAINER_ID.test(m.Name));
    if (foreign.length) throw new Error(`container ${info.Id} has a named volume or bind mount (${foreign.map(m => m.Type).join(', ')}); its ownership and restore plan must be checked first`);
  }

  protected async create(site: Site, leaseId: string, owner: Owner): Promise<ReplicaInfo> {
    const image = this.options.images[site]!;
    const port = await (this.options.allocatePort ?? freeLoopbackPort)();
    const name = `wm146-${site.replace('_', '-')}-${leaseId.slice(3, 15)}`;
    const id = await this.docker(['run', '--pull=never', '--name', name, '--label', `wm146.lease=${leaseId}`, '--label', `wm146.attempt=${owner.attempt_id}`, '--label', `wm146.site=${site}`, '--publish', `127.0.0.1:${port}:${image.container_port}`, '--detach', image.image_id]);
    if (!CONTAINER_ID.test(id)) throw new Error(`docker run did not return a container id: ${JSON.stringify(id.slice(0, 80))}`);
    const replica: ReplicaInfo = { site, replica_id: id, image_id: image.image_id, origin: `http://127.0.0.1:${port}`, created_at: new Date().toISOString() };
    try {
      this.checkOwned(await this.inspect(id), replica, leaseId);
      await this.waitReady(replica, image);
    } catch (err) {
      await this.destroy(replica, leaseId).catch(e => this.quarantine(`could not remove ${id} after a failed start: ${(e as Error).message}`));
      throw err;
    }
    return replica;
  }

  private async waitReady(replica: ReplicaInfo, image: DockerSiteImage): Promise<void> {
    const { interval_ms, timeout_ms } = this.options.readiness ?? { interval_ms: 2000, timeout_ms: 180_000 };
    const sleep = this.options.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
    let last = 'not probed';
    for (let waited = 0; waited <= timeout_ms; waited += interval_ms) {
      const probe = await this.options.probe(replica.origin, image);
      if (probe.ready) return;
      last = probe.detail;
      await sleep(interval_ms);
    }
    throw new Error(`${replica.site} not ready after ${timeout_ms} ms (a running container is not a ready site): ${last}`);
  }

  protected async destroy(replica: ReplicaInfo, leaseId: string): Promise<void> {
    this.checkOwned(await this.inspect(replica.replica_id), replica, leaseId);
    await this.docker(['stop', replica.replica_id]);
    await this.docker(['rm', '-v', replica.replica_id]);
  }
}

/** The default readiness probe: GET origin+path is 200 and the body contains the site's marker. */
export const httpReadiness: ReadinessProbe = async (origin, image) => {
  try {
    const response = await fetch(origin + image.ready_path, { signal: AbortSignal.timeout(5000), redirect: 'manual' });
    const body = await response.text();
    return response.status === 200 && body.includes(image.ready_marker) ? { ready: true, detail: 'ok' } : { ready: false, detail: `HTTP ${response.status}, marker ${body.includes(image.ready_marker) ? 'present' : 'absent'}` };
  } catch (err) {
    return { ready: false, detail: (err as Error).name };
  }
};
