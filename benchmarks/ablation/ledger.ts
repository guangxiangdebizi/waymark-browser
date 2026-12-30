import { createHash } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createOnce } from './claims.js';
import { EFFECT_FILE, EFFECTS_DIR, SHARD_LOGS } from './sealedSet.js';

/**
 * Append-only JSONL ledger, one directory per worker shard. Each row is written with a single write call, so a killed
 * process leaves whole rows (the OS keeps what was written); boundary rows are also fsynced against machine crashes.
 * Seals record the SHA-256 of each file's prefix: appends stay possible, rewriting sealed history is detected.
 */

/** Files written by the executor. verdicts.jsonl is written by the verifier process only. */
export const EXECUTOR_FILES = ['attempts', 'requests', 'actions', 'observations', 'resources'] as const;
export const LEDGER_FILES = [...EXECUTOR_FILES, 'verdicts'] as const;
/** dependencies.jsonl exists only in a shard with tasks that cannot run where it ran (scheduler.DependencyRow). */
export type ExecutorFile = typeof EXECUTOR_FILES[number] | 'dependencies';
export type LedgerFile = typeof LEDGER_FILES[number] | 'dependencies';

export const shardDir = (runDir: string, worker: number) => join(runDir, 'shards', `w${worker}`);
export const ledgerPath = (dir: string, file: LedgerFile) => join(dir, `${file}.jsonl`);

export function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

export class JsonlAppender {
  private fd: number;

  constructor(readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.fd = openSync(path, 'a+');
    // A row torn by a crash is closed off so the next row starts on its own line; readers report it.
    const size = statSync(path).size;
    if (size > 0) {
      const last = Buffer.alloc(1);
      readSync(this.fd, last, 0, 1, size - 1);
      if (last[0] !== 0x0a) writeSync(this.fd, '\n');
    }
  }

  append(row: object, durable = false): void {
    writeSync(this.fd, JSON.stringify(row) + '\n');
    if (durable) fsyncSync(this.fd);
  }

  sync(): void {
    if (this.fd >= 0) fsyncSync(this.fd);
  }

  close(): void {
    if (this.fd >= 0) { fsyncSync(this.fd); closeSync(this.fd); this.fd = -1; }
  }
}

export interface ReadResult<T> { rows: T[]; invalid: Array<{ line: number; bytes: number }> }

export function readRows<T>(path: string): ReadResult<T> {
  if (!existsSync(path)) return { rows: [], invalid: [] };
  const rows: T[] = [], invalid: ReadResult<T>['invalid'] = [];
  const lines = readFileSync(path, 'utf8').split('\n');
  for (const [i, line] of lines.entries()) {
    if (!line) continue;
    try { rows.push(JSON.parse(line) as T); } catch { invalid.push({ line: i + 1, bytes: Buffer.byteLength(line) }); }
  }
  return { rows, invalid };
}

/**
 * The executor's writers for one shard. fence (review r6 §2.1): checked before every row and every evidence file, so a
 * session that no longer holds the newest epoch of its shard writes nothing more.
 */
export class ShardLedger {
  private readonly writers = new Map<ExecutorFile, JsonlAppender>();
  readonly fence: (where: string) => void;

  constructor(readonly dir: string, options: { fence?: (where: string) => void } = {}) {
    mkdirSync(join(dir, 'evidence'), { recursive: true });
    this.fence = options.fence ?? (() => undefined);
    // Open every writer now: a row torn by a crash is closed off before any attempt range is measured.
    for (const file of EXECUTOR_FILES) this.writers.set(file, new JsonlAppender(ledgerPath(dir, file)));
  }

  /** Current byte size of each execution file (the start of the next attempt's range). */
  offsets(): Record<Exclude<ExecutorFile, 'attempts' | 'dependencies'>, number> {
    const size = (file: ExecutorFile) => existsSync(ledgerPath(this.dir, file)) ? statSync(ledgerPath(this.dir, file)).size : 0;
    return { requests: size('requests'), actions: size('actions'), observations: size('observations'), resources: size('resources') };
  }

  write(file: ExecutorFile, row: object, durable = false): void {
    this.fence(`${file}.jsonl`);
    let writer = this.writers.get(file);
    if (!writer) { writer = new JsonlAppender(ledgerPath(this.dir, file)); this.writers.set(file, writer); }
    writer.append(row, durable);
  }

  read<T>(file: LedgerFile): ReadResult<T> {
    return readRows<T>(ledgerPath(this.dir, file));
  }

  /** Writes evidence atomically and returns what the attempt row seals: relative path and SHA-256 of the bytes. */
  writeEvidence(attemptId: string, evidence: object): { file: string; sha256: string; bytes: number } {
    this.fence('evidence');
    const body = JSON.stringify(evidence, null, 2) + '\n';
    const file = `evidence/${attemptId}.json`;
    if (!createOnce(join(this.dir, file), body)) throw new Error(`${file} exists already; evidence is never rewritten`);
    return { file, sha256: sha256(body), bytes: Buffer.byteLength(body) };
  }

  /** fsync every open file of the shard (before an attempt ends and before a cell is sealed). */
  sync(): void {
    for (const writer of this.writers.values()) writer.sync();
  }

  close(): void {
    for (const writer of this.writers.values()) writer.close();
    this.writers.clear();
  }
}

/**
 * files: every shard log (sealedSet.SHARD_LOGS) by prefix; effects: the effect records (authority/) this seal saw
 * first, each with its SHA-256 (review r7 §2.2: the environment journal, the gateway field record and the fates are
 * sealed like the ledger).
 */
export interface SealEntry { seq: number; at: string; files: Record<string, { bytes: number; rows: number; sha256: string }>; effects?: Array<[string, string]> }

function prefixOf(path: string, bytes: number): Buffer {
  if (!existsSync(path)) return Buffer.alloc(0);
  return readFileSync(path).subarray(0, bytes);
}

/** Seals the current prefix of every shard log and every new effect record (appends a row to seals.jsonl). */
export function sealShard(dir: string, fence: (where: string) => void = () => undefined): SealEntry {
  fence('seals.jsonl');
  const seals = readRows<SealEntry>(join(dir, 'seals.jsonl')).rows;
  const files: SealEntry['files'] = {};
  for (const file of SHARD_LOGS) {
    const path = join(dir, `${file}.jsonl`);
    const data = existsSync(path) ? readFileSync(path) : Buffer.alloc(0);
    files[file] = { bytes: data.length, rows: data.toString('utf8').split('\n').filter(Boolean).length, sha256: sha256(data) };
  }
  const seen = new Set(seals.flatMap(seal => (seal.effects ?? []).map(([name]) => name)));
  const effectsDir = join(dir, EFFECTS_DIR);
  const effects = (existsSync(effectsDir) ? readdirSync(effectsDir).filter(name => EFFECT_FILE.test(name) && !seen.has(name)).sort() : []).map((name): [string, string] => [name, sha256(readFileSync(join(effectsDir, name)))]);
  const entry: SealEntry = { seq: seals.length + 1, at: new Date().toISOString(), files, effects };
  const writer = new JsonlAppender(join(dir, 'seals.jsonl'));
  try { writer.append(entry, true); } finally { writer.close(); }
  return entry;
}

/** Re-hashes every sealed prefix and effect record. Returns problems; empty means every seal still holds. */
export function checkSeals(dir: string): { seals: number; problems: string[] } {
  const { rows: seals, invalid } = readRows<SealEntry>(join(dir, 'seals.jsonl'));
  const problems = invalid.map(bad => `seals.jsonl line ${bad.line} is not JSON`);
  for (const seal of seals) {
    for (const [file, sealed] of Object.entries(seal.files)) {
      const path = join(dir, `${file}.jsonl`);
      const size = existsSync(path) ? statSync(path).size : 0;
      if (size < sealed.bytes) { problems.push(`seal ${seal.seq}: ${file}.jsonl is shorter (${size}) than sealed (${sealed.bytes})`); continue; }
      if (sha256(prefixOf(path, sealed.bytes)) !== sealed.sha256) problems.push(`seal ${seal.seq}: ${file}.jsonl sealed prefix changed`);
    }
    for (const [name, digest] of seal.effects ?? []) {
      const path = join(dir, EFFECTS_DIR, name);
      if (!existsSync(path) || sha256(readFileSync(path)) !== digest) problems.push(`seal ${seal.seq}: effect record ${name} is missing or changed`);
    }
  }
  return { seals: seals.length, problems };
}
