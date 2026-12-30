import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { BrowserRuntime } from '../../src/browser/BrowserRuntime.js';
import { createHash } from 'node:crypto';
import { createAdapter, createRuntime, describeProviders, fromRepo, gatewayRoutes, preflight, providerFactory, validateRunConfig, webarenaSetup, type ContainerIsolation, type RunConfig, type WebArenaSetup } from './config.js';
import { shardDir, ShardLedger } from './ledger.js';
import { libraryRecord, LibraryView, loadLibrary, type FrozenLibrary } from './library.js';
import { buildManifest, invariantOf, recordManifest } from './manifest.js';
import type { TaskAdapter } from './adapters/types.js';
import { authorityDir, EffectAuthority, parkOpenEffects, type AuthorityHooks } from './authority.js';
import { acquireShard, claimCell, createOnce, freezeRun, readClaim, recordHandover, tryReadRunRecord, type AcquireOptions, type ShardEpoch } from './claims.js';
import { Faults } from './faults.js';
import { ProviderMeter } from './meter.js';
import { cellsForWorker, loadPlan, type PlanFile } from './plan.js';
import { freezePriceTable, parsePriceTable } from './prices.js';
import { PROTOCOL_ID, PROTOCOL_SHA256 } from './protocol.js';
import { BrowserAttemptRunner, SimAttemptRunner, type RunnerDeps } from './runners.js';
import { ShardScheduler, witnessKey, type SchedulerHooks, type ShardReport } from './scheduler.js';
import { VerifierClient } from './verifier/client.js';
import { IsolatedAttemptRunner } from './isolation/coordinator.js';
import { ContainerLauncher, ProcessLauncher, type DockerExec, type DockerSpawn, type Launcher } from './isolation/launch.js';
import { armById } from './arms.js';
import { canonicalSha256, sha256 } from './canonical.js';
import { isSubstitute } from './webarena/engine.js';
import { pinnedManifestPath } from './webarena/pin.js';
import { sealedAnywhere } from './attempts.js';

/** One run/resume session of one worker: wires plan, ledger, verifier process, runtime, meter and scheduler. */

export interface WorkerOptions {
  worker: number;
  workers: number;
  limit?: number;
  /** Shard registry options (tests revive an old lease through alive; authorityHooks: review r7 probes). */
  registry?: AcquireOptions & { authorityHooks?: AuthorityHooks };
  /** Test barriers (review r6 §2.1): awaited before the run record is frozen, after an attempt started. */
  hooks?: SchedulerHooks & { beforeFreeze?: () => Promise<void> };
  /** Test seam: the docker CLI of the container launcher (a fake docker CLI in tests; review r8 §4.2). */
  docker?: { spawn: DockerSpawn; exec: DockerExec };
  /** Test seam: a further batch stop condition, checked before every attempt with the gateway routes' halts. */
  halted?: () => string | null;
}

/** The container launcher of a run config (review r8 §4.2): the executor entry of the image's code copy, fixed context. */
function containerLauncher(iso: ContainerIsolation, docker?: WorkerOptions['docker']): Launcher {
  return new ContainerLauncher({
    image: iso.image, user: iso.user, context: iso.context, seccompProfile: iso.seccomp, workdir: iso.code_root,
    entry: ['node', '--import', 'tsx', `${iso.code_root}/benchmarks/ablation/isolation/executor.ts`],
    ...(iso.memory ? { memory: iso.memory } : {}), ...(iso.cpus ? { cpus: iso.cpus } : {}), ...(iso.pids_limit ? { pidsLimit: iso.pids_limit } : {})
  }, docker);
}

/** What the manifest (and so the run record) says about where the executor ran; the seccomp profile by its digest. */
function isolationSetting(config: RunConfig): unknown {
  const iso = config.isolation;
  if (iso?.launcher !== 'container') return iso?.launcher ?? 'in-process';
  const seccomp = iso.seccomp ? createHash('sha256').update(readFileSync(iso.seccomp)).digest('hex') : null;
  return { launcher: 'container', image: iso.image, user: iso.user, code_root: iso.code_root, context: iso.context, seccomp_sha256: seccomp, memory: iso.memory ?? '2g', cpus: iso.cpus ?? '2', pids_limit: iso.pids_limit ?? 512 };
}

/**
 * What the run record says about the real sites: the lock and its images, the engine (a substitute one is named), how
 * the official column is made, and what the planned tasks still miss. A later session that differs in any of it is
 * refused as drift.
 */
function siteSetting(config: RunConfig, setup: WebArenaSetup, blocked: Array<{ task_id: string; status: string; reasons: string[] }>): unknown {
  const w = config.webarena!;
  return {
    lock_sha256: setup.sha256, revision: setup.lock.revision, sites: Object.fromEntries(Object.entries(setup.lock.sites).map(([site, s]) => [site, { image_id: s!.image_id, source: s!.source }])),
    substitute_engine: isSubstitute(setup.engine), context: setup.engine.context, official: w.official, official_browser: w.official_browser ?? null, nltk: Boolean(w.nltk_python), official_only_tasks: w.official_only_tasks ?? false,
    blocked_tasks: { count: blocked.length, sha256: canonicalSha256(blocked) }
  };
}

async function engineInfo(runtime: BrowserRuntime): Promise<string | null> {
  const tab = await runtime.tabs('new', undefined, 'about:blank') as { id: number };
  try {
    const page = await runtime.getPage(tab.id);
    const cdp = await page.context().newCDPSession(page);
    const version = await cdp.send('Browser.getVersion') as { product: string };
    await cdp.detach();
    return version.product;
  } catch { return null; } finally { await runtime.tabs('close', tab.id).catch(() => undefined); }
}

/** frozen/webarena.lock.json: created by the first session; a later session must bring the same bytes. */
function freezeSiteLock(runDir: string, bytes: Buffer): void {
  const path = join(runDir, 'frozen', 'webarena.lock.json');
  mkdirSync(join(runDir, 'frozen'), { recursive: true });
  if (!createOnce(path, bytes) && sha256(readFileSync(path)) !== sha256(bytes)) throw new Error('this run was started with another site lock (frozen/webarena.lock.json)');
}

function libraryFor(plan: PlanFile, config: RunConfig): FrozenLibrary | undefined {
  if (!plan.config.arms.some(id => armById(id).replay)) return undefined;
  return loadLibrary(fromRepo(config.library!));
}

/** Usage and prices of one run come from one kind of source: synthetic (scripted, test prices) or real, never both. */
function checkSources(config: RunConfig, prices: { table: { synthetic?: boolean } }): void {
  const kinds = new Set([...describeProviders(config).map(p => p.synthetic), Boolean(prices.table.synthetic)]);
  if (kinds.size > 1) throw new Error('This run would mix synthetic and real sources (providers and price table); use one kind per run.');
}

/**
 * One run/resume session of one worker. Everything that can refuse does so before anything is paid for, in this order:
 * the config against its closed lists; plan, providers and prices against each other (preflight); the shard epoch
 * (one session per shard, taken atomically); the run record (first-start transaction: plan, sharding and the
 * invariant manifest fields frozen together, or compared); other shards' claims. Cells sealed by any shard are never
 * run again. Every row, request, business write and seal of the session is fenced by its epoch.
 */
export async function runWorker(runDir: string, input: RunConfig, options: WorkerOptions): Promise<ShardReport> {
  const config = validateRunConfig(input);
  // Review r7 §2.3: the plan and the price table are read once; the bytes read are the bytes frozen and used.
  const { file: plan, cells, digests: planDigests } = loadPlan(runDir);
  if (!(Number.isInteger(options.workers) && options.workers >= 1 && Number.isInteger(options.worker) && options.worker >= 0 && options.worker < options.workers)) throw new Error(`worker must be in 0..${options.workers - 1}`);
  const existing = tryReadRunRecord(runDir);
  if (existing && existing.sharding.workers !== options.workers) throw new Error(`This run is sharded over ${existing.sharding.workers} workers (frozen/run.json); refusing --workers ${options.workers}. Re-sharding would let a cell be owned twice.`);
  const source = parsePriceTable(readFileSync(fromRepo(config.prices)), config.prices);
  preflight(config, plan, source.table);
  checkSources(config, source);
  const library = libraryFor(plan, config);
  const sites = webarenaSetup(config);
  const sessionId = randomUUID();
  const epoch: ShardEpoch = acquireShard(runDir, options.worker, sessionId, options.registry);
  let ledger: ShardLedger | undefined, verifier: VerifierClient | undefined, adapter: TaskAdapter | undefined, runtime: BrowserRuntime | undefined, runtimeDir: string | undefined;
  try {
    const dir = shardDir(runDir, options.worker), name = `w${options.worker}`;
    mkdirSync(dir, { recursive: true });
    // Review r7 §2.1: the one authority for sends and commits of this session, and the handover before anything else:
    // every effect of an older epoch without a fate is parked (with whether it may have happened), and recorded.
    const authority = new EffectAuthority(authorityDir(dir), epoch, options.registry?.authorityHooks);
    recordHandover(runDir, epoch, parkOpenEffects(authority.dir, epoch));
    const fence = (where: string) => epoch.fence(where);
    const faults = new Faults(config.test_hooks?.crash);
    adapter = createAdapter(config, { journalPath: join(dir, 'env', 'journal.jsonl'), recordDir: join(dir, 'env'), hooks: { beforeCommit: async () => faults.at('env.accepted') } }, sites);
    if (plan.config.benchmark !== adapter.benchmark || plan.config.release !== adapter.release) throw new Error(`the plan is for ${plan.config.benchmark} ${plan.config.release}, the adapter gives ${adapter.benchmark} ${adapter.release}`);
    // The verifier reads the frozen copy of the site lock and the pinned task list itself; it gets their places only.
    if (sites) { fence('frozen site lock'); freezeSiteLock(runDir, sites.bytes); }
    verifier = await VerifierClient.start(dir, sites ? { args: ['--webarena-manifest', pinnedManifestPath(), ...(config.webarena!.nltk_python ? ['--nltk-python', config.webarena!.nltk_python] : []), ...(config.webarena!.nltk_data ? ['--nltk-data', config.webarena!.nltk_data] : [])] } : {});
    await adapter.start();
    let engine = { kind: 'none', version: null as string | null, headless: true };
    // Review r7 §4: with isolation "process" the executor (agent loop and browser) runs in a child process; this
    // session stays the trusted coordinator (scheduler, claims, clock, meter and spend cap, environment, verifier).
    const isolated = config.isolation?.launcher === 'process' || config.isolation?.launcher === 'container';
    if (isolated && config.executor === 'browser') engine = { kind: `chromium (waymark server mode, isolated executor ${config.isolation!.launcher})`, version: null, headless: true };
    else if (config.executor === 'browser') {
      const created = await createRuntime(config.wait_policy);
      runtime = created.runtime; runtimeDir = created.dir;
      engine = { kind: 'chromium (waymark server mode)', version: await engineInfo(runtime), headless: created.headless };
    }
    const pairs = [...new Map(cells.map(c => [`${c.coords.task_id}\0${c.coords.seed_position}`, c.coords])).values()];
    const planned = [...new Set(cells.map(c => c.coords.task_id))].map(id => adapter!.dependency?.(id)).filter(d => d !== undefined);
    const blocked = new Set(planned.filter(d => d.status !== 'ready').map(d => d.task_id));
    const witnesses = pairs.filter(c => !blocked.has(c.task_id)).map(c => { const w = adapter!.witnessOf(c.task_id, c.seed_position); return { task_id: c.task_id, position: c.seed_position, task_version: w.task_version, initial_sha256: w.initial_sha256 }; });
    const manifest = buildManifest({
      sessionId, worker: options.worker, workers: options.workers, executor: config.executor, plan, tasks: adapter.tasks(), witnesses,
      seedMapping: pairs.map(c => ({ task_id: c.task_id, ...adapter!.seedMapping(c.task_id, c.seed_position) })),
      models: describeProviders(config), prices: { version: source.table.version, sha256: source.sha256, synthetic: Boolean(source.table.synthetic) },
      verifierVersion: verifier.version, library: library ? libraryRecord(library) : null, engine,
      settings: { limits: config.limits, retry: config.retry, sampling: config.sampling, wait_policy: config.wait_policy, max_attempts_per_cell: config.max_attempts_per_cell, adapter: config.adapter, capture: Boolean(config.capture), safety_mode: runtime?.getConfig().safety?.mode ?? null, isolation: isolationSetting(config), ...(sites ? { sites: siteSetting(config, sites, planned.filter(d => blocked.has(d.task_id))) } : {}) }
    });
    await options.hooks?.beforeFreeze?.();
    const record = freezeRun(runDir, { protocol: { id: PROTOCOL_ID, sha256: PROTOCOL_SHA256 }, plan: planDigests, sharding: { workers: options.workers }, invariant: invariantOf(manifest) });
    const prices = freezePriceTable(runDir, source, config.prices);
    fence('session start');
    recordManifest(dir, { ...manifest, run_id: record.run_id, epoch: epoch.epoch }, fence);
    const mine = cellsForWorker(cells, options.workers, options.worker);
    for (const cell of mine) { const claim = readClaim(runDir, cell.key); if (claim && claim.worker !== options.worker) throw new Error(`Cell ${cell.key} is claimed by shard w${claim.worker}; refusing to start w${options.worker}.`); }
    const sealedElsewhere = new Set([...sealedAnywhere(runDir)].filter(([, shards]) => shards.some(shard => shard !== name)).map(([cell]) => cell));
    ledger = new ShardLedger(dir, { fence });
    const frozenWitnesses = new Map((record.invariant.witnesses as typeof witnesses).map(w => [witnessKey(w.task_id, w.position), { task_version: w.task_version, initial_sha256: w.initial_sha256 }]));
    // Review r8 §4.1: the gateway route seals come from the run record (frozen by the first session), never from the
    // configuration as it reads now; every send compares the live configuration with them.
    const seals = Object.fromEntries((record.invariant.models as Array<{ model: string; provider: string; options?: { route_seal_sha256?: string } }>).filter(m => m.provider === 'gateway' && m.options?.route_seal_sha256).map(m => [m.model, m.options!.route_seal_sha256!]));
    const routes = gatewayRoutes(config);
    const halted = () => options.halted?.() ?? routes.map(r => r.haltReason()).find(Boolean) ?? null;
    const deps: RunnerDeps = {
      meter: new ProviderMeter(ledger, prices, undefined, faults, authority), ledger, library: LibraryView.of(library), providerFor: providerFactory(config, { shardDir: dir, seals }),
      agent: { limits: config.limits, retry: config.retry, sampling: config.sampling }, faults
    };
    const launcher = config.isolation?.launcher === 'container' ? containerLauncher(config.isolation, options.docker) : new ProcessLauncher();
    const runner = isolated ? new IsolatedAttemptRunner(deps, { launcher, backend: config.executor === 'browser' ? 'browser' : 'http-sim', waitPolicy: config.wait_policy })
      : runtime ? new BrowserAttemptRunner(runtime, deps) : new SimAttemptRunner(deps);
    const capturePath = config.capture ? join(runDir, 'captures', `w${options.worker}.jsonl`) : undefined;
    const scheduler = new ShardScheduler(ledger, runner, verifier, adapter, {
      worker: options.worker, sessionId, epoch: epoch.epoch, runId: record.run_id, maxAttemptsPerCell: config.max_attempts_per_cell, timeBudgetMs: config.limits.timeBudgetMs, witnesses: frozenWitnesses,
      limit: options.limit, capturePath, faults, hooks: options.hooks, claim: cell => { claimCell(runDir, cell.key, epoch); }, authority, halted
    });
    return await scheduler.run(mine, sealedElsewhere);
  } finally {
    ledger?.close();
    await verifier?.close().catch(() => undefined);
    await runtime?.close().catch(() => undefined);
    await adapter?.stop().catch(() => undefined);
    if (runtimeDir && existsSync(runtimeDir)) { try { rmSync(runtimeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* the browser may still hold a file; the temp dir is left behind */ } }
    epoch.release();
  }
}
