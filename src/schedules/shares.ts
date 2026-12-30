import type { DatabaseSync } from 'node:sqlite';
import { onNetwork } from '../core/paths.js';
import type { Plan } from './plan.js';
import { readPlan } from './stored.js';

type Watching = Pick<Plan, 'arrives' | 'watch'>;
/** `\\nas\films` of a folder on another computer that a plan looks into. */
export function shareOf({ arrives, watch }: Watching): string | undefined {
  const path = arrives?.folder ?? watch;
  return path === undefined || !onNetwork(path) ? undefined : '\\\\' + path.replace(/^[\\/]+(?:[?.][\\/]+UNC[\\/]+)?/i, '').split(/[\\/]+/).slice(0, 2).join('\\').toLowerCase();
}

/**
 * The places on other computers into which schedules may look (#483). As soon as anything looks there, Windows signs in
 * with the person's account, so a place that only an agent has named waits until a person has said yes to it, once.
 * Those that schedules had before this was asked have been signed in to already.
 */
export class Shares {
  constructor(private readonly db: DatabaseSync) {
    const isNew = () => !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='shares'").get();
    if (!isNew()) return;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (isNew()) {
        db.exec('CREATE TABLE shares (share TEXT PRIMARY KEY, at INTEGER NOT NULL)');
        for (const { definition } of db.prepare('SELECT definition FROM plans').all()) this.confirm(readPlan(String(definition)), 0);
      }
      db.exec('COMMIT');
    } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
  }

  /** The place of a plan that no person has said yes to. */
  strange(plan: Watching): string | undefined {
    const share = shareOf(plan);
    return share !== undefined && !this.db.prepare('SELECT 1 FROM shares WHERE share=?').get(share) ? share : undefined;
  }
  confirm(plan: Watching, now: number): void {
    const share = shareOf(plan);
    if (share !== undefined) this.db.prepare('INSERT INTO shares(share,at) VALUES(?,?) ON CONFLICT(share) DO NOTHING').run(share, now);
  }
}
