import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { sha256 } from '../canonical.js';
import { createOnce } from '../claims.js';
import { JsonlAppender } from '../ledger.js';
import type { EnvironmentRecord, Ref } from './types.js';

/**
 * The files an environment writes in its shard, the same for every adapter: its append-only journal
 * (env/journal.jsonl) and one record per lease (env/<attempt>.json, created once). Question: what did the environment
 * do, in its own words, and which leases did a stopped session leave open? A lease left open is closed by the next
 * session (review r7 §2.2): clean only when its entry refuses connections and whatever else it held (an adapter's own
 * check, e.g. containers) is confirmed gone; anything else is journaled as an unclean release and quarantines the
 * environment, so no further lease is granted and no formal table is made.
 */

export interface DanglingLease { lease_id: string; origins: string[] }

export class EnvironmentFiles {
  private readonly journal?: JsonlAppender;

  constructor(private readonly paths: { journalPath?: string; recordDir?: string } = {}) {
    if (paths.journalPath) this.journal = new JsonlAppender(paths.journalPath);
  }

  close(): void { this.journal?.close(); }

  size(): number { return this.paths.journalPath && existsSync(this.paths.journalPath) ? statSync(this.paths.journalPath).size : 0; }

  row(row: object): void { this.journal?.append(row, true); }

  /** Reference to the journal bytes written since `from`, relative to the shard directory. */
  range(from: number): EnvironmentRecord['journal'] {
    const { journalPath, recordDir } = this.paths;
    if (!journalPath || !recordDir) return { path: '', from: 0, to: 0, rows: 0, sha256: sha256('') };
    const bytes = readFileSync(journalPath).subarray(from);
    return { path: relative(join(recordDir, '..'), journalPath).replace(/\\/g, '/'), from, to: from + bytes.length, rows: bytes.toString('utf8').split('\n').filter(Boolean).length, sha256: sha256(bytes) };
  }

  /** Writes one file of a lease once (createOnce) and returns its reference relative to the shard directory. */
  writeOnce(name: string, text: string, what: string): Ref {
    const { recordDir } = this.paths;
    if (!recordDir) return { path: '', bytes: Buffer.byteLength(text), sha256: sha256(text) };
    mkdirSync(recordDir, { recursive: true });
    const path = join(recordDir, name);
    if (!createOnce(path, text)) throw new Error(`${what} exists already; not overwritten`);
    return { path: relative(join(recordDir, '..'), path).replace(/\\/g, '/'), bytes: Buffer.byteLength(text), sha256: sha256(text) };
  }

  /** Where a file of a lease goes when another process writes it (webarena/recorder.ts), and its reference afterwards. */
  pathOf(name: string): string {
    if (!this.paths.recordDir) throw new Error('this environment has no record directory');
    mkdirSync(this.paths.recordDir, { recursive: true });
    return join(this.paths.recordDir, name);
  }
  refOf(name: string): Ref {
    const path = this.pathOf(name), bytes = readFileSync(path);
    return { path: relative(join(this.paths.recordDir!, '..'), path).replace(/\\/g, '/'), bytes: bytes.length, sha256: sha256(bytes) };
  }

  writeRecord(attemptId: string, record: EnvironmentRecord): Ref {
    return this.writeOnce(`${attemptId}.json`, JSON.stringify(record, null, 2) + '\n', `environment record of attempt ${attemptId}`);
  }

  /** Leases a session did not close cleanly, each with the entries it opened: never released, or released unclean. */
  unclosed(): { dangling: DanglingLease[]; unclean: DanglingLease[] } {
    const { journalPath } = this.paths;
    if (!journalPath || !existsSync(journalPath)) return { dangling: [], unclean: [] };
    const rows = readFileSync(journalPath, 'utf8').split('\n').filter(Boolean).flatMap(line => { try { return [JSON.parse(line) as { type: string; lease_id: string; origin?: string; clean?: boolean }]; } catch { return []; } });
    const released = new Map(rows.filter(r => r.type === 'released').map(r => [r.lease_id, r.clean === true]));
    const which = (state: boolean | undefined) => rows.filter(r => r.type === 'lease' && released.get(r.lease_id) === state).map(r => ({ lease_id: r.lease_id, origins: rows.filter(e => e.type === 'entry' && e.lease_id === r.lease_id && e.origin).map(e => e.origin!) }));
    return { dangling: which(undefined), unclean: which(false) };
  }

  /**
   * Closes every lease a stopped session left open. `alsoGone` returns null when what the adapter itself held for the
   * lease is confirmed gone, else why not. A lease released unclean is checked again (its release row stays as it was
   * written, so the run stays out of the formal tables). Returns the reason to quarantine the environment, or null.
   */
  async closeDangling(alsoGone: (lease: DanglingLease) => Promise<string | null> = async () => null): Promise<string | null> {
    let quarantine: string | null = null;
    const { dangling, unclean } = this.unclosed();
    for (const lease of [...unclean, ...dangling]) {
      const answering: string[] = [];
      for (const origin of lease.origins) if (await fetch(origin, { signal: AbortSignal.timeout(1000) }).then(() => true, () => false)) answering.push(origin);
      const held = await alsoGone(lease);
      const problem = answering.length ? `entry ${answering.join(', ')} of a stopped session still answers` : held;
      if (problem) quarantine = problem;
      if (unclean.includes(lease)) continue;
      const reason = problem ?? `closed by a later session: ${lease.origins.length ? `entry ${lease.origins.join(', ')} refuses connections` : 'no entry was ever opened'}`;
      this.row({ type: 'released', lease_id: lease.lease_id, at: new Date().toISOString(), clean: !problem, by: 'successor', reason });
    }
    return quarantine;
  }
}
