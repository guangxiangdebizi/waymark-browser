import type { EnvironmentRecord } from './adapters/types.js';
import { canonicalJson } from './canonical.js';

/**
 * The environment journal checked whole (review r7 §2.2 journal-extra / dirty-release). An attempt record binds only
 * the byte range its environment record names; rows appended after it (a second commit of the same lease, a release
 * flipped to unclean) used to pass. Rules, per shard journal:
 * - every row parses, names a lease and has a known type;
 * - the journal is a sequence of lease segments, one lease at a time: a segment starts with its "lease" row, ends with
 *   exactly one "released" row, and no row of that lease comes after it (no interleaving, no orphan rows);
 * - every release is clean (a cleanup that could not be confirmed blocks the next lease and the formal table);
 * - receipts of a segment are numbered 1..n and are exactly the receipts of the lease's environment record, if any;
 * - a lease belongs to an attempt this shard started;
 * - the last segment may be open only while a session is running (recoverable mode).
 */

type Row = Record<string, unknown>;
/** replica, login: real sites only (the copies started for the lease, and the account the environment logged in). */
const TYPES = new Set(['lease', 'entry', 'replica', 'login', 'cutoff', 'receipt', 'quarantined', 'sealed', 'released']);

export function journalProblems(bytes: Buffer | undefined, envRecords: EnvironmentRecord[], startedAttempts: ReadonlySet<string>, publishable: boolean): { problems: string[]; warnings: string[] } {
  const problems: string[] = [], warnings: string[] = [];
  const lines = (bytes?.toString('utf8') ?? '').split('\n');
  const closed = new Set<string>(), receipts = new Map<string, Row[]>();
  let open: { lease: string; owner: string; sealed: number; cutoff: number } | null = null;
  lines.forEach((line, i) => {
    if (!line) return;
    let row: Row;
    try { row = JSON.parse(line) as Row; } catch { (publishable ? problems : warnings).push(`env journal line ${i + 1}: not JSON`); return; }
    const lease = typeof row.lease_id === 'string' ? row.lease_id : null, type = String(row.type);
    if (!lease || !TYPES.has(type)) { problems.push(`env journal line ${i + 1}: a ${type} row without a lease`); return; }
    if (closed.has(lease)) { problems.push(`env journal line ${i + 1}: a ${type} row of lease ${lease} after its release`); return; }
    if (type === 'lease') {
      if (open) problems.push(`env journal line ${i + 1}: lease ${lease} starts while lease ${open.lease} is not released`);
      const owner = String((row.owner as Row | undefined)?.attempt_id ?? '');
      if (!startedAttempts.has(owner)) problems.push(`env journal: lease ${lease} belongs to attempt ${owner}, which this shard did not start`);
      open = { lease, owner, sealed: 0, cutoff: 0 };
      receipts.set(lease, []);
      return;
    }
    if (!open || open.lease !== lease) { problems.push(`env journal line ${i + 1}: a ${type} row of lease ${lease} outside its segment`); return; }
    if (type === 'receipt') receipts.get(lease)!.push(row);
    if (type === 'sealed' && ++open.sealed > 1) problems.push(`env journal: lease ${lease} sealed twice`);
    if (type === 'cutoff' && ++open.cutoff > 1) problems.push(`env journal: lease ${lease} cut off twice`);
    if (type === 'released') {
      if (row.clean !== true) problems.push(`env journal: lease ${lease} was released unclean (${String(row.reason ?? 'no reason')}); no formal table`);
      closed.add(lease);
      open = null;
    }
  });
  if (open) (publishable ? problems : warnings).push(`env journal: lease ${(open as { lease: string }).lease} is not released`);
  for (const [lease, rows] of receipts) if (rows.some((r, k) => r.seq !== k + 1)) problems.push(`env journal: receipts of lease ${lease} are not numbered 1..${rows.length}`);
  for (const env of envRecords) {
    const rows = receipts.get(env.lease_id);
    if (!rows) { problems.push(`env journal: no segment for lease ${env.lease_id} of attempt ${env.owner.attempt_id}`); continue; }
    if (canonicalJson(rows.map(({ type: _t, ...r }) => r)) !== canonicalJson(env.receipts)) problems.push(`env journal: lease ${env.lease_id} has receipts the environment record does not (${rows.length} in the journal, ${env.receipts.length} in the record)`);
  }
  return { problems, warnings };
}
