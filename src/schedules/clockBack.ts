import { statSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { nextSlot, waits } from './plan.js';
import { readPlan, written } from './stored.js';

/** The clock of a computer that has just started may be hours off for a minute. Once it has gone on for so long, it is believed. */
export const BELIEVED_MS = 10 * 60_000;
/** But not when it says a time at which this program was not here yet. Then this clock is wrong, as with an empty battery, and what was written before is right. */
const hereSince = statSync(import.meta.filename).ctimeMs;
export const believable = (now: number): boolean => now >= hereSince;
/** A clock that was off by less was not ahead: every clock is corrected by a moment now and then. */
const TOLERANCE_MS = 60_000, HOUR = 3600_000;
const iso = (at: number) => new Date(at).toISOString();

/**
 * Brings back what a clock that was ahead has written. A computer may start hours or years ahead, because another system
 * on it keeps the time in another way or somebody set it, and is put right a little later. What was noted meanwhile then
 * lies in the future: a schedule waits for its slot of next year, a site rests until then, a page of a list has just been
 * seen, and the run of that moment stays the last one. A slot that a run has used is not given out again, and a module
 * that said when there will be something new keeps its word. What waits for another schedule or for files has no slots:
 * it is due now, and if a site still rests or it keeps failing, that puts it off anew. What runs once and was said to
 * have missed its time is on again if that is still to come. Answers how many schedules were waiting for too long.
 */
export function bringBack(db: DatabaseSync, now: number): number {
  const late = now + TOLERANCE_MS;
  let back = 0;
  db.prepare('UPDATE causes SET due=? WHERE due>?').run(now, now + HOUR);
  for (const { id, definition, due } of db.prepare('SELECT id,definition,due FROM plans WHERE due>?').all(now) as Array<{ id: string; definition: string; due: number }>) {
    const plan = readPlan(definition);
    if (waits(plan)) { if (due > now + HOUR) db.prepare('UPDATE plans SET due=? WHERE id=?').run(now, id); continue; }
    let slot: number | undefined;
    try { slot = nextSlot(plan, now); } catch { continue; }
    if (slot === undefined || due <= slot) continue;
    const next = Date.parse(String(db.prepare("SELECT max(json_extract(report,'$.next')) AS next FROM runs WHERE plan=? AND started<=?").get(id, late)!.next));
    if (next > now) slot = nextSlot(plan, next - 1);
    const used = new Set(db.prepare("SELECT json_extract(report,'$.dueAt') AS slot FROM runs WHERE plan=? AND json_extract(report,'$.dueAt')>? AND json_extract(report,'$.status')<>'skipped' AND coalesce(json_extract(report,'$.code'),'')<>'MISSED'").all(id, iso(now)).map(row => row.slot));
    while (slot !== undefined && used.has(iso(slot))) slot = nextSlot(plan, slot);
    if (slot === undefined || due <= slot) continue;
    db.prepare('UPDATE plans SET due=? WHERE id=?').run(slot, id);
    back++;
  }
  for (const { id, definition } of db.prepare("SELECT id,definition FROM plans WHERE active IS NULL AND json_type(definition,'$.when.once')='text' AND json_extract(definition,'$.enabled')=0 AND id NOT IN (SELECT plan FROM trash) AND EXISTS (SELECT 1 FROM runs WHERE plan=plans.id AND started>? AND (json_extract(report,'$.code')='MISSED' OR json_extract(report,'$.status')='skipped'))").all(late) as Array<{ id: string; definition: string }>) {
    const plan = readPlan(definition), slot = nextSlot(plan, now);
    if (slot === undefined) continue;
    db.prepare('UPDATE plans SET definition=?,due=? WHERE id=?').run(written({ ...plan, enabled: true }), slot, id);
    back++;
  }
  db.prepare('UPDATE runs SET started=? WHERE plan IN (SELECT id FROM plans) AND started>?').run(now, late);
  db.prepare('UPDATE seen SET at=? WHERE at>?').run(now, late);
  db.prepare('UPDATE visits SET ended=ended-at+?,gap=gap-at+?,rest=rest-at+?,at=? WHERE at>?').run(now, now, now, now, late);
  for (const table of ['refusals', 'guest_refusals']) db.prepare(`UPDATE ${table} SET until=until-at+?,asked=max(0,asked-at+?),at=? WHERE at>?`).run(now, now, now, late);
  const moment = (name: string) => `json_extract(known,'$.${name}')`;
  for (const name of ['visited', 'tried']) db.prepare(`UPDATE items SET known=json_set(known,'$.${name}',?) WHERE ${moment(name)}>?`).run(now, late);
  return back;
}
