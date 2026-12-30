import { existsSync, readFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { EnvironmentRecord, Owner, Ref } from './adapters/types.js';
import type { AttemptEnded, AttemptQuarantined, AttemptStarted } from './attempts.js';
import { canonicalSha256, sha256 } from './canonical.js';
import { createOnce } from './claims.js';
import type { PlanCell } from './types.js';

/**
 * Two-phase evidence (review r6 §2.4, §5). Phase one: when an attempt ends (or is quarantined) the executor commits an
 * immutable attempt record, attempt_index/<attempt_id>.json, created once and never rewritten. It binds the owner
 * (run, cell, attempt, worker, session, epoch), the plan row, the attempt's start/end rows, references (path, bytes,
 * SHA-256) to the executor's declaration and the environment's record, and the byte ranges of the attempt's rows in
 * every executor file (an attempt's rows are contiguous: attempts of a shard run one at a time). Phase two: the
 * verifier is told (attempt id, index digest), reads only that record and what it references, re-hashes everything,
 * and writes its verdict bound to the index digest; it never waits for a final seal that would contain its own verdict.
 */

export const EXECUTION_FILES = ['requests', 'actions', 'observations', 'resources'] as const;
export type ExecutionFile = typeof EXECUTION_FILES[number];

/** A byte range [from, to) of an append-only file, with its row count and digest. */
export interface Range { file: string; from: number; to: number; rows: number; sha256: string }

/** The executor's declaration of one attempt (evidence/<attempt_id>.json): what only the executor knows. */
export interface Declaration {
  schema: 'wm-ablation-declaration/1';
  attempt_id: string;
  cell: string;
  answer: string | null;
  browser_witness: Record<string, unknown> | null;
  /** The page address when the agent loop ended (real sites: where the official evaluation starts). */
  final_url?: string | null;
}

export interface AttemptIndex {
  schema: 'wm-ablation-attempt-index/1';
  owner: Owner;
  plan_row: { key: string; order: number; block: string; coords_sha256: string };
  executor: string;
  started: AttemptStarted;
  ended: AttemptEnded | null;
  quarantined: AttemptQuarantined | null;
  declaration: Ref | null;
  env_record: Ref | null;
  execution: Record<ExecutionFile, Range>;
}

export const ATTEMPT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const indexRelPath = (attemptId: string) => `attempt_index/${attemptId}.json`;

export function planRow(cell: PlanCell): AttemptIndex['plan_row'] {
  return { key: cell.key, order: cell.order, block: cell.block, coords_sha256: canonicalSha256(cell.coords) };
}

/** Range over bytes already read (a snapshot) or over a file on disk. */
export function rangeOf(file: string, bytes: Buffer, from: number, to = bytes.length): Range {
  const slice = bytes.subarray(from, to);
  return { file, from, to, rows: slice.toString('utf8').split('\n').filter(Boolean).length, sha256: sha256(slice) };
}

export function refOf(path: string, bytes: Buffer): Ref {
  return { path, bytes: bytes.length, sha256: sha256(bytes) };
}

/** Writes the index once; returns its digest. A second write for the same attempt is refused. */
export function commitIndex(shard: string, index: AttemptIndex): { path: string; sha256: string } {
  const text = JSON.stringify(index, null, 2) + '\n', path = indexRelPath(index.owner.attempt_id);
  if (!createOnce(join(shard, path), text)) throw new Error(`attempt record ${path} exists already; an attempt record is never rewritten`);
  return { path, sha256: sha256(text) };
}

/** Bytes of a shard-relative path, only inside the shard (no ".." or absolute paths), or undefined. */
export function shardFile(shard: string, rel: string, read: (path: string) => Buffer | undefined = path => existsSync(path) ? readFileSync(path) : undefined): Buffer | undefined {
  if (!/^[\w./-]+$/.test(rel) || rel.split('/').some(part => part === '..' || part === '')) return undefined;
  const full = resolve(shard, rel);
  if (!full.startsWith(resolve(shard) + sep)) return undefined;
  return read(full);
}

/** Every reference and range of an index re-hashed against the bytes now present; problems, empty when all hold. */
export function recheckIndex(index: AttemptIndex, read: (rel: string) => Buffer | undefined): string[] {
  const problems: string[] = [];
  for (const [what, ref] of [['declaration', index.declaration], ['environment record', index.env_record]] as const) {
    if (!ref) continue;
    const bytes = read(ref.path);
    if (!bytes) problems.push(`${what} ${ref.path} is missing`);
    else if (bytes.length !== ref.bytes || sha256(bytes) !== ref.sha256) problems.push(`${what} ${ref.path} changed after the attempt record`);
  }
  for (const file of EXECUTION_FILES) {
    const range = index.execution[file];
    const bytes = read(range.file);
    if (!bytes) { if (range.to > 0) problems.push(`${range.file} is missing`); continue; }
    if (bytes.length < range.to || sha256(bytes.subarray(range.from, range.to)) !== range.sha256) problems.push(`${range.file} bytes ${range.from}-${range.to} changed after the attempt record`);
  }
  return problems;
}

/** Files an environment record names besides itself (a recorded official evaluation): evidence like the record. */
export const filesNamedBy = (env: EnvironmentRecord | null | undefined): Ref[] => (env?.site?.official.trace ? [env.site.official.trace] : []);

export function recheckNamed(env: EnvironmentRecord | null | undefined, read: (rel: string) => Buffer | undefined): string[] {
  return filesNamedBy(env).flatMap(ref => {
    const bytes = read(ref.path);
    return !bytes ? [`${ref.path} is missing`] : bytes.length !== ref.bytes || sha256(bytes) !== ref.sha256 ? [`${ref.path} changed after the environment record`] : [];
  });
}

/** The parsed rows of an index's execution ranges. */
export function rowsInRanges(index: AttemptIndex, read: (rel: string) => Buffer | undefined): Record<ExecutionFile, Array<Record<string, unknown>>> {
  const out = {} as Record<ExecutionFile, Array<Record<string, unknown>>>;
  for (const file of EXECUTION_FILES) {
    const range = index.execution[file], bytes = read(range.file);
    out[file] = (bytes ? bytes.subarray(range.from, range.to).toString('utf8').split('\n').filter(Boolean) : []).flatMap(line => { try { return [JSON.parse(line) as Record<string, unknown>]; } catch { return [{ torn: true }]; } });
  }
  return out;
}
