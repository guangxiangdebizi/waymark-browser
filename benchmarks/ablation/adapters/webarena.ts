import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EffectAuthority } from '../authority.js';
import { canonicalSha256, sha256 } from '../canonical.js';
import type { TaskIssue, TaskSpec } from '../types.js';
import { compileWebArena, publicIssue, type DependencyRow, type Endpoints } from '../webarena/compile.js';
import { endpointsOf, openSites, SiteData, SiteEntries, type OpenSites } from '../webarena/liveSites.js';
import { mapToReplica } from '../webarena/judge.js';
import { factsOf, type SiteLock } from '../webarena/lock.js';
import { WEBARENA_RELEASE } from '../webarena/pin.js';
import { parseRawManifest, SITES, type RawTask, type Site } from '../webarena/rawManifest.js';
import type { Recorder } from '../webarena/recorder.js';
import { ruleFor, type SiteStates } from '../webarena/rules.js';
import { webarenaSeed, type FrozenCopies, type SitePool } from '../webarena/sitePool.js';
import { SITE_SPECS } from '../webarena/sites.js';
import { WriteGate } from '../webarena/writeGate.js';
import { EnvironmentFiles } from './envFiles.js';
import type { EnvironmentLease, EnvironmentRecord, InitialWitness, LeaseRequest, OfficialRecord, Owner, QuarantinedRequest, Ref, SeedMapping, SiteRecord, TaskAdapter, TaskDependency } from './types.js';

/**
 * WebArena on real site copies (review r6 §5.1, §6; r8 §4.2, §6.3). One lease is one attempt: a fresh copy of every site
 * of the task from the locked images, the account logged in by the environment, the initial state read and compared with
 * the site lock, the task's address placeholders resolved to this lease's own entries, and after the attempt the end
 * state read, copied for the official evaluator, and everything removed. What the executor gets is the public issue;
 * the login, the eval spec and the state never reach it.
 *
 * All 812 tasks are in tasks(). A task this environment cannot run (a site that is not in the lock, no business rule,
 * two start pages) says so in dependency(); the scheduler keeps its cells pending and reports them, and lease() refuses
 * it. Nothing here names a site: sites.ts, evidence.ts and rules.ts are the tables.
 */

export interface WebArenaHooks { beforeCommit?: () => Promise<void>; confirmRetired?: () => Promise<void> }

export interface WebArenaOptions {
  journalPath?: string;
  recordDir?: string;
  hooks?: WebArenaHooks;
  lock: SiteLock;
  lockSha256: string;
  pool: SitePool;
  /** The pinned test.raw.json: its bytes for the compile, its path for the recorder. */
  manifest: { bytes: Buffer; path: string };
  /** The official evaluator on a frozen copy of every end state; null: the official column stays empty. */
  recorder: { run: Recorder; channel: string | null } | null;
  /** Also run tasks that have no business rule (their business outcome is never judgeable). */
  officialOnly?: boolean;
}

/** The public text of a task, as every task list and witness names it: the official placeholders stay in the address. */
const publicSpec = (t: RawTask): TaskSpec => ({ id: String(t.task_id), intent: t.intent, start: t.start_url });

type Phase = 'leased' | 'restored' | 'prepared' | 'sealed' | 'released';

class WebArenaLease implements EnvironmentLease {
  readonly lease_id = randomUUID();
  private phase: Phase = 'leased';
  private open?: OpenSites;
  private endpoints?: Endpoints;
  private initial?: SiteStates;
  private readonly seen = new Map<Site, number>();
  private readonly gate: WriteGate;
  private readonly quarantined: QuarantinedRequest[] = [];
  private readonly documents: SiteRecord['documents'] = [];
  private readonly timeline: Partial<EnvironmentRecord['timeline']> & { leased_at: string } = { leased_at: new Date().toISOString() };
  private readonly journalFrom: number;
  private readonly blank = `/.wm-blank/${randomBytes(12).toString('hex')}`;
  private cutoff?: { at: string; reason: string };
  private deadline?: { atMs: number; timer: NodeJS.Timeout };

  constructor(private readonly env: WebArenaAdapter, readonly owner: Owner, private readonly task: RawTask, request: LeaseRequest) {
    const authority = request.authority ?? new EffectAuthority(mkdtempSync(join(tmpdir(), 'wm-abl-authority-')), { worker: owner.worker, session_id: owner.session_id, epoch: owner.epoch, fence: request.fence });
    this.gate = new WriteGate({
      lease_id: this.lease_id, owner, authority, fence: request.fence,
      closed: () => (this.phase !== 'prepared' ? this.phase : this.cutoff ? this.cutoff.reason : this.deadline && performance.now() >= this.deadline.atMs ? 'deadline' : null),
      volatile: site => new RegExp(SITE_SPECS[site].volatile_fields),
      changes: site => this.gained(site),
      booked: receipt => env.files.row({ type: 'receipt', ...receipt }),
      beforeCommit: env.options.hooks?.beforeCommit
    });
    this.journalFrom = env.files.size();
    env.files.row({ type: 'lease', lease_id: this.lease_id, owner, task_id: String(task.task_id), seed_position: 0, at: this.timeline.leased_at });
  }

  private live(what: string, phases: Phase[]): void {
    if (!phases.includes(this.phase) || this.env.current !== this) throw new Error(`webarena lease ${this.lease_id} is ${this.phase}: ${what} refused (an old handle does nothing)`);
  }
  private row(type: string, extra: object): void { this.env.files.row({ type, lease_id: this.lease_id, ...extra, at: new Date().toISOString() }); }

  /** Rows of the site's change log since the last call. */
  private gained(site: Site): ReturnType<SiteData['changes']> {
    const changes = this.open!.data.changes(site, this.seen.get(site));
    return changes && changes.then(rows => { if (rows.length) this.seen.set(site, rows.at(-1)!.seq); return rows; });
  }

  private witness(): InitialWitness {
    return { task_id: String(this.task.task_id), seed: this.env.seedMapping(String(this.task.task_id), 0), task_version: canonicalSha256(publicSpec(this.task)), initial_sha256: this.initial ? canonicalSha256(this.initial) : '' };
  }

  async restore(): Promise<void> {
    this.live('restore', ['leased']);
    const sites = [...this.task.sites].sort() as Site[], id = String(this.task.task_id);
    this.open = await openSites({
      pool: this.env.options.pool, owner: this.owner, lease_id: poolLeaseId(this.lease_id), sites, seed: webarenaSeed(id, 0, 0),
      entry: site => ({
        blankPath: this.blank,
        attempt: {
          id: this.owner.attempt_id, write: (w, forward) => this.gate.write(w, forward),
          quarantined: (method, path, reason) => { const q: QuarantinedRequest = { lease_id: this.lease_id, at: new Date().toISOString(), method, path: path.slice(0, 120), reason }; this.quarantined.push(q); this.env.files.row({ type: 'quarantined', ...q }); }
        },
        document: (path, status) => { this.documents.push({ site, path: path.slice(0, 500), status, at: new Date().toISOString() }); }
      }),
      opened: (site, origin) => this.row('entry', { site, origin }),
      started: r => this.row('replica', { site: r.site, replica_id: r.replica_id, image_id: r.image_id })
    });
    for (const [site, principal] of Object.entries(this.open.principals)) this.row('login', { site, principal });
    for (const [site, position] of this.open.positions) this.seen.set(site, position);
    this.endpoints = endpointsOf(this.open.entries.origins(), this.open.lease);
    this.initial = await this.open.data.states(factsOf(this.task), this.open.image_ids, this.open.principals, false);
    this.phase = 'restored';
    this.timeline.restored_at = new Date().toISOString();
  }

  async prepare(): Promise<{ issue: TaskIssue; witness: InitialWitness }> {
    this.live('prepare', ['restored']);
    const [pub] = compileWebArena(this.env.options.manifest.bytes, this.endpoints!, { select: t => t.task_id === this.task.task_id }).public;
    const issue = publicIssue(pub, '');
    this.phase = 'prepared';
    this.timeline.prepared_at = new Date().toISOString();
    return { issue: { task_id: pub.task_id, intent: issue.intent, startUrl: issue.startUrl, allowedOrigins: issue.allowedOrigins, witnessUrls: issue.allowedOrigins.map(origin => origin + this.blank) }, witness: this.witness() };
  }

  enforceDeadline(atMs: number): void {
    this.live('deadline', ['prepared']);
    if (this.deadline) clearTimeout(this.deadline.timer);
    const left = Math.max(0, atMs - performance.now());
    this.deadline = { atMs, timer: setTimeout(() => this.stopNewActions('environment deadline'), left) };
    this.deadline.timer.unref?.();
    this.timeline.deadline_at = new Date(Date.now() + left).toISOString();
  }

  stopNewActions(reason: string): void {
    if (this.cutoff || this.phase === 'sealed' || this.phase === 'released') return;
    this.cutoff = { at: new Date().toISOString(), reason };
    if (this.deadline) clearTimeout(this.deadline.timer);
    this.env.files.row({ type: 'cutoff', lease_id: this.lease_id, at: this.cutoff.at, reason });
  }

  /** A real write takes as long as the site takes; what is not booked by then is unconfirmed, never dropped. */
  async settle(timeoutMs = 30_000): Promise<{ pending: number }> {
    this.live('settle', ['prepared']);
    if (!this.cutoff) throw new Error('settle before the cutoff');
    const pending = await this.gate.settle(timeoutMs);
    this.timeline.settled_at = new Date().toISOString();
    return { pending };
  }

  async seal(termination?: { final_url: string | null }): Promise<{ ref: Ref; record: EnvironmentRecord }> {
    this.live('seal', ['prepared', 'restored']);
    this.stopNewActions('seal');
    const open = this.open!, pending = this.gate.close(), entries = open.entries.origins();
    // The entry closes before the end state is read: nothing the attempt still has open can change it afterwards.
    await this.retire();
    const facts = factsOf(this.task), final = await open.data.states(facts, open.image_ids, open.principals, true), final_sha256 = canonicalSha256(final);
    const final_url = termination?.final_url ?? null;
    const official = await this.recordOfficial(facts, final_sha256, final_url).catch((err: Error) => noOfficial(err.message));
    this.phase = 'sealed';
    const sealed_at = new Date().toISOString();
    this.env.files.row({ type: 'sealed', lease_id: this.lease_id, at: sealed_at, pending });
    const site: SiteRecord = {
      schema: 'wm-ablation-site-record/1', lock_sha256: this.env.options.lockSha256, revision: open.lease.revision,
      replicas: open.lease.replicas().map(r => ({ site: r.site, replica_id: r.replica_id, image_id: r.image_id })), origins: entries as Record<string, string>, principals: open.principals,
      documents: this.documents.slice(0, 5000), missing_dependency_hits: open.lease.missingDependencyHits().slice(0, 1000), final_url, official
    };
    const record: EnvironmentRecord = {
      schema: 'wm-ablation-env-record/1', benchmark: this.env.benchmark, release: this.env.release, owner: this.owner, lease_id: this.lease_id, task_id: String(this.task.task_id), seed_position: 0, witness: this.witness(),
      entry: { origin: Object.values(entries)[0] ?? '', token_sha256: sha256(this.blank) },
      timeline: { leased_at: this.timeline.leased_at, restored_at: this.timeline.restored_at ?? null, prepared_at: this.timeline.prepared_at ?? null, deadline_at: this.timeline.deadline_at ?? null, cutoff_at: this.cutoff!.at, cutoff_reason: this.cutoff!.reason, settled_at: this.timeline.settled_at ?? null, sealed_at },
      initial_state: this.initial, final_state: final, final_sha256, receipts: structuredClone(this.gate.receipts), pending, quarantined: structuredClone(this.quarantined), journal: this.env.files.range(this.journalFrom), site
    };
    return { ref: this.env.files.writeRecord(this.owner.attempt_id, record), record };
  }

  /**
   * The official evaluation (review r6 §6.3 W3, r8 §3): on containers made from the sealed end state, after their state
   * was read back and found equal, by a process of its own that reads the eval spec itself. A step that fails leaves
   * the official column without a score and the reason in the record; the business outcome does not depend on it.
   */
  private async recordOfficial(facts: ReturnType<typeof factsOf>, sealed: string, final_url: string | null): Promise<OfficialRecord> {
    const recorder = this.env.options.recorder, open = this.open!, live = open.entries.origins();
    if (!recorder) return noOfficial('the run has no official evaluator (webarena.official is off)');
    if (!final_url) return noOfficial('the executor gave no last page address');
    const frozen: FrozenCopies = await open.lease.freeze(), copies = frozen.replicas(), sites = copies.map(c => c.site);
    const judge = await SiteEntries.open(sites, () => ({ attempt: null }));
    try {
      await frozen.start(judge.origins());
      // Read back before anyone logs in on the copy: the state must be the sealed one, change log included.
      const read = new SiteData(sites, site => (argv, options) => frozen.exec(site, argv, options), open.positions);
      const state_sha256 = canonicalSha256(await read.states(facts, open.image_ids, open.principals, true));
      const replicas = copies.map(c => ({ site: c.site, replica_id: c.replica_id, image_id: c.image_id }));
      if (state_sha256 !== sealed) return { ...noOfficial('the copy\'s state is not the sealed end state'), replicas, state_sha256 };
      await judge.bind(copies);
      const origins = judge.origins(), endpoints = endpointsOf(origins, open.lease);
      const origin_map = Object.fromEntries(sites.map(site => [live[site]!, origins[site]!]));
      const name = `${this.owner.attempt_id}.official.json`;
      const reply = await recorder.run({ task_id: String(this.task.task_id), manifest: this.env.options.manifest.path, endpoints, final_url: mapToReplica(final_url, origin_map), channel: recorder.channel, out: this.env.files.pathOf(name) });
      if (!reply.ok) return { ...noOfficial(`the recorder wrote no trace: ${reply.reason}`), replicas, state_sha256 };
      return { status: 'recorded', reason: reply.reason, replicas, state_sha256, endpoints, origin_map, trace: this.env.files.refOf(name) };
    } finally { await judge.retire(); }
  }

  private retired = false;
  private async retire(): Promise<void> {
    if (this.retired) return;
    await this.open?.entries.retire();
    await this.env.options.hooks?.confirmRetired?.();
    this.retired = true;
  }

  async release(): Promise<{ clean: boolean; quarantine_reason?: string }> {
    if (this.phase === 'released') return { clean: true };
    let reason: string | undefined;
    if (this.phase !== 'sealed') { this.stopNewActions('release'); this.gate.close(); }
    try { await this.retire(); } catch (err) { reason = `entry of lease ${this.lease_id} could not be retired: ${(err as Error).message}`; }
    const pool = await this.open?.lease.release();
    // Whatever failed on the way, the label finds what is left of this lease (also when opening it failed half way).
    const left = await this.env.options.pool.reclaim(poolLeaseId(this.lease_id));
    reason ??= pool?.clean === false ? pool.quarantine_reason : left ?? undefined;
    if (this.deadline) clearTimeout(this.deadline.timer);
    this.phase = 'released';
    this.env.files.row({ type: 'released', lease_id: this.lease_id, at: new Date().toISOString(), clean: !reason, ...(reason ? { reason } : {}) });
    this.env.endLease(this, reason);
    return { clean: !reason, ...(reason ? { quarantine_reason: reason } : {}) };
  }
}

/** The pool's lease id follows from the environment's, which is in the journal before anything is started. */
const poolLeaseId = (leaseId: string) => `pl-${leaseId}`;
const noOfficial = (reason: string): OfficialRecord => ({ status: 'unavailable', reason: reason.slice(0, 500), replicas: [], state_sha256: null, endpoints: null, origin_map: {}, trace: null });

export class WebArenaAdapter implements TaskAdapter {
  readonly benchmark = 'webarena';
  readonly release = WEBARENA_RELEASE;
  readonly files: EnvironmentFiles;
  current?: WebArenaLease;
  private quarantineReason: string | null = null;
  private readonly raw: Map<string, RawTask>;
  private readonly rows: Map<string, DependencyRow>;

  constructor(readonly options: WebArenaOptions) {
    this.files = new EnvironmentFiles(options);
    this.raw = new Map(parseRawManifest(options.manifest.bytes).map(t => [String(t.task_id), t]));
    // Any distinct loopback addresses do for the catalogue: a deployed site is one the lock has.
    const endpoints = Object.fromEntries(SITES.map((site, i) => [site, { origin: `http://127.0.0.1:${1 + i}`, deployed: Boolean(options.lock.sites[site]) }])) as Endpoints;
    this.rows = new Map(compileWebArena(options.manifest.bytes, endpoints, { select: () => false }).dependencies.map(d => [d.task_id, d]));
  }

  get quarantined(): string | null { return this.quarantineReason ?? this.options.pool.quarantined; }

  tasks(): TaskSpec[] { return [...this.raw.values()].map(publicSpec); }
  private rawTask(id: string): RawTask {
    const task = this.raw.get(id);
    if (!task) throw new Error(`Unknown WebArena task ${id}`);
    return task;
  }
  task(id: string): TaskSpec { return publicSpec(this.rawTask(id)); }

  dependency(taskId: string): TaskDependency {
    const task = this.rawTask(taskId), row = this.rows.get(taskId)!, reasons = row.missing_sites.map(site => SITE_SPECS[site].not_deployable ? `site ${site}: ${SITE_SPECS[site].not_deployable}` : `site ${site} is not in the site lock`);
    if (row.status === 'unsupported') reasons.push(...row.reasons);
    if (!ruleFor(task) && !this.options.officialOnly) reasons.push('no business rule for this task yet: its outcome could not be judged');
    if (!row.missing_sites.length && !this.options.lock.witnesses[taskId] && (ruleFor(task) || this.options.officialOnly)) reasons.push('its initial state is not in the site lock (webarena/lock.ts --tasks)');
    return { task_id: taskId, status: row.status === 'unsupported' ? 'unsupported' : reasons.length ? 'missing_dependency' : 'ready', missing_sites: [...row.missing_sites], reasons };
  }

  seedMapping(taskId: string, position: number): SeedMapping {
    const seed = webarenaSeed(String(this.rawTask(taskId).task_id), position, 0);
    return { position: seed.position, official_seed: seed.official_seed as string | number | null, order: seed.order };
  }

  witnessOf(taskId: string, position: number): InitialWitness {
    const locked = this.options.lock.witnesses[taskId];
    if (!locked) throw new Error(`task ${taskId} has no initial state in the site lock`);
    return { task_id: taskId, seed: this.seedMapping(taskId, position), task_version: canonicalSha256(this.task(taskId)), initial_sha256: locked.initial_sha256 };
  }

  /** What a killed session left running is removed here, by the lease ids in its own journal, before anything starts. */
  async start(): Promise<void> { this.quarantineReason = await this.files.closeDangling(lease => this.options.pool.reclaim(poolLeaseId(lease.lease_id))); }

  async stop(): Promise<void> {
    if (this.current) await this.current.release().catch(() => undefined);
    this.files.close();
  }

  async lease(request: LeaseRequest): Promise<EnvironmentLease> {
    if (this.quarantined) throw new Error(`The site environment is quarantined (${this.quarantined}); it is not leased again.`);
    if (this.current) throw new Error(`The sites are leased to attempt ${this.current.owner.attempt_id}; one lease at a time`);
    const dependency = this.dependency(request.task_id);
    if (dependency.status !== 'ready') throw new Error(`task ${request.task_id} cannot run here (${dependency.status}): ${dependency.reasons.join('; ')}`);
    request.fence('environment lease');
    this.seedMapping(request.task_id, request.seed_position);
    this.current = new WebArenaLease(this, request.owner, this.rawTask(request.task_id), request);
    return this.current;
  }

  endLease(lease: WebArenaLease, quarantine?: string): void {
    if (this.current === lease) this.current = undefined;
    if (quarantine) this.quarantineReason = quarantine;
  }
}
