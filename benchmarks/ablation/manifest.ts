import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { arch, platform, release } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ARMS, armById, armFlags } from './arms.js';
import { canonicalJson } from './canonical.js';
import { JsonlAppender, readRows, sha256 } from './ledger.js';
import type { PlanFile } from './plan.js';
import type { LibraryRecord } from './library.js';
import { PROTOCOL_ID, PROTOCOL_SHA256 } from './protocol.js';
import { promptHashes } from './tools.js';
import type { TaskSpec } from './types.js';

/**
 * Run manifest, one row per run/resume session of a worker (manifests.jsonl in the shard). Fields that define "the same
 * work" must not change across sessions of a run; a resume with a different commit, lock file, plan, prompts, tools,
 * prices, verifier or library is refused.
 */

const repoRoot = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..');

export interface ManifestInput {
  sessionId: string;
  worker: number;
  workers: number;
  executor: string;
  plan: PlanFile;
  tasks: TaskSpec[];
  /** The initial-state witness each planned (task, seed position) must show (frozen with the run; review r6 §2.4). */
  witnesses: Array<{ task_id: string; position: number; task_version: string; initial_sha256: string }>;
  /** Decision 7: (task, seed position) of the plan → the benchmark's own seed and its order. */
  seedMapping: Array<{ task_id: string; position: number; official_seed: string | number | null; order: number }>;
  models: Array<{ model: string; provider: string; synthetic: boolean; base_url?: string; options?: Record<string, unknown> }>;
  prices: { version: string; sha256: string; synthetic: boolean };
  verifierVersion: string;
  library: LibraryRecord | null;
  engine: { kind: string; version: string | null; headless: boolean };
  settings: Record<string, unknown>;
}

function git(args: string[]): string | null {
  try { return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; }
}

/** Commit, and for a dirty tree the hash of the status and tracked diff, so a resume on other uncommitted code is refused. */
function gitState(): { commit: string | null; dirty: boolean; diff_sha256: string | null } {
  const status = git(['status', '--porcelain']) ?? '';
  return { commit: git(['rev-parse', 'HEAD']), dirty: status.length > 0, diff_sha256: status ? sha256(status + '\0' + (git(['diff', 'HEAD']) ?? '')) : null };
}

function sourceFiles(dir: string, keep: (path: string) => boolean): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (name === 'runs' || name === 'node_modules') return [];
    return statSync(path).isDirectory() ? sourceFiles(path, keep) : keep(path) ? [path] : [];
  });
}

/**
 * SHA-256 over the harness, the runtime sources and the lock file (by relative path), whether or not git is there. The
 * verifier directory is left out: the executor does not read the verifier's files (its expected states); the verifier
 * reports its own version digest (review r6 §1.2, §5.1).
 */
export function sourceDigest(): string {
  const verifierDir = join(repoRoot, 'benchmarks', 'ablation', 'verifier');
  const files = [...sourceFiles(join(repoRoot, 'benchmarks', 'ablation'), p => /\.(ts|json)$/.test(p) && !p.startsWith(verifierDir)), ...sourceFiles(join(repoRoot, 'src'), p => p.endsWith('.ts')), join(repoRoot, 'package-lock.json')].filter(existsSync);
  return sha256(files.map(file => relative(repoRoot, file).replace(/\\/g, '/')).sort().map(rel => `${rel}\0${sha256(readFileSync(join(repoRoot, rel)))}`).join('\n'));
}

export function buildManifest(input: ManifestInput): Record<string, unknown> {
  const lock = join(repoRoot, 'package-lock.json');
  const arms = Object.fromEntries(input.plan.config.arms.map(id => { const arm = armById(id); return [id, { flags: armFlags(arm), ...promptHashes(arm) }]; }));
  return {
    schema: 'wm-ablation-manifest/2',
    protocol: { id: PROTOCOL_ID, sha256: PROTOCOL_SHA256 },
    session_id: input.sessionId,
    started_at: new Date().toISOString(),
    worker: input.worker, workers: input.workers, executor: input.executor,
    git: gitState(),
    source_sha256: sourceDigest(),
    waymark_version: JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).version,
    node: process.version, os: { platform: platform(), release: release(), arch: arch() },
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    engine: input.engine,
    dependency_lock_sha256: existsSync(lock) ? sha256(readFileSync(lock)) : null,
    plan: { count: input.plan.count, cells_sha256: input.plan.cells_sha256, seed: input.plan.config.seed, config_sha256: sha256(JSON.stringify(input.plan.config)) },
    task_list_sha256: sha256(JSON.stringify(input.tasks.map(task => ({ id: task.id, intent: task.intent, start: task.start })))),
    seed_mapping: input.seedMapping,
    witnesses: input.witnesses,
    models: input.models, price_table: input.prices, verifier_version: input.verifierVersion, library: input.library,
    arms, arm_registry_sha256: sha256(JSON.stringify(ARMS)),
    settings: input.settings
  };
}

export const INVARIANT_FIELDS = ['protocol', 'executor', 'git', 'source_sha256', 'waymark_version', 'node', 'os', 'engine', 'workers', 'dependency_lock_sha256', 'plan', 'task_list_sha256', 'seed_mapping', 'witnesses', 'models', 'price_table', 'verifier_version', 'library', 'arms', 'arm_registry_sha256', 'settings'] as const;

/** The fields of a session manifest that define the work (frozen in the run record by the first session). */
export function invariantOf(manifest: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(INVARIANT_FIELDS.map(field => [field, manifest[field] ?? null]));
}

/** Differences in the fields that define the work, between the run record's invariant and a session manifest. */
export function manifestDrift(invariant: Record<string, unknown>, next: Record<string, unknown>): string[] {
  return INVARIANT_FIELDS.filter(field => canonicalJson(invariant[field] ?? null) !== canonicalJson(next[field] ?? null));
}

/** Every manifest of the run, shard by shard in name order, sessions in order. */
export function runManifests(runDir: string): Array<{ shard: string; manifest: Record<string, unknown> }> {
  const shards = join(runDir, 'shards');
  return (existsSync(shards) ? readdirSync(shards).sort() : []).flatMap(shard => readRows<Record<string, unknown>>(join(shards, shard, 'manifests.jsonl')).rows.map(manifest => ({ shard, manifest })));
}

/** Appends a session's manifest (after claims.freezeRun compared its invariant with the run record). */
export function recordManifest(shardDir: string, manifest: Record<string, unknown>, fence: (where: string) => void): void {
  fence('manifests.jsonl');
  const writer = new JsonlAppender(join(shardDir, 'manifests.jsonl'));
  try { writer.append(manifest, true); } finally { writer.close(); }
}
