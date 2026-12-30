import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import type { Owner } from '../adapters/types.js';
import type { Endpoints } from './compile.js';
import { httpCall } from './http.js';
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
 * - The lease id is known before anything is created and is a label on every container and image of the lease, so what a
 *   killed session left behind is found by that id alone and removed by the next one (reclaim).
 * - The end state is copied, not shared: freeze() stops the attempt's own copy, commits it and starts another container
 *   from that image (the official evaluator navigates and clicks; it must not touch the attempt's copy).
 * The Docker-backed pool drives the docker CLI through an injected runner (argv arrays, never a shell); the tests give it
 * recorded answers (ablation_webarena_pool.test.ts) or a stand-in engine (test/substitute/docker.mjs). Seeds: a WebArena task has one initial
 * state, so only seed position 0 exists (webarenaSeed).
 */

/** Review r6 §5.1 Seed. */
export interface PoolSeed { task_id: string; position: number; official_seed: number | string | null; order: number; occurrence: number }

export interface ReplicaInfo { site: Site; replica_id: string; image_id: string; origin: string; created_at: string }

/** What the caller fixes before anything is created: the lease id (journaled first) and each site's public address. */
export interface AcquireOptions { lease_id?: string; public_origins?: Partial<Record<Site, string>> }

/** Copies of the lease's sealed end state, one per site; origin is the copy's own port. */
export interface FrozenCopies {
  replicas(): ReplicaInfo[];
  exec(site: Site, argv: string[], options?: ExecOptions): Promise<string>;
  /** Applies the site's own address settings for the copy and waits until it answers. */
  start(publicOrigins: Partial<Record<Site, string>>): Promise<void>;
}
export interface ExecOptions { user?: string; env?: Record<string, string> }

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
  /** Runs a command in the lease's own copy of a site; its standard output. */
  exec(site: Site, argv: string[], options?: ExecOptions): Promise<string>;
  /** Stops the lease's own copies and makes frozen ones of their end state (once; removed at release). */
  freeze(): Promise<FrozenCopies>;
  release(): Promise<{ clean: boolean; quarantine_reason?: string }>;
}

export interface SitePool {
  acquire(owner: Owner, sites: Site[], revision: string, seed: PoolSeed, options?: AcquireOptions): Promise<SiteLease>;
  /** Removes whatever a stopped session left of this lease; null when all of it is confirmed gone, else why not. */
  reclaim(leaseId: string): Promise<string | null>;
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

  protected abstract create(site: Site, leaseId: string, owner: Owner, publicOrigin?: string): Promise<ReplicaInfo>;
  /** Removes exactly this replica; throws when that cannot be proven. */
  protected abstract destroy(replica: ReplicaInfo, leaseId: string): Promise<void>;
  protected execIn(replica: ReplicaInfo, _argv: string[], _options?: ExecOptions): Promise<string> { return Promise.reject(new Error(`this pool cannot run a command in ${replica.site}`)); }
  /** Copies this (stopped) replica's end state into a new image; its id. */
  protected copyState(replica: ReplicaInfo, _leaseId: string): Promise<string> { return Promise.reject(new Error(`this pool makes no copy of ${replica.site}`)); }
  protected createFrozen(replica: ReplicaInfo, _imageId: string, _leaseId: string, _owner: Owner): Promise<ReplicaInfo> { return Promise.reject(new Error(`this pool makes no copy of ${replica.site}`)); }
  protected ready(_replica: ReplicaInfo, _publicOrigin?: string): Promise<void> { return Promise.resolve(); }
  protected removeImage(_imageId: string, _leaseId: string): Promise<void> { return Promise.resolve(); }
  reclaim(_leaseId: string): Promise<string | null> { return Promise.resolve(null); }

  async acquire(owner: Owner, sites: Site[], revision: string, seed: PoolSeed, options: AcquireOptions = {}): Promise<SiteLease> {
    if (this.quarantineReason) throw new Error(`site pool is quarantined (${this.quarantineReason}); no lease`);
    if (revision !== this.revision) throw new Error(`site pool holds revision ${this.revision}, not ${revision}; nothing was created`);
    const want = [...new Set(sites)].sort() as Site[];
    if (!want.length || want.some(site => !SITES.includes(site))) throw new Error(`unknown site in ${JSON.stringify(sites)}`);
    const absent = want.filter(site => !this.deployable.includes(site));
    if (absent.length) throw new Error(`sites ${absent.join(', ')} are not deployed in this pool; the task is missing_dependency, nothing was created`);
    const busy = want.filter(site => this.held.has(site));
    if (busy.length) throw new Error(`sites ${busy.join(', ')} are leased to another attempt; one attempt per copy`);
    for (const site of want) this.held.add(site);
    const leaseId = options.lease_id ?? `pl-${randomUUID()}`, created: ReplicaInfo[] = [], refusing: RejectingEndpoint[] = [];
    try {
      for (const site of want) created.push(await this.create(site, leaseId, owner, options.public_origins?.[site]));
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
    let released: Promise<{ clean: boolean; quarantine_reason?: string }> | null = null, freezing: Promise<FrozenCopies> | null = null;
    const copies: ReplicaInfo[] = [], images: string[] = [];
    const run = (from: ReplicaInfo[]) => async (site: Site, argv: string[], opts?: ExecOptions) => {
      const replica = from.find(r => r.site === site);
      if (!replica) throw new Error(`the lease has no copy of ${site}`);
      return await this.execIn(replica, argv, opts);
    };
    const freeze = async (): Promise<FrozenCopies> => {
      if (released) throw new Error('the lease is released; nothing is copied');
      // Everything made here is on the lists before the next step, so a failure half way is still removed at release.
      for (const replica of created) {
        images.push(await this.copyState(replica, leaseId));
        copies.push(await this.createFrozen(replica, images.at(-1)!, leaseId, owner));
      }
      return { replicas: () => copies.map(r => ({ ...r })), exec: run(copies), start: async origins => { for (const copy of copies) await this.ready(copy, origins[copy.site]); } };
    };
    const endpoints = Object.fromEntries([
      ...created.map(r => [r.site, { origin: r.origin, deployed: true }] as const),
      ...refusing.map(e => [e.site, { origin: e.origin, deployed: false }] as const)
    ]) as Endpoints;
    return {
      lease_id: leaseId, owner, sites, revision, seed,
      endpoints: () => structuredClone(endpoints),
      replicas: () => created.map(r => ({ ...r })),
      missingDependencyHits: () => refusing.flatMap(e => e.hits()),
      exec: run(created),
      freeze: () => freezing ??= freeze(),
      release: () => released ??= (async () => {
        await freezing?.catch(() => undefined);
        let problem = await this.cleanup([...copies, ...created], refusing, leaseId);
        for (const image of images) { try { await this.removeImage(image, leaseId); } catch (err) { problem ??= `image ${image}: ${(err as Error).message}`; this.quarantine(`cleanup failed: ${problem}`); } }
        // A copy that failed while it was being made is on no list; the lease's label still finds it.
        if (freezing) { const left = await this.reclaim(leaseId); if (left) { problem ??= left; this.quarantine(`cleanup failed: ${left}`); } }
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
// Docker-backed pool (run against the tests' stand-in for the docker CLI, not yet against a real engine; see README
// "WebArena on real copies")

export type CommandRunner = (argv: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
/** host: the Host header to ask with (the site's public address), when it is not the copy's own. */
export type ReadinessProbe = (origin: string, image: DockerSiteImage, host?: string) => Promise<{ ready: boolean; detail: string }>;

export interface DockerSiteImage {
  /** The image id as loaded (docker image inspect .Id), never a tag: tags can be overwritten by another load. */
  image_id: string;
  container_port: number;
  ready_path: string;
  /** Text the ready page must contain (a 200 from some other server is not this site). */
  ready_marker: string;
  /** Arguments after the image name. */
  command?: string[];
  /** The one host directory the container may read (never write). */
  read_only_mount?: { source: string; target: string };
  /** Commands run in every new copy; {origin} is its public address. The first is retried until the services are up. */
  configure?: string[][];
  timeout_ms?: number;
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
const REMOVE_TRIES = 3, REMOVE_WAIT_MS = 2000;

export async function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { const { port } = server.address() as { port: number }; server.close(() => resolve(port)); });
  });
}

interface Inspected { Id: string; Image: string; Config: { Labels: Record<string, string> | null }; Mounts: Array<{ Type: string; Name?: string; Source?: string; Destination?: string; RW?: boolean }>; State?: { Running?: boolean } }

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
    const allowed = Object.values(this.options.images).map(i => i!.read_only_mount?.target);
    const foreign = (info.Mounts ?? []).filter(m => !(m.Type === 'volume' && m.Name && CONTAINER_ID.test(m.Name)) && !(m.Type === 'bind' && m.RW === false && m.Destination && allowed.includes(m.Destination)));
    if (foreign.length) throw new Error(`container ${info.Id} has a named volume or bind mount (${foreign.map(m => m.Type).join(', ')}); its ownership and restore plan must be checked first`);
  }

  private async start(site: Site, imageId: string, leaseId: string, owner: Owner, role: 'live' | 'frozen'): Promise<ReplicaInfo> {
    const image = this.options.images[site]!;
    const port = await (this.options.allocatePort ?? freeLoopbackPort)();
    const name = `wm146-${site.replace('_', '-')}-${leaseId.slice(3, 15)}${role === 'live' ? '' : '-frozen'}`;
    const mount = image.read_only_mount ? ['--mount', `type=bind,source=${image.read_only_mount.source},target=${image.read_only_mount.target},readonly`] : [];
    const id = await this.docker(['run', '--pull=never', '--name', name, '--label', `wm146.lease=${leaseId}`, '--label', `wm146.attempt=${owner.attempt_id}`, '--label', `wm146.site=${site}`, '--label', `wm146.role=${role}`, ...mount, '--publish', `127.0.0.1:${port}:${image.container_port}`, '--detach', imageId, ...(image.command ?? [])]);
    if (!CONTAINER_ID.test(id)) throw new Error(`docker run did not return a container id: ${JSON.stringify(id.slice(0, 80))}`);
    return { site, replica_id: id, image_id: imageId, origin: `http://127.0.0.1:${port}`, created_at: new Date().toISOString() };
  }

  protected async create(site: Site, leaseId: string, owner: Owner, publicOrigin?: string): Promise<ReplicaInfo> {
    const replica = await this.start(site, this.options.images[site]!.image_id, leaseId, owner, 'live');
    try {
      this.checkOwned(await this.inspect(replica.replica_id), replica, leaseId);
      await this.ready(replica, publicOrigin);
    } catch (err) {
      await this.destroy(replica, leaseId).catch(e => this.quarantine(`could not remove ${replica.replica_id} after a failed start: ${(e as Error).message}`));
      throw err;
    }
    return replica;
  }

  protected override async execIn(replica: ReplicaInfo, argv: string[], options: ExecOptions = {}): Promise<string> {
    const flags = [...(options.user ? ['--user', options.user] : []), ...Object.entries(options.env ?? {}).flatMap(([k, v]) => ['--env', `${k}=${v}`])];
    return await this.docker(['exec', ...flags, replica.replica_id, ...argv]);
  }

  /** Address settings (retrying the first command while the services come up), then the page that shows it is this site. */
  protected override async ready(replica: ReplicaInfo, publicOrigin?: string): Promise<void> {
    const image = this.options.images[replica.site]!, [first, ...rest] = image.configure ?? [];
    const interval_ms = this.options.readiness?.interval_ms ?? 2000, timeout_ms = this.options.readiness?.timeout_ms ?? image.timeout_ms ?? 180_000;
    const sleep = this.options.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
    const origin = publicOrigin ?? replica.origin, apply = (argv: string[]) => this.execIn(replica, argv.map(a => a.split('{origin}').join(origin)));
    let waited = 0, last = 'not probed';
    const until = async (attempt: () => Promise<string | null>) => {
      for (; waited <= timeout_ms; waited += interval_ms) {
        const problem = await attempt();
        if (problem === null) return;
        last = problem;
        await sleep(interval_ms);
      }
      throw new Error(`${replica.site} not ready after ${timeout_ms} ms (a running container is not a ready site): ${last}`);
    };
    if (first) await until(() => apply(first).then(() => null, (err: Error) => err.message));
    for (const argv of rest) await apply(argv);
    await until(async () => { const probe = await this.options.probe(replica.origin, image, new URL(origin).host); return probe.ready ? null : probe.detail; });
  }

  protected async destroy(replica: ReplicaInfo, leaseId: string): Promise<void> {
    this.checkOwned(await this.inspect(replica.replica_id), replica, leaseId);
    await this.remove(replica.replica_id, leaseId);
  }

  /** Stop and remove one container already checked to be the lease's; an engine that stumbles is asked again, then it is an error. */
  private async remove(id: string, leaseId: string): Promise<void> {
    const sleep = this.options.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
    for (let tries = 1; ; tries++) {
      try { await this.docker(['stop', id]); await this.docker(['rm', '-v', id]); return; } catch (err) {
        if (!(await this.labelled(leaseId)).containers.includes(id)) return; // it is gone, only the answer was lost
        if (tries === REMOVE_TRIES) throw err;
        await sleep(REMOVE_WAIT_MS);
      }
    }
  }

  /** Stopped first, so the site's database closes its files before they are copied. */
  protected override async copyState(replica: ReplicaInfo, leaseId: string): Promise<string> {
    const info = await this.inspect(replica.replica_id);
    this.checkOwned(info, replica, leaseId);
    if ((info.Mounts ?? []).some(m => m.Type === 'volume')) throw new Error(`${replica.site} keeps data in a volume; a commit would not copy it, so no frozen copy is made`);
    await this.docker(['stop', '-t', '120', replica.replica_id]);
    const id = await this.docker(['commit', '--change', `LABEL wm146.lease=${leaseId}`, replica.replica_id]);
    if (!IMAGE_ID.test(id)) throw new Error(`docker commit did not return an image id: ${JSON.stringify(id.slice(0, 80))}`);
    return id;
  }

  protected override async createFrozen(replica: ReplicaInfo, imageId: string, leaseId: string, owner: Owner): Promise<ReplicaInfo> {
    const copy = await this.start(replica.site, imageId, leaseId, owner, 'frozen');
    this.checkOwned(await this.inspect(copy.replica_id), copy, leaseId);
    return copy;
  }

  /** Only an image this lease's label names; the locked images never carry one. */
  protected override async removeImage(imageId: string, leaseId: string): Promise<void> {
    if (Object.values(this.options.images).some(i => i!.image_id === imageId)) throw new Error(`${imageId} is a locked site image`);
    const labels = JSON.parse(await this.docker(['image', 'inspect', '--format', '{{json .Config.Labels}}', imageId])) as Record<string, string> | null;
    if (labels?.['wm146.lease'] !== leaseId) throw new Error(`image ${imageId} is not labelled for lease ${leaseId}`);
    await this.docker(['image', 'rm', imageId]);
  }

  private async labelled(leaseId: string): Promise<{ containers: string[]; images: string[] }> {
    const ids = async (args: string[]) => [...new Set((await this.docker([...args, '--no-trunc', '--filter', `label=wm146.lease=${leaseId}`, '--format', '{{.ID}}'])).split(/\s+/).filter(Boolean))];
    return { containers: await ids(['ps', '--all']), images: await ids(['image', 'ls', '--all']) };
  }

  override async reclaim(leaseId: string): Promise<string | null> {
    if (!/^pl-[0-9a-f-]{36}$/.test(leaseId)) return `${JSON.stringify(leaseId)} is not a pool lease id`;
    try {
      const found = await this.labelled(leaseId);
      for (const id of found.containers) {
        const info = await this.inspect(id);
        if (info.Id !== id || info.Config?.Labels?.['wm146.lease'] !== leaseId) throw new Error(`container ${id} is not labelled for lease ${leaseId}`);
        await this.remove(id, leaseId);
      }
      for (const id of found.images) await this.removeImage(id, leaseId);
      const left = await this.labelled(leaseId);
      return left.containers.length + left.images.length ? `${left.containers.length} container(s) and ${left.images.length} image(s) of ${leaseId} are still there` : null;
    } catch (err) {
      return `what a stopped session left of ${leaseId} could not be removed: ${(err as Error).message}`;
    }
  }
}

/** The default readiness probe: GET path is 200 and the body has the site's marker (another server's 200 is not this site). */
export const httpReadiness: ReadinessProbe = async (origin, image, host) => {
  try {
    const reply = await httpCall(origin, { path: image.ready_path, host, timeout_ms: 15_000 }), there = reply.body.includes(image.ready_marker);
    return reply.status === 200 && there ? { ready: true, detail: 'ok' } : { ready: false, detail: `HTTP ${reply.status}, marker ${there ? 'present' : 'absent'}` };
  } catch (err) {
    return { ready: false, detail: (err as Error).message };
  }
};
