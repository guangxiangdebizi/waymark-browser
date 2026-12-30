import type { DatabaseSync } from 'node:sqlite';
import type { RunFacts } from './health.js';
import { HEALTH_HISTORY_RUNS } from '../core/scheduleOptions.js';

/** What of a record says how its schedule is doing: the name here, and its place there. */
const PLACES = {
  run: 'run', at: 'at', latestAt: 'latestAt', status: 'status', code: 'code', why: 'why', message: 'message', netError: 'netError', retryAfterMs: 'retryAfterMs', done: 'done', durationMs: 'durationMs',
  context: 'context', version: 'version', rows: 'rows', round: 'round', characters: 'features.characters', text: 'features.sha256', hits: 'result.hits', print: 'print'
};
const NAMES = Object.keys(PLACES), SELECTED = Object.values(PLACES).map(place => `'$.${place}'`).join(',');
/** Keep this synchronous background read short: SQLite goes through 8 MB in some 30 ms. */
const ROOM = 8 * 1024 * 1024;

type Read = Omit<RunFacts, 'fresh' | 'pages'> & { round?: { pages: number; fresh: number; failed: number }; text?: string; hits?: number; print?: string };

/** The last runs of a schedule as far as its health goes, the oldest first. Their results stay where they are. */
export function readFacts(db: DatabaseSync, plan: string, runs = HEALTH_HISTORY_RUNS): RunFacts[] {
  const read: Read[] = [];
  let room = ROOM;
  for (const row of db.prepare(`SELECT length(report) AS size, json_extract(report,${SELECTED}) AS facts FROM runs WHERE plan=? ORDER BY started DESC,rowid DESC LIMIT ?`).iterate(plan, runs)) {
    const values = JSON.parse(String(row.facts)) as unknown[];
    read.push(Object.fromEntries(NAMES.flatMap((name, i) => values[i] === null ? [] : [[name, values[i]]])) as unknown as Read);
    if ((room -= Number(row.size)) < 0) break;
  }
  let before: string | undefined;
  return read.reverse().map(({ round, text, hits, print, ...run }) => {
    if (run.status !== 'succeeded') return run;
    // A round and a strategy say themselves whether something was new. Of anything else that shows only beside the run before.
    const now = text ?? print, fresh = round?.pages ? round.fresh > 0 : hits !== undefined ? hits > 0 : now !== undefined && before !== undefined ? now !== before : undefined;
    before = now ?? before;
    return { ...run, ...(round ? { pages: round.pages - round.failed } : {}), ...(fresh === undefined ? {} : { fresh }) };
  });
}
