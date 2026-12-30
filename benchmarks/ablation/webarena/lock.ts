import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { canonicalJson, canonicalSha256, sha256 } from '../canonical.js';
import { cliRunner, DOCKER_ENGINE, isSubstitute, type EngineSpec } from './engine.js';
import type { FactRequest } from './evidence.js';
import { openSites } from './liveSites.js';
import { loadPinnedManifest, WEBARENA_RELEASE } from './pin.js';
import { parseRawManifest, SITES, type RawTask, type Site } from './rawManifest.js';
import { ruleFor, RULES_VERSION } from './rules.js';
import { SITE_SPECS } from './sites.js';
import { DockerSitePool, httpReadiness, webarenaSeed, type DockerSiteImage, type SitePool } from './sitePool.js';

/**
 * The site lock: what "the same environment" means for a run on real sites. Question: which images, and which initial
 * state does each task start from on them? Made once on the machine that holds the images, before any model runs;
 * a run names the file, freezes its digest, and stops an attempt whose restored state is not the locked one.
 * Invariants: images are named by id (a tag can be loaded over); a task's initial state is locked only after two fresh
 * copies gave the same digest; the file holds digests only (the facts themselves are the judge's material); a lock made
 * through anything but plain docker says so.
 */

export interface LockedSite {
  /** The image id as loaded (docker image inspect .Id). */
  image_id: string;
  /** Free text: which build this is ("official archive postmill-populated-exposed-withimg.tar", or a derived image). */
  source: string;
  /** SHA-256 of the archive the image was loaded from, when it was taken. */
  archive_sha256: string | null;
  /** Host directory for a site that reads its data from one (wikipedia). */
  data_path: string | null;
}

export interface SiteLock {
  schema: 'wm-webarena-site-lock/1';
  made_at: string;
  release: string;
  rules: string;
  substitute_engine: boolean;
  revision: string;
  sites: Partial<Record<Site, LockedSite>>;
  /** Task id -> digest of its initial state. */
  witnesses: Record<string, { initial_sha256: string }>;
}

export const revisionOf = (sites: SiteLock['sites']) => `sites-${canonicalSha256(sites).slice(0, 16)}`;

const HEX = /^[0-9a-f]{64}$/;
export function lockProblems(v: unknown): string[] {
  const p: string[] = [], isObject = (x: unknown): x is Record<string, unknown> => Boolean(x) && typeof x === 'object' && !Array.isArray(x);
  if (!isObject(v)) return ['the site lock is not a JSON object'];
  const known = ['schema', 'made_at', 'release', 'rules', 'substitute_engine', 'revision', 'sites', 'witnesses'];
  for (const k of Object.keys(v)) if (!known.includes(k)) p.push(`unknown key ${k}`);
  if (v.schema !== 'wm-webarena-site-lock/1') p.push(`schema ${JSON.stringify(v.schema)}`);
  if (v.release !== WEBARENA_RELEASE) p.push(`made for release ${String(v.release)}, this code compiles ${WEBARENA_RELEASE}`);
  if (v.rules !== RULES_VERSION) p.push(`made with rules ${String(v.rules)}, this code has ${RULES_VERSION}`);
  if (typeof v.substitute_engine !== 'boolean') p.push('substitute_engine must be true or false');
  if (!isObject(v.sites) || !Object.keys(v.sites).length) p.push('no sites');
  else {
    for (const [site, raw] of Object.entries(v.sites)) {
      if (!SITES.includes(site as Site)) { p.push(`unknown site ${site}`); continue; }
      const s = raw as Partial<LockedSite>;
      if (!isObject(raw) || Object.keys(raw).sort().join() !== 'archive_sha256,data_path,image_id,source') { p.push(`${site}: needs image_id, source, archive_sha256, data_path and nothing else`); continue; }
      if (!/^sha256:[0-9a-f]{64}$/.test(String(s.image_id))) p.push(`${site}: image_id must be a full image id`);
      if (s.archive_sha256 !== null && !HEX.test(String(s.archive_sha256))) p.push(`${site}: archive_sha256`);
      if (SITE_SPECS[site as Site].not_deployable) p.push(`${site}: ${SITE_SPECS[site as Site].not_deployable}`);
      if ((SITE_SPECS[site as Site].data_mount !== null) !== (typeof s.data_path === 'string' && isAbsolute(s.data_path))) p.push(`${site}: data_path must ${SITE_SPECS[site as Site].data_mount ? 'be the absolute host directory of its data' : 'be null'}`);
    }
    if (v.revision !== revisionOf(v.sites as SiteLock['sites'])) p.push('revision does not match its sites');
  }
  if (!isObject(v.witnesses)) p.push('witnesses');
  else for (const [task, w] of Object.entries(v.witnesses)) if (!/^\d+$/.test(task) || !isObject(w) || Object.keys(w).join() !== 'initial_sha256' || !HEX.test(String(w.initial_sha256))) p.push(`witness of task ${task}`);
  return p;
}

export function parseLock(bytes: Buffer | string): { lock: SiteLock; sha256: string } {
  let v: unknown;
  try { v = JSON.parse(bytes.toString()); } catch (err) { throw new Error(`the site lock is not JSON: ${(err as Error).message}`); }
  const problems = lockProblems(v);
  if (problems.length) throw new Error(`the site lock cannot be used: ${problems.join('; ')}`);
  return { lock: v as SiteLock, sha256: sha256(bytes) };
}

/** The Docker pool for a lock's sites, each started and checked as its table entry says. */
export function poolFor(sites: SiteLock['sites'], engine: EngineSpec, options: { interval_ms?: number } = {}): DockerSitePool {
  const images: Partial<Record<Site, DockerSiteImage>> = {};
  for (const [site, locked] of Object.entries(sites) as Array<[Site, LockedSite]>) {
    const spec = SITE_SPECS[site];
    images[site] = {
      image_id: locked.image_id, container_port: spec.container_port, ready_path: spec.ready.path, ready_marker: spec.ready.marker, timeout_ms: spec.ready.timeout_ms, command: spec.command, configure: spec.configure,
      ...(spec.data_mount && locked.data_path ? { read_only_mount: { source: locked.data_path, target: spec.data_mount.target } } : {})
    };
  }
  return new DockerSitePool({ context: engine.context, revision: revisionOf(sites), images, runner: cliRunner(engine.command), probe: httpReadiness, ...(options.interval_ms ? { sleep: () => new Promise<void>(r => setTimeout(r, options.interval_ms)) } : {}) });
}

/** The facts each site of a task has to give at its start (its rule's; none for a task without one). */
export function factsOf(task: RawTask): Map<Site, FactRequest[]> {
  const rule = ruleFor(task);
  return new Map(rule ? [[rule.site, rule.facts(task)]] : []);
}

/** The initial state of every task on one fresh copy of its sites. */
async function witnessRound(pool: SitePool, tasks: RawTask[], round: number): Promise<Record<string, string>> {
  const out: Record<string, string> = {}, groups = new Map<string, RawTask[]>();
  for (const t of tasks) { const k = [...t.sites].sort().join('+'); groups.set(k, [...(groups.get(k) ?? []), t]); }
  for (const group of groups.values()) {
    const id = randomUUID(), owner = { run_id: 'site-lock', cell: `round-${round}`, attempt_id: id, worker: 0, session_id: id, epoch: 0 };
    const open = await openSites({ pool, owner, lease_id: `pl-${id}`, sites: [...group[0].sites].sort() as Site[], seed: webarenaSeed(String(group[0].task_id), 0, 0), entry: () => ({ attempt: null }) });
    try {
      for (const t of group) out[String(t.task_id)] = canonicalSha256(await open.data.states(factsOf(t), open.image_ids, open.principals, false));
    } finally {
      await open.entries.retire();
      const released = await open.lease.release();
      if (!released.clean) throw new Error(`the copy used for the lock could not be removed: ${released.quarantine_reason}`);
    }
  }
  return out;
}

export async function makeLock(o: { sites: SiteLock['sites']; engine: EngineSpec; tasks: RawTask[]; pool?: SitePool }): Promise<SiteLock> {
  const pool = o.pool ?? poolFor(o.sites, o.engine);
  const first = await witnessRound(pool, o.tasks, 1), second = await witnessRound(pool, o.tasks, 2);
  const differ = Object.keys(first).filter(id => first[id] !== second[id]);
  if (differ.length) throw new Error(`two fresh copies gave different initial states for task(s) ${differ.join(', ')}; nothing is locked`);
  return { schema: 'wm-webarena-site-lock/1', made_at: new Date().toISOString(), release: WEBARENA_RELEASE, rules: RULES_VERSION, substitute_engine: isSubstitute(o.engine), revision: revisionOf(o.sites), sites: o.sites, witnesses: Object.fromEntries(Object.entries(first).map(([id, initial_sha256]) => [id, { initial_sha256 }])) };
}

const USAGE = `usage: npx tsx benchmarks/ablation/webarena/lock.ts --images <images.json> --out <lock.json> [--tasks 27,399,595] [--context desktop-linux]
  images.json: { "reddit": { "image_id": "sha256:...", "source": "...", "archive_sha256": null, "data_path": null }, ... }
  --tasks: default every task that has a business rule and whose sites are in images.json.
  Starts and removes two copies of each site; needs the images loaded; nothing is downloaded.`;

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { images: { type: 'string' }, out: { type: 'string' }, tasks: { type: 'string' }, context: { type: 'string' }, engine: { type: 'string' } }, strict: true });
  if (!values.images || !values.out) throw new Error(USAGE);
  const sites = JSON.parse(readFileSync(values.images, 'utf8')) as SiteLock['sites'], all = parseRawManifest(loadPinnedManifest());
  const wanted = values.tasks?.split(',').map(Number);
  const tasks = all.filter(t => (wanted ? wanted.includes(t.task_id) : ruleFor(t) !== null) && t.sites.every(s => s in sites));
  if (!tasks.length || (wanted && tasks.length !== wanted.length)) throw new Error('a task asked for does not exist or has a site that images.json does not name');
  const engine: EngineSpec = { command: values.engine ? JSON.parse(values.engine) as string[] : DOCKER_ENGINE.command, context: values.context ?? DOCKER_ENGINE.context };
  const lock = await makeLock({ sites, engine, tasks }), text = JSON.stringify(JSON.parse(canonicalJson(lock)), null, 2) + '\n';
  parseLock(text);
  writeFileSync(values.out, text, { flag: 'wx' });
  console.log(JSON.stringify({ lock: values.out, sha256: sha256(text), revision: lock.revision, tasks: Object.keys(lock.witnesses).length, substitute_engine: lock.substitute_engine }, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(err => { console.error((err as Error).message); process.exitCode = 1; });
