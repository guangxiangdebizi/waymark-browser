import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { canonicalJson, canonicalSha256, sha256 } from './canonical.js';

/**
 * The run's claim registry (review r6 §2.1): who may run which cell, decided before anything is paid for, with one
 * primitive for every record that must exist at most once.
 *
 * - createOnce: a record is written in full and synced to a private temporary file, then hard-linked under its name;
 *   the link fails when the name exists. Creating a record and publishing its content are one step, so no reader ever
 *   sees an empty or half-written lock, run record or claim, and two writers cannot both create one.
 * - frozen/run.json, the first-start transaction: run id, protocol, plan file digests, sharding and the invariant part
 *   of the session manifest, created once by the first session and compared field by field by every later one. A
 *   session whose plan, sharding or settings differ is refused before it sends a request.
 * - locks/w<i>/epoch-<n>.json: the holder of shard i as (worker, session, epoch). A session takes a shard by creating
 *   epoch n+1 after the holder of epoch n released it (epoch-<n>.released) or is gone (same host, process not alive):
 *   compare the old epoch and increment it in the one create, so two sessions taking over the same dead epoch cannot
 *   both win. A record that cannot be read is never taken over. Every request, ledger row, business write and seal
 *   checks that its session still holds the newest epoch (fence); a session that lost it does nothing more.
 * - claims/<sha256(cell)>.json: one shard per cell for the whole run, with the epoch that claimed it.
 */

/** Writes text under path only if no record of that name exists; false when one did. hooks: test barriers. */
export function createOnce(path: string, text: string | Buffer, hooks?: { beforePublish?: () => void }): boolean {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const fd = openSync(tmp, 'wx');
  try { if (typeof text === "string") writeSync(fd, text); else writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  try {
    hooks?.beforePublish?.();
    linkSync(tmp, path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  } finally { try { unlinkSync(tmp); } catch { /* already gone */ } }
}

function readRecord<T>(path: string, what: string): T {
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch (err) { throw new Error(`${what} (${path}) cannot be read: ${(err as Error).message}`); }
  try { return JSON.parse(text) as T; } catch { throw new Error(`${what} (${path}) is not a complete record (${Buffer.byteLength(text)} bytes); refusing to go on. Inspect it by hand.`); }
}

// ---------------------------------------------------------------------------------------------------------------
// The run record (first-start transaction)

export interface RunRecord {
  schema: 'wm-ablation-run/1';
  run_id: string;
  created_at: string;
  protocol: { id: string; sha256: string };
  plan: { plan_json_sha256: string; plan_jsonl_sha256: string; cells_sha256: string; count: number; config_sha256: string };
  sharding: { workers: number };
  /** The fields of the session manifest that define the work (manifest.INVARIANT_FIELDS), and their digest. */
  invariant: Record<string, unknown>;
  invariant_sha256: string;
}

export type RunProposal = Omit<RunRecord, 'schema' | 'run_id' | 'created_at' | 'invariant_sha256'>;

export const runRecordPath = (runDir: string) => join(runDir, 'frozen', 'run.json');

export function readRunRecord(runDir: string): RunRecord {
  const record = readRecord<RunRecord>(runRecordPath(runDir), 'run record');
  if (record.schema !== 'wm-ablation-run/1' || typeof record.run_id !== 'string' || !Number.isInteger(record.sharding?.workers)) throw new Error(`run record of ${runDir} has an unknown shape`);
  if (canonicalSha256(record.invariant) !== record.invariant_sha256) throw new Error(`run record of ${runDir}: invariant digest does not match its fields`);
  return record;
}

export const tryReadRunRecord = (runDir: string): RunRecord | undefined => existsSync(runRecordPath(runDir)) ? readRunRecord(runDir) : undefined;

/** What differs between a frozen run record and a session's proposal, field by field. */
export function runDifferences(record: RunRecord, proposal: RunProposal): string[] {
  const out: string[] = [];
  if (record.sharding.workers !== proposal.sharding.workers) out.push(`sharding (this run has ${record.sharding.workers} workers, the session asks for ${proposal.sharding.workers}; re-sharding would let a cell be owned twice)`);
  if (canonicalJson(record.protocol) !== canonicalJson(proposal.protocol)) out.push('protocol');
  for (const key of Object.keys(record.plan) as Array<keyof RunRecord['plan']>) if (record.plan[key] !== proposal.plan[key]) out.push(`plan.${key}`);
  const fields = new Set([...Object.keys(record.invariant), ...Object.keys(proposal.invariant)]);
  for (const field of [...fields].sort()) if (canonicalJson(record.invariant[field]) !== canonicalJson(proposal.invariant[field])) out.push(field);
  return out;
}

/**
 * The first session of a run creates frozen/run.json with everything that fixes the work; every later session (and a
 * session racing the first one) compares its own proposal with the record and is refused on any difference.
 */
export function freezeRun(runDir: string, proposal: RunProposal, hooks?: { beforePublish?: () => void }): RunRecord {
  const path = runRecordPath(runDir);
  if (!existsSync(path)) {
    const record: RunRecord = { schema: 'wm-ablation-run/1', run_id: randomUUID(), created_at: new Date().toISOString(), ...proposal, invariant_sha256: canonicalSha256(proposal.invariant) };
    createOnce(path, JSON.stringify(record, null, 2) + '\n', hooks);
  }
  const record = readRunRecord(runDir);
  const differs = runDifferences(record, proposal);
  if (differs.length) throw new Error(`Refusing to start: ${differs.join(', ')} differ from this run's frozen record (frozen/run.json, run ${record.run_id}). Nothing was sent. Start a new run directory for other settings.`);
  return record;
}

/** The fixed worker count of a run (from its run record). */
export function readSharding(runDir: string): { workers: number } {
  if (!existsSync(runRecordPath(runDir))) throw new Error(`${runDir} has no frozen/run.json: no session has started`);
  return readRunRecord(runDir).sharding;
}

// ---------------------------------------------------------------------------------------------------------------
// Shard epochs

/** took_over: the epoch before this one; previous_released: whether it was released (false: taken from a holder judged gone). */
export interface ShardHolder { worker: number; session_id: string; epoch: number; pid: number; host: string; at: string; took_over: number | null; previous_released?: boolean | null }

export class StaleEpochError extends Error {
  readonly code = 'STALE_EPOCH';
  constructor(message: string) { super(message); this.name = 'StaleEpochError'; }
}

const epochName = (n: number) => `epoch-${String(n).padStart(6, '0')}`;
const shardLockDir = (runDir: string, worker: number) => join(runDir, 'locks', `w${worker}`);

/** Epoch numbers present for a shard, ascending. */
export function shardEpochs(runDir: string, worker: number): number[] {
  const dir = shardLockDir(runDir, worker);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).map(name => /^epoch-(\d{6})\.json$/.exec(name)).filter((m): m is RegExpExecArray => m !== null).map(m => Number(m[1])).sort((a, b) => a - b);
}

export function readHolder(runDir: string, worker: number, epoch: number): ShardHolder {
  const holder = readRecord<ShardHolder>(join(shardLockDir(runDir, worker), `${epochName(epoch)}.json`), `shard w${worker} epoch ${epoch}`);
  if (holder.worker !== worker || holder.epoch !== epoch || typeof holder.session_id !== 'string') throw new Error(`shard w${worker} epoch ${epoch}: the lock record names another shard or epoch`);
  return holder;
}

export const epochReleased = (runDir: string, worker: number, epoch: number) => existsSync(join(shardLockDir(runDir, worker), `${epochName(epoch)}.released`));

function processAlive(holder: ShardHolder): boolean {
  try { process.kill(holder.pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM'; }
}

export interface ShardEpoch {
  readonly worker: number;
  readonly session_id: string;
  readonly epoch: number;
  /** Throws StaleEpochError unless this session still holds the newest epoch of its shard. */
  fence(where: string): void;
  /** Marks the epoch released (only while it is the newest). */
  release(): void;
}

export interface AcquireOptions {
  /** Liveness of a holder (default: same host and process alive). Tests replace it to revive an old lease. */
  alive?: (holder: ShardHolder) => boolean;
  hooks?: { beforePublish?: () => void };
}

/** Takes shard `worker` for this session as epoch n+1, or refuses. */
export function acquireShard(runDir: string, worker: number, sessionId: string, options: AcquireOptions = {}): ShardEpoch {
  const dir = shardLockDir(runDir, worker);
  const last = shardEpochs(runDir, worker).at(-1) ?? 0;
  if (last) {
    const holder = readHolder(runDir, worker, last);
    if (!epochReleased(runDir, worker, last)) {
      if (holder.host !== hostname()) throw new Error(`Shard w${worker} is held by host ${holder.host} (session ${holder.session_id}, epoch ${last}); release it there.`);
      if ((options.alive ?? processAlive)(holder)) throw new Error(`Shard w${worker} is in use by process ${holder.pid} (session ${holder.session_id}, epoch ${last}); one session per shard.`);
    }
  }
  const epoch = last + 1;
  const mine: ShardHolder = { worker, session_id: sessionId, epoch, pid: process.pid, host: hostname(), at: new Date().toISOString(), took_over: last || null, previous_released: last ? epochReleased(runDir, worker, last) : null };
  if (!createOnce(join(dir, `${epochName(epoch)}.json`), JSON.stringify(mine) + '\n', options.hooks)) throw new Error(`Shard w${worker}: another session took epoch ${epoch} first; refusing.`);
  return {
    worker, session_id: sessionId, epoch,
    fence(where: string) {
      const top = shardEpochs(runDir, worker).at(-1);
      if (top !== epoch || epochReleased(runDir, worker, epoch)) throw new StaleEpochError(`${where}: shard w${worker} epoch ${epoch} (session ${sessionId}) is no longer current (newest epoch ${top}); a stale session sends, writes and seals nothing.`);
    },
    release() {
      if (shardEpochs(runDir, worker).at(-1) === epoch) createOnce(join(dir, `${epochName(epoch)}.released`), JSON.stringify({ session_id: sessionId, at: new Date().toISOString() }) + '\n');
    }
  };
}

/**
 * Review r7 §2.1: the evidence of a takeover. A session of epoch n > 1 records, before it does anything, which effects
 * of older epochs it found without a fate and parked (authority.ts). verify-ledger requires one for every epoch after
 * the first, so the chain first holder -> takeover -> takeover is complete and every takeover says what it inherited.
 */
export interface HandoverRecord { schema: 'wm-ablation-handover/1'; worker: number; epoch: number; session_id: string; previous: number; previous_released: boolean; at: string; parked: Array<{ op: string; kind: string; went: boolean; attempt_id: unknown; cell: unknown }> }

export const handoverPath = (runDir: string, worker: number, epoch: number) => join(shardLockDir(runDir, worker), `${epochName(epoch)}.handover.json`);

export function recordHandover(runDir: string, holder: Pick<ShardEpoch, 'worker' | 'session_id' | 'epoch' | 'fence'>, parked: Array<{ op: string; kind: string; went: boolean; detail?: Record<string, unknown> }>): void {
  if (holder.epoch === 1) { if (parked.length) throw new Error('the first epoch of a shard cannot inherit effects'); return; }
  holder.fence('handover');
  const record: HandoverRecord = { schema: 'wm-ablation-handover/1', worker: holder.worker, epoch: holder.epoch, session_id: holder.session_id, previous: holder.epoch - 1, previous_released: epochReleased(runDir, holder.worker, holder.epoch - 1), at: new Date().toISOString(), parked: parked.map(p => ({ op: p.op, kind: p.kind, went: p.went, attempt_id: p.detail?.attempt_id ?? null, cell: p.detail?.cell ?? null })) };
  if (!createOnce(handoverPath(runDir, holder.worker, holder.epoch), JSON.stringify(record, null, 2) + '\n')) throw new Error(`shard w${holder.worker} epoch ${holder.epoch}: a handover record exists already`);
}

/** Shards whose newest epoch is not released (a session is running, or crashed without releasing it). */
export function heldLocks(runDir: string): string[] {
  const dir = join(runDir, 'locks');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).map(name => /^w(\d+)$/.exec(name)).filter((m): m is RegExpExecArray => m !== null).flatMap(m => {
    const worker = Number(m[1]), top = shardEpochs(runDir, worker).at(-1);
    return top && !epochReleased(runDir, worker, top) ? [`w${worker} epoch ${top}`] : [];
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Cell claims

const claimPath = (runDir: string, cell: string) => join(runDir, 'claims', `${sha256(cell).slice(0, 40)}.json`);

export interface Claim { cell: string; worker: number; session_id: string; epoch: number; at: string }

/** Claims a cell for a shard (atomically); idempotent for the same shard, refused for another. */
export function claimCell(runDir: string, cell: string, holder: Pick<ShardEpoch, 'worker' | 'session_id' | 'epoch' | 'fence'>): Claim {
  holder.fence('claim');
  const path = claimPath(runDir, cell);
  createOnce(path, JSON.stringify({ cell, worker: holder.worker, session_id: holder.session_id, epoch: holder.epoch, at: new Date().toISOString() } satisfies Claim) + '\n');
  const claim = readRecord<Claim>(path, `claim of ${cell}`);
  if (claim.cell !== cell || claim.worker !== holder.worker) throw new Error(`Cell ${cell} is claimed by shard w${claim.worker}; refusing to run it in w${holder.worker}.`);
  return claim;
}

export function readClaim(runDir: string, cell: string): Claim | undefined {
  const path = claimPath(runDir, cell);
  return existsSync(path) ? readRecord<Claim>(path, `claim of ${cell}`) : undefined;
}
