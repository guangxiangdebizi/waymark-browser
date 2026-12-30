import { basename } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { ScheduleRefused, type Plan } from './plan.js';
import type { Starter } from './starter.js';
import { readPlan } from './stored.js';

/** The run of another schedule after which one comes. */
export interface Follows { schedule: string; run: string; name: string }
/** What set a plan off that no clock does: the end of another one, or files that came, with their full paths. The record of its run has the same. */
export interface Cause { follows?: Follows; arrived?: string[] }
/** Of a run that no clock set off. */
export const startedByCause = ({ follows, arrived = [] }: Cause): Starter => follows ? { by: 'after', ...follows } : { by: 'files', name: arrived[0] === undefined ? undefined : basename(arrived[0]), count: arrived.length };
/** The one a plan follows, for whoever wonders why it does not run. `hidden`: it is there, and not for the eyes of the caller. */
export interface Predecessor { schedule: string; name?: string; state: 'on' | 'off' | 'trashed' | 'gone' | 'hidden' }

type Follower = Pick<Plan, 'name'> & { after: NonNullable<Plan['after']> };

/**
 * Schedules that wait for something else than the clock (plan.ts `after` and `arrives`), and what has set them off. That
 * is written in the same transaction as what happened, so that nothing is lost with the process, and taken away in the
 * one that starts the run. Several ends before that run are one cause, the last one.
 */
export class Chain {
  constructor(private readonly db: DatabaseSync) {
    db.exec('CREATE TABLE IF NOT EXISTS causes (plan TEXT PRIMARY KEY REFERENCES plans(id) ON DELETE CASCADE, cause TEXT NOT NULL, due INTEGER)');
    // The first development builds put the event's deadline in the shared clock queue. Move any pending
    // event atomically: older versions must never run it without the predecessor result or file names.
    const previous = () => !db.prepare("SELECT 1 FROM pragma_table_info('causes') WHERE name='due'").get();
    if (previous()) {
      db.exec('BEGIN IMMEDIATE');
      try {
        if (previous()) db.exec('ALTER TABLE causes ADD COLUMN due INTEGER;' +
          'UPDATE causes SET due=(SELECT due FROM plans WHERE id=causes.plan);' +
          'UPDATE plans SET due=NULL WHERE id IN (SELECT plan FROM causes)');
        db.exec('COMMIT');
      } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
    }
    db.exec('CREATE INDEX IF NOT EXISTS event_deadline ON causes(due)');
  }

  causeOf(plan: string): Cause | undefined {
    const row = this.db.prepare('SELECT cause FROM causes WHERE plan=?').get(plan);
    return row && JSON.parse(String(row.cause)) as Cause;
  }
  forget(plan: string): void { this.db.prepare('DELETE FROM causes WHERE plan=?').run(plan); }
  defer(plan: string, due: number | null): void { this.db.prepare('UPDATE causes SET due=? WHERE plan=?').run(due, plan); }

  /** It is due then, or before that if it was already. */
  setOff(plan: string, cause: Cause, due: number): void {
    this.db.prepare('INSERT INTO causes(plan,cause,due) VALUES(?,?,?) ON CONFLICT(plan) DO UPDATE SET cause=excluded.cause,due=MIN(COALESCE(causes.due,excluded.due),excluded.due)').run(plan, JSON.stringify(cause), due);
  }

  /** A run has ended, whoever started it: the schedules that come after it are due. `again`: it had ended without success before, and those that wait for any end have had theirs. */
  ended(follows: Follows, status: string, now: number, again = false): void {
    const rows = this.db.prepare("SELECT id,definition FROM plans WHERE json_extract(definition,'$.when.after.schedule')=? AND json_extract(definition,'$.enabled')=1 AND id NOT IN (SELECT plan FROM trash)").all(follows.schedule);
    for (const { id, definition } of rows) if (readPlan(String(definition)).after!.on === 'end' ? !again : status === 'succeeded') this.setOff(String(id), { follows }, now);
  }

  /** The last run of the other schedule after which this one would have come, for a run by hand. */
  lastEnd({ schedule, on }: NonNullable<Plan['after']>): Follows | undefined {
    const row = this.db.prepare(`SELECT runs.id,definition FROM runs JOIN plans ON plans.id=runs.plan WHERE plan=? AND json_extract(report,'$.status') IN ('succeeded'${on === 'end' ? ",'failed','interrupted'" : ''}) AND coalesce(json_extract(report,'$.code'),'') NOT IN ('MISSED','GATED') ORDER BY started DESC,runs.rowid DESC LIMIT 1`).get(schedule);
    return row && { schedule, run: String(row.id), name: readPlan(String(row.definition)).name };
  }

  /** Who started the first of the runs that led to this one by hand. Undefined: it was its time, or nobody knows any more. */
  behind(follows: Follows | undefined): Starter | undefined {
    for (let run = follows?.run; run !== undefined;) {
      const row = this.db.prepare("SELECT json_extract(report,'$.trigger') AS trigger, json_extract(report,'$.startedBy') AS starter, json_extract(report,'$.follows.run') AS before FROM runs WHERE id=?").get(run);
      if (!row || row.trigger === 'manual') return row?.starter ? JSON.parse(String(row.starter)) as Starter : undefined;
      run = row.before === null ? undefined : String(row.before);
    }
    return undefined;
  }

  predecessor({ schedule }: NonNullable<Plan['after']>, visible: (plan: Plan) => boolean): Predecessor {
    const row = this.db.prepare('SELECT definition,(SELECT at FROM trash WHERE plan=id) AS trashed FROM plans WHERE id=?').get(schedule);
    if (!row) return { schedule, state: 'gone' };
    const plan = readPlan(String(row.definition));
    return visible(plan) ? { schedule, name: plan.name, state: row.trashed !== null ? 'trashed' : plan.enabled ? 'on' : 'off' } : { schedule, state: 'hidden' };
  }

  /** Refuses what never runs: after a schedule that is not there or in the trash, or in a circle. */
  assertCanFollow(id: string | undefined, plan: Follower, visible: (plan: Plan) => boolean): void {
    const { schedule, name, state } = this.predecessor(plan.after, visible);
    if (state === 'gone' || state === 'hidden') throw new ScheduleRefused(`There is no schedule ${schedule} that this one could run after.`, 'NO_SCHEDULE', { name: schedule });
    if (id !== undefined) this.assertNoCircle(id, plan);
    if (state === 'trashed') throw new ScheduleRefused(`"${name}" is in the trash, so nothing runs after it. Restore it first.`, 'IN_TRASH', { name });
  }

  /** Refuses to let a plan set itself off, however many others lie between. Those in the trash count, because they can come back. */
  private assertNoCircle(id: string, { name, after }: Follower): void {
    const names = [name], seen = new Set<string>();
    for (let next: string | undefined = after.schedule; next !== undefined && !seen.has(next);) {
      seen.add(next);
      const row = this.db.prepare('SELECT definition FROM plans WHERE id=?').get(next);
      if (next === id) {
        const links = names.map((one, i) => `"${one}" runs after "${names[i + 1] ?? name}"`);
        throw new ScheduleRefused(names.length === 1 ? `"${name}" cannot run after itself.` : `"${name}" would set itself off: ${links.join(', ')}.`, 'CIRCLE', { names });
      }
      if (!row) return;
      const plan = readPlan(String(row.definition));
      names.push(plan.name);
      next = plan.after?.schedule;
    }
  }
}
