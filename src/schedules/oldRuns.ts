import type { DatabaseSync } from 'node:sqlite';
import { setImmediate as turn } from 'node:timers/promises';
import type { RunFiles } from './runFiles.js';

/** The newest runs of a schedule stay however old they are: the list, the pause after failures and the comparison with the run before go by them. */
const STAY = 50;
/** So many are looked at before others get their turn. */
const AT_ONCE = 100;
/** Space of removed runs is used again by new ones. It goes back to the disk at a start, when it is a quarter of the file and at least this much. */
const GIVE_BACK_BYTES = 16 * 1024 * 1024;

/** What the last run of each kind tells later ones: that it went well, where it went, which files it had. */
const FACTS = ['good', 'places', 'arrived'] as const;
type Row = { id: string; bytes: number; files: number; status: string; reviewed: number } & Record<typeof FACTS[number], number>;

/**
 * Removes the records of runs that began before `before`, with their files (#482). Beside the newest of each schedule stay the
 * last one that succeeded, the last that says where it went or which files came, every one a person has reviewed, and
 * those at work. `preview` counts only.
 */
export async function clearRuns(db: DatabaseSync, files: RunFiles, before: number, { goesOn = () => true, preview = false }: { goesOn?: () => boolean; preview?: boolean } = {}): Promise<{ runs: number; bytes: number }> {
  const cleared = { runs: 0, bytes: 0 };
  const look = db.prepare("SELECT id, length(CAST(report AS BLOB)) AS bytes, json_extract(report,'$.status') AS status, json_extract(report,'$.status')='succeeded' AS good, json_type(report,'$.places') IS NOT NULL AS places, " +
    "json_type(report,'$.arrived') IS NOT NULL AS arrived, json_type(report,'$.reviewedAt') IS NOT NULL AS reviewed, (json_type(report,'$.resultBytes') IS NOT NULL OR json_type(report,'$.files') IS NOT NULL) AS files FROM runs WHERE id=?");
  const remove = db.prepare('DELETE FROM runs WHERE id IN (SELECT value FROM json_each(?))');
  for (const { id: plan } of db.prepare('SELECT id FROM plans').all() as Array<{ id: string }>) {
    const runs = db.prepare('SELECT id,started FROM runs WHERE plan=? ORDER BY started DESC,rowid DESC').all(plan) as Array<{ id: string; started: number }>;
    if (runs.length <= STAY || runs.at(-1)!.started >= before) continue;
    const told = new Set<string>();
    for (let from = 0; from < runs.length; from += AT_ONCE) {
      if (from) await turn();
      const gone: string[] = [];
      for (const [place, { id, started }] of runs.slice(from, from + AT_ONCE).entries()) {
        const row = look.get(id) as Row | undefined; // its schedule may have been deleted meanwhile
        if (!row) continue;
        const first = FACTS.filter(fact => row[fact] && !told.has(fact));
        for (const fact of first) told.add(fact);
        if (from + place < STAY || started >= before || first.length || row.reviewed || row.status === 'running' || !goesOn()) continue;
        // The files go first; if Waymark ends in between, the next look goes on.
        try { if (row.files) cleared.bytes += preview ? files.bytes(plan, id) : await files.removeRun(plan, id); } catch (error) { console.warn(`An old run could not be removed: ${(error as Error).message}`); continue; }
        gone.push(id);
        cleared.bytes += row.bytes;
      }
      if (!goesOn()) return cleared;
      // Together, because each change by itself waits for the disk.
      if (!preview && gone.length) remove.run(JSON.stringify(gone));
      cleared.runs += gone.length;
    }
  }
  return cleared;
}

/** At a start, when nobody waits for an answer yet. Without room for a second copy of the file it stays as it is. */
export function giveBack(db: DatabaseSync): void {
  const of = (name: string) => Number(Object.values(db.prepare(`PRAGMA ${name}`).get()!)[0]);
  const free = of('freelist_count');
  if (free * of('page_size') < GIVE_BACK_BYTES || free * 4 < of('page_count')) return;
  try { db.exec('VACUUM'); } catch { /* the next start tries again */ }
}
