import { randomUUID, createHash } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { assertAccess, assertProfileAccess, profileVisible, restrictedPrincipal } from '../core/auth/access.js';
import { runtimeBuildInfo } from '../core/buildInfo.js';
import { HEALTH_HISTORY_RUNS } from '../core/scheduleOptions.js';
import { advance, isModule, isPage, nextSlot, periodMs, ScheduleError, ScheduleRefused, waits, type Advance, type Job, type PageJob, type PagePlan, type Plan, type Sample } from './plan.js';
import type { Insights, Point } from './analysis.js';
import { Arrivals, MOST_AT_ONCE } from './arrivals.js';
import { Chain, startedByCause, type Cause } from './chain.js';
import type { RunReport } from './export.js';
import { bringBack } from './clockBack.js';
import type { Look, Seen } from './folderLook.js';
import { oneCountry, planContext, runEpochs, type RunContext } from './context.js';
import { readFacts } from './facts.js';
import { atDraft, type Held } from './held.js';
import { ItemStore } from './itemStore.js';
import { clearRuns, giveBack } from './oldRuns.js';
import { CARD, hasForm, previewOf, type Returned } from './results.js';
import { RunFiles, type RunFile } from './runFiles.js';
import { VisitLedger, type Place, type Refusal, type Rest } from './ledger.js';
import { DEFAULT_PACE, type Pace } from './pace.js';
import { Shares } from './shares.js';
import { freeOffsets, VISIT_MS } from './pacing.js';
import { CLOCK, type Starter } from './starter.js';
import { readPlan, written } from './stored.js';
import { jobHash, Tracking, type Pool } from './tracking.js';
import { madeUpFor, ON_TIME_MS, waitingRun } from './recipePlans.js';
import type { Why } from './why.js';

type Row = { id: string; definition: string; due: number | null; active: string | null };
type Result = Partial<Insights> & Returned & { source?: string; objectKey?: string; observedAt?: string; analysis?: string; durationMs?: number; message: string; why?: Why; status: 'succeeded' | 'failed' | 'interrupted';
  /** Of a module: which code ran, and the code of an error. What it returned: results.ts. */
  moduleHash?: string; code?: string; recipeRun?: string; retryAfterMs?: number;
  /** Of a page that did not open: the browser's own code. */
  netError?: string;
  /** Who ended it by hand, and when a person went on with one that had waited at its draft. */
  stoppedBy?: Starter; wentOnAt?: string;
  /** Of a page: its title and how its text begins, so that the list shows what was read. */
  excerpt?: { title: string; text: string };
  /** Pages visited, and where; `more`: stopped with work left; `done` and `next`: what a module said about its next run. */
  held?: Held; pages?: number; places?: Place[]; round?: { pages: number; fresh: number; failed: number }; more?: true; done?: true; next?: string;
  /** What it was made with (context.ts). */
  context?: RunContext };
/** `slot`: the scheduled time a run stands for; a manual run has none. `made`: whoever learns more of how it is made writes it here. */
export type Claim = { job: Job; run: string; started: number; slot?: number; startedBy: Starter; made: RunContext; cause?: Cause };
type Fields = Record<string, unknown>;
/** These fields, as far as they are there. */
const pick = (from: Fields, names: string[]): Fields => Object.fromEntries(names.filter(name => from[name]).map(name => [name, from[name]]));
const iso = (ms: number) => new Date(ms).toISOString();
/** Times that came and went without a run before the one a record stands for: how many, the first and the last (#275). */
interface Missed { missed?: number; missedFrom?: string; missedTo?: string }
/** `own`: the time of the record itself was missed as well. */
const missedOf = ({ latest, missed, from, to }: Advance, own = false): Missed => own ? { missed: missed + 1, missedFrom: iso(from ?? latest), missedTo: iso(latest) }
  : { missed, ...(from !== undefined && to !== undefined ? { missedFrom: iso(from), missedTo: iso(to) } : {}) };
const toJob = (row: Row): Job => ({ ...readPlan(row.definition), id: row.id });
export const revision = (plan: Plan) => createHash('sha256').update(written(plan)).digest('hex');
export const series = (job: Job, sample?: Sample) => createHash('sha256')
  .update(JSON.stringify([job.url, job.script, sample?.url, sample?.scriptHash, ...(job.cohort ? [job.cohort] : []), ...(job.profile ? [{ profile: job.profile }] : []), ...(job.module ? [{ module: job.module }] : [])])).digest('hex');
/** The profile a plan opens its page in, for the per-profile rights of whoever asks (#112); the scheduler itself has all. */
export const profileOf = (plan: Pick<Plan, 'profile'>) => plan.profile ?? 'default';
/**
 * A module picks its profiles itself and has the whole browser, so its plan belongs to no profile: who may see every
 * profile sees it, and making, changing or running it takes the right that running a workflow takes (toolPolicy.ts).
 */
export function assertPlanAccess(plan: Plan, use: 'see' | 'change' = 'see') {
  if (!isModule(plan)) assertProfileAccess(profileOf(plan));
  else assertAccess(use === 'see' ? { global: true } : { scope: 'admin', global: true });
}
const planVisible = (plan: Plan) => isModule(plan) ? !restrictedPrincipal() : profileVisible(profileOf(plan));
/** Module results listed with a plan's runs, newest first; an older one is read by itself. */
const LISTED_RESULTS = 1024 * 1024;
/** What one export of many runs reads at most, because it is put together in memory: enough for a year of daily runs of 100 KB. The newest run is always in it. */
const EXPORT_ROOM = 48 * 1024 * 1024;
/** How long a statement waits while another process writes. Whoever opens the file has nothing to do without it; later everything else would wait too. */
const OPENING_MS = 5000, BUSY_MS = 250;
/** A slot older than this is not made up for. */
export const MAX_LATE = 6 * 3600_000;
/** How late a run may be. A recipe that publishes, deletes or pays runs at its time or not at all (#94). What waits for something else than the clock has nothing to be late for. */
export const mostLate = (job: Job) => !madeUpFor(job) ? ON_TIME_MS : waits(job) ? Infinity : MAX_LATE;
const DAY = 86_400_000;
/** Reasons that can hold for weeks; a record for every slot would push the runs themselves out of the list. */
const REPEATED = new Set(['FAILING', 'NOTHING_NEW']);

// Keep 0.41's wall-clock deadline separate from a trigger whose payload only newer releases can interpret.
const EVENT = "(json_type(p.definition,'$.when.after')='object' OR json_type(p.definition,'$.when.arrives')='object')";
const READY = "json_extract(p.definition,'$.enabled')=1 AND " + EVENT;
const JOBS = 'SELECT p.id,p.definition,p.active,p.lease,CASE WHEN ' + EVENT + ' THEN CASE WHEN json_extract(p.definition,\'$.enabled\')=1 THEN c.due END ELSE p.due END AS due FROM plans p LEFT JOIN causes c ON c.plan=p.id';

export class ScheduleStore {
  private readonly db: DatabaseSync;
  readonly tracking: Tracking;
  /** The pages visited and the sites that refused, by agents too. */
  readonly visits: VisitLedger;
  readonly items: ItemStore;
  /** Which schedules come after which, and what sets off those that no clock does. */
  readonly chain: Chain;
  readonly arrivals: Arrivals;
  readonly shares: Shares;
  /** Files of the runs, in a folder beside the database. */
  readonly files: RunFiles;
  pace: Readonly<Pace> = DEFAULT_PACE;
  /** Hears of every run that ended, after it is kept. */
  onComplete?: (plan: Job, run: RunReport) => void;

  /** `exitOf` names the path out of this computer that a plan's visits take; plans that share an exit share a site's patience. */
  constructor(file: string, private readonly exitOf: (visit: Pick<PagePlan, 'url' | 'profile'>) => string = plan => plan.profile ?? 'default') {
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA busy_timeout=${OPENING_MS}; PRAGMA foreign_keys=ON; ` +
      'CREATE TABLE IF NOT EXISTS plans (id TEXT PRIMARY KEY, definition TEXT NOT NULL, due INTEGER, active TEXT, lease INTEGER);' +
      'CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, plan TEXT REFERENCES plans(id) ON DELETE CASCADE,' +
      ' series TEXT NOT NULL, started INTEGER NOT NULL, report TEXT NOT NULL);' +
      'CREATE TABLE IF NOT EXISTS pauses (site TEXT PRIMARY KEY, until INTEGER NOT NULL, reason TEXT NOT NULL);' +
      // Until when a person has looked at the failures of a schedule; on every device the same (#234).
      'CREATE TABLE IF NOT EXISTS seen (plan TEXT PRIMARY KEY REFERENCES plans(id) ON DELETE CASCADE, at INTEGER NOT NULL);' +
      'CREATE TABLE IF NOT EXISTS touched (plan TEXT PRIMARY KEY REFERENCES plans(id) ON DELETE CASCADE, at INTEGER NOT NULL);' +
      // Thrown away and not gone: neither listed nor run, with its runs and files, until it is restored or removed for good (#238).
      'CREATE TABLE IF NOT EXISTS trash (plan TEXT PRIMARY KEY REFERENCES plans(id) ON DELETE CASCADE, at INTEGER NOT NULL);' +
      'CREATE INDEX IF NOT EXISTS recent ON runs(plan,started DESC);' +
      'CREATE INDEX IF NOT EXISTS deadline ON plans(due);' +
      'CREATE INDEX IF NOT EXISTS by_source ON runs(plan,series,started DESC);');
    this.tracking = new Tracking(this.db);
    this.visits = new VisitLedger(this.db, () => this.pace);
    this.items = new ItemStore(this.db);
    this.chain = new Chain(this.db);
    this.arrivals = new Arrivals(this.db, work => this.transaction(work));
    this.shares = new Shares(this.db);
    giveBack(this.db);
    this.db.exec(`PRAGMA busy_timeout=${BUSY_MS}`);
    this.files = new RunFiles(file === ':memory:' ? undefined : file.replace(/\.sqlite$/, '') + '-files');
  }

  private transaction<T>(work: () => T, preview = false): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = work();
      this.db.exec(preview ? 'ROLLBACK' : 'COMMIT');
      return value;
    } catch (err) {
      // With a full disk SQLite has taken it back itself, and what it says to this must not hide the reason.
      try { this.db.exec('ROLLBACK'); } catch { /* nothing is open any more */ }
      throw err;
    }
  }

  private readonly statements = new Map<string, StatementSync>();
  /** A question the list asks for every schedule: it is taken apart once. */
  private ask(sql: string): StatementSync {
    const known = this.statements.get(sql), statement = known ?? this.db.prepare(sql);
    if (!known) this.statements.set(sql, statement);
    return statement;
  }

  private row(id: string): Row {
    const row = this.db.prepare(JOBS + ' WHERE p.id=?').get(id);
    if (!row) throw new ScheduleError('Schedule not found.');
    if (this.trashedAt(id) !== undefined) throw new ScheduleError('This schedule is in the trash. Restore it first.');
    return row as Row;
  }

  /** What visits are paced by: one site through one exit, and the type of page. */
  placeOf(plan: Pick<PagePlan, 'url' | 'profile'>): Place { return this.visits.place(plan.url, this.exitOf(plan), profileOf(plan)); }

  get(id: string) {
    const plan = readPlan(this.row(id).definition);
    assertPlanAccess(plan);
    return plan;
  }

  /** Many questions about one state of the store. By itself each would lock the file and look whether it has changed. */
  private reading<T>(work: () => T): T {
    if (this.db.isTransaction) return work();
    this.db.exec('BEGIN');
    try { return work(); } finally { this.db.exec('COMMIT'); }
  }
  private visible(): Row[] { return (this.ask(JOBS + ' WHERE p.id NOT IN (SELECT plan FROM trash) ORDER BY p.rowid DESC').all() as Row[]).filter(row => planVisible(toJob(row))); }

  /** `preview`: with the beginning of what the last run returned or read, for whoever shows it to a person. */
  list({ preview = false } = {}) { return this.reading(() => this.listed(preview)); }
  private listed(preview: boolean) {
    const seen = this.seenAll();
    return this.visible().map(row => {
      const last = this.history(row.id, 1)[0], before = preview && last && last.status !== 'succeeded' ? this.lastGood(row.id) : undefined, plan = readPlan(row.definition);
      return { ...plan, id: row.id, revision: revision(plan), nextAt: row.due === null ? undefined : iso(row.due),
        ...(plan.after ? { follows: this.chain.predecessor(plan.after, planVisible) } : {}),
        ...(this.wasSeen(row.id, seen) ? { seen: true } : {}),
        last: last && { ...this.brief(last, preview), ...(before ? { before: this.brief(before, preview) } : {}) } };
    });
  }

  /** How each schedule stands, for whoever only counts them: a console asks every few seconds, and the results of the last runs can be megabytes. `waits`: its last run stands at the draft, and nobody has looked since. */
  standing(): Array<{ id: string; name: string; enabled: boolean; url?: string; seen?: boolean; waits?: boolean; last?: { status: string; code?: string } }> {
    return this.reading(() => { const seen = this.seenAll(); return this.visible().map(({ id, definition }) => {
      const plan = readPlan(definition), { name, enabled, url } = plan, last = this.ask("SELECT started, json_extract(report,'$.status') AS status, json_extract(report,'$.code') AS code, json_extract(report,'$.recipeRun') AS recipeRun, json_extract(report,'$.held.grantAt') AS grantAt FROM runs WHERE plan=? ORDER BY started DESC,rowid DESC LIMIT 1").get(id);
      const ended = last && { status: String(last.status), ...(last.code ? { code: String(last.code) } : {}) }, waits = ended && (seen.get(id) ?? 0) < Number(last.started) && waitingRun(plan, { ...ended, recipeRun: String(last.recipeRun), ...(last.grantAt ? { held: { grantAt: String(last.grantAt) } } : {}) });
      return { id, name, enabled, url, ...(this.wasSeen(id, seen) ? { seen: true } : {}), ...(waits ? { waits: true } : {}), ...(ended ? { last: ended } : {}) };
    }); });
  }

  /** What the list says of a run. With `preview`, also what its card shows: a round has a sentence of its own, and a recipe a page of its own. */
  private brief(run: Fields & { features?: Record<string, unknown> }, preview: boolean) {
    const always = ['code', 'why', 'held', 'times', 'latestAt', 'retryAfterMs', 'round', 'more', 'summary'], shown = ['trigger', 'startedBy', 'stoppedBy', 'mode', 'run', 'excerpt', 'files', 'change', 'resultBytes', 'cleared'];
    const { characters, lines, numbers, metadata } = run.features ?? {};
    return { status: String(run.status), at: String(run.at), message: String(run.message), rows: run.rows as number | undefined, ...(run.status === 'interrupted' && run.code === 'GATED' ? { run: String(run.run), recipeRun: String(run.recipeRun) } : {}), ...pick(run, always) as { code?: string; why?: Why; summary?: string; held?: Held; run?: string; recipeRun?: string },
      ...(preview ? { ...pick(run, shown), ...((run.module || run.recipe && hasForm(run.result)) && run.result !== undefined ? { result: previewOf(run.result, CARD) } : {}) } : {}),
      features: run.features && { characters, lines, numbers, ...(preview && metadata ? { metadata } : {}) } };
  }

  /** A person has looked at what went wrong with this schedule. It counts until it has run well and fails anew. */
  see(id: string, now: number) {
    assertPlanAccess(this.get(id));
    this.noteSeen(id, now);
  }
  private noteSeen(id: string, now: number) { this.db.prepare('INSERT INTO seen(plan,at) VALUES(?,?) ON CONFLICT(plan) DO UPDATE SET at=excluded.at').run(id, now); }

  /** When a person last looked at what was wrong with it. */
  seenAt(id: string): number | undefined { return this.ask('SELECT at FROM seen WHERE plan=?').get(id)?.at as number | undefined; }

  /** A plan from before edits were dated cannot be known to have been left alone. */
  editedAt(id: string): number | undefined { return this.ask('SELECT at FROM touched WHERE plan=?').get(id)?.at as number | undefined; }
  private edited(id: string, now: number) { this.db.prepare('INSERT INTO touched(plan,at) VALUES(?,?) ON CONFLICT(plan) DO UPDATE SET at=excluded.at').run(id, now); }

  private seenAll(): ReadonlyMap<string, number> { return new Map(this.ask('SELECT plan,at FROM seen').all().map(({ plan, at }) => [String(plan), Number(at)])); }
  /** Looked at, and it has not run well since. */
  private wasSeen(id: string, seen: ReadonlyMap<string, number>): boolean {
    const at = seen.get(id);
    return at !== undefined && !this.ask("SELECT 1 FROM runs WHERE plan=? AND started>? AND json_extract(report,'$.status')='succeeded' LIMIT 1").get(id, at);
  }

  /** The last run that did its work, for the card of a schedule that is at work again, was left out or has failed since. */
  private lastGood(id: string): Fields | undefined {
    const row = this.ask("SELECT report FROM runs WHERE plan=? AND json_extract(report,'$.status')='succeeded' ORDER BY started DESC,rowid DESC LIMIT 1").get(id);
    return row && JSON.parse(String(row.report));
  }

  history(id: string, limit = 100) {
    if (restrictedPrincipal()) this.get(id);
    let room = LISTED_RESULTS;
    return this.ask('SELECT report FROM runs WHERE plan=? ORDER BY started DESC,rowid DESC LIMIT ?').all(id, limit).map(row => {
      const text = String(row.report), report = JSON.parse(text);
      if (report.result === undefined || (room -= text.length) >= 0) return report;
      const { result: _result, ...rest } = report;
      return { ...rest, resultOmitted: true };
    });
  }

  /** The last runs as far as they say how the schedule is doing (health.ts), the oldest first. */
  healthHistoryRuns = (): number => HEALTH_HISTORY_RUNS;
  facts(id: string, runs = this.healthHistoryRuns()) { if (restrictedPrincipal()) this.get(id); return readFacts(this.db, id, runs); }

  /** Read just the method, without the collected data, over the whole retained history for exports. */
  epochs(id: string) {
    this.get(id);
    return runEpochs(this.db.prepare("SELECT id, started, json_extract(report,'$.context') AS context FROM runs WHERE plan=? ORDER BY started DESC,rowid DESC").all(id)
      .map(row => ({ run: String(row.id), at: iso(Number(row.started)), ...(row.context ? { context: JSON.parse(String(row.context)) as RunContext } : {}) })));
  }

  /** Runs for an export, newest first, with all they kept, and how many older ones did not fit into `room` characters. */
  exportRuns(id: string, room = EXPORT_ROOM): { runs: unknown[]; omitted: number } {
    if (restrictedPrincipal()) this.get(id);
    const runs: unknown[] = [];
    for (const row of this.db.prepare('SELECT report FROM runs WHERE plan=? ORDER BY started DESC,rowid DESC').iterate(id)) {
      const text = String(row.report), report = JSON.parse(text);
      if ((room -= text.length + (report.resultBytes ?? 0)) < 0 && runs.length) break;
      runs.push(this.whole(id, report));
    }
    return { runs, omitted: Number(this.db.prepare('SELECT count(*) AS n FROM runs WHERE plan=?').get(id)!.n) - runs.length };
  }

  /** A record with the result it stands for, read from its file where it was too large for the record. */
  private whole(id: string, report: Fields) {
    if (report.resultBytes === undefined) return report;
    const kept = this.files.readResult(id, String(report.run)), { resultBytes: _bytes, ...rest } = report;
    return kept ? { ...rest, result: kept.value } : { ...report, resultMissing: true };
  }

  /** Whose run this is and which recipe receipt it has, without loading the result file or scanning the journal. */
  scheduledRun(run: string): { plan: string; status: string; recipeRun?: string } | undefined {
    const row = this.db.prepare(`SELECT plan, json_extract(report,'$.status') AS status, CASE json_extract(report,'$.mode') WHEN 'recipe' THEN
      coalesce(json_extract(report,'$.recipeRun'), json_extract(report,'$.result.recipeRun'), json_extract(report,'$.result.run')) END AS receipt FROM runs WHERE id=?`).get(run);
    if (!row) return undefined;
    if (restrictedPrincipal()) this.get(String(row.plan));
    return { plan: String(row.plan), status: String(row.status), ...(typeof row.receipt === 'string' ? { recipeRun: row.receipt } : {}) };
  }

  /** One run with all it kept; without `whole`, a large result stays the preview that its record has. */
  runOf(id: string, run: string, { whole = true } = {}) {
    if (restrictedPrincipal()) this.get(id);
    const row = this.db.prepare('SELECT report FROM runs WHERE plan=? AND id=?').get(id, run);
    if (!row) throw new ScheduleError('Run not found.');
    const report = JSON.parse(String(row.report));
    return whole ? this.whole(id, report) : report;
  }

  /** A file of a run that the caller may see. */
  fileOf(id: string, run: string, name: string): string {
    if (restrictedPrincipal()) this.get(id);
    const path = this.db.prepare('SELECT 1 FROM runs WHERE plan=? AND id=?').get(id, run) && this.files.file(id, run, name);
    if (!path) throw new ScheduleError('This run has no such file.');
    return path;
  }

  review(id: string, run: string, decision: 'adopt' | 'reject') {
    if (restrictedPrincipal()) this.get(id);
    this.transaction(() => {
      const row = this.db.prepare('SELECT report FROM runs WHERE plan=? AND id=?').get(id, run);
      const report = row && JSON.parse(String(row.report));
      if (!report?.analysis || report.status !== 'succeeded') throw new ScheduleError('Result not reviewable.');
      const next = JSON.stringify({ ...report, review: decision, reviewedAt: iso(Date.now()) });
      this.db.prepare('UPDATE runs SET report=? WHERE id=?').run(next, run);
    });
  }

  reference(job: Job, source: string): string | undefined {
    const row = this.db.prepare("SELECT json_extract(report,'$.analysis') AS content FROM runs " +
      "WHERE plan=? AND series=? AND json_extract(report,'$.review')='adopt' " +
      "ORDER BY json_extract(report,'$.reviewedAt') DESC,rowid DESC LIMIT 1").get(job.id, source);
    return row ? String(row.content) : undefined;
  }

  prior(claim: Claim, source: string, scheduledOnly = false): Point[] {
    return this.db.prepare("SELECT coalesce(json_extract(report,'$.observedAt'), json_extract(report,'$.at')) AS at," +
      " json_extract(report,'$.features') AS features FROM runs WHERE plan=? AND series=? AND started>=? " +
      "AND (?=0 OR json_extract(report,'$.trigger')='scheduled') AND json_type(report,'$.features')='object' ORDER BY started DESC,rowid DESC LIMIT 2500")
      .all(claim.job.id, source, claim.started - 90 * 86_400_000 - 180_000, Number(scheduledOnly))
      .map(row => ({ at: String(row.at), features: JSON.parse(String(row.features)) }));
  }

  /** `stock`: what is in the folder that the plan watches from now on (arrivals.ts). */
  save(plan: Plan, now: number, id?: string, expected?: string, stock?: Look) { return this.transaction(() => this.write(plan, now, id, expected, stock)); }

  private write(plan: Plan, now: number, id?: string, expected?: string, stock?: Look) {
    assertPlanAccess(plan, 'change');
    const old = id ? this.get(id) : undefined;
    if (old) assertPlanAccess(old, 'change');
    const due = plan.enabled ? nextSlot(plan, now) : undefined, value = written(plan);
    if (id) {
      const before = this.row(id).definition;
      if (!expected || revision(readPlan(before)) !== expected) throw new ScheduleError('Schedule changed; refresh before editing.');
      const changed = this.db.prepare('UPDATE plans SET definition=?, due=? WHERE id=? AND definition=? AND active IS NULL')
        .run(value, due ?? null, id, before);
      if (!changed.changes) throw new ScheduleError('Schedule changed or still running.');
      // Whoever saves it has seen to it, with or without a change: what failed before does not slow it down any more (`failures`).
      this.db.prepare("UPDATE runs SET report=json_set(report,'$.afresh',json('true')) WHERE json_extract(report,'$.status')='failed' AND id=(SELECT id FROM runs WHERE plan=? AND json_extract(report,'$.status') IN ('failed','succeeded') ORDER BY started DESC,rowid DESC LIMIT 1)").run(id);
    } else {
      id = randomUUID();
      this.db.prepare('INSERT INTO plans (id,definition,due) VALUES(?,?,?)').run(id, value, due ?? null);
    }
    if (plan.enabled && plan.once !== undefined && due === undefined) throw new ScheduleRefused(`${plan.once} is over. Give a later time.`, 'PAST', { at: plan.once });
    this.occasion(id, plan, old, now, stock);
    this.edited(id, now);
    return id;
  }

  /** What a plan waits for beside the clock. What has set it off already, and what is known of its folder, hold while that stays the same. */
  private occasion(id: string, plan: Plan, old: Plan | undefined, now: number, stock?: Look) {
    const same = old !== undefined && JSON.stringify([old.after, old.arrives]) === JSON.stringify([plan.after, plan.arrives]);
    if (!same || plan.enabled && !old.enabled) this.assertCanFollow(plan, id);
    // Files that came while it was off are still there. The end of another schedule is old news then.
    if (!same || plan.after && !(plan.enabled && old.enabled)) this.chain.forget(id);
    if (stock) this.arrivals.begin(id, stock); else if (!same) this.arrivals.forget(id);
    if (waits(plan)) this.chain.defer(id, plan.enabled ? now : null);
  }

  /** Whoever makes a schedule that comes after another one has to see that one: it gets the results. */
  assertCanFollow(plan: Pick<Plan, 'name' | 'after'>, id?: string): void { if (plan.after) this.chain.assertCanFollow(id, { name: plan.name, after: plan.after }, planVisible); }

  /** The plans that are on and wait for files. */
  arriving(): Job[] {
    return (this.db.prepare("SELECT * FROM plans WHERE json_type(definition,'$.when.arrives')='object' AND json_extract(definition,'$.enabled')=1 AND id NOT IN (SELECT plan FROM trash)").all() as Row[]).map(toJob);
  }

  /** Files have come for a plan: noted and due in one go, so that none is lost and none starts two runs. `room`: so many signs their paths may have together (recipePlans.ts). Answers how many it took. */
  arrived({ id, arrives }: Job, files: Seen[], due: number, room = Infinity): number {
    return this.transaction(() => {
      const plan = readPlan(this.row(id).definition), before = this.chain.causeOf(id)?.arrived ?? [], news = files.filter(file => !this.arrivals.knows(id, file)).slice(0, Math.max(0, MOST_AT_ONCE - before.length));
      // One goes in any case: what is too long by itself fails with the reason, and waits for nothing.
      const signs = (path: string) => path.length + '"" '.length;
      let left = room - before.reduce((sum, path) => sum + signs(path), 0);
      const cut = news.findIndex(([name]) => (left -= signs(join(arrives!.folder, name))) < 0), taken = cut < 0 ? news : news.slice(0, before.length ? cut : Math.max(1, cut));
      // The plan may have been changed since somebody looked, and another process may have seen the files first.
      if (!plan.enabled || !plan.arrives || !taken.length || JSON.stringify(plan.arrives) !== JSON.stringify(arrives)) return 0;
      this.arrivals.keep(id, taken);
      this.chain.setOff(id, { arrived: [...new Set([...before, ...taken.map(([name]) => join(plan.arrives!.folder, name))])] }, due);
      return taken.length;
    });
  }

  /** What the recipes of all plans are filled in with, those in the trash too: whose passwords have to stay. */
  recipeInputs(): Array<Record<string, unknown>> {
    return (this.db.prepare("SELECT json_extract(definition,'$.recipe.inputs') AS inputs FROM plans WHERE json_extract(definition,'$.recipe.inputs') IS NOT NULL").all() as Array<{ inputs: string }>).map(({ inputs }) => JSON.parse(inputs) as Record<string, unknown>);
  }
  /** Since when its run is due, or will be. */
  dueOf(id: string): number | undefined { return this.row(id).due ?? undefined; }
  private trashedAt(id: string): number | undefined { return this.db.prepare('SELECT at FROM trash WHERE plan=?').get(id)?.at as number | undefined; }

  /** Whether it is listed, in the trash or gone, and whether it runs now: for whoever acts on several (#238). */
  stateOf(id: string): 'gone' | 'trashed' | 'running' | 'on' | 'off' {
    const row = this.db.prepare('SELECT definition,active FROM plans WHERE id=?').get(id);
    if (!row || !planVisible({ ...JSON.parse(String(row.definition)), id })) return 'gone';
    return this.trashedAt(id) !== undefined ? 'trashed' : row.active ? 'running' : JSON.parse(String(row.definition)).enabled ? 'on' : 'off';
  }
  /** Those the caller may see, for whoever names one. */
  names(): Array<{ id: string; name: string }> {
    return (this.db.prepare('SELECT * FROM plans WHERE id NOT IN (SELECT plan FROM trash) ORDER BY rowid').all() as Row[]).map(toJob).filter(planVisible).map(({ id, name }) => ({ id, name }));
  }
  nameOf(id: string): string | undefined { const row = this.db.prepare('SELECT definition FROM plans WHERE id=?').get(id); return row && JSON.parse(String(row.definition)).name; }

  /** What is in the trash, the last thrown away first. */
  trashed() {
    return (this.db.prepare('SELECT plans.*, trash.at FROM trash JOIN plans ON plans.id=trash.plan ORDER BY trash.at DESC,trash.rowid DESC').all() as Array<Row & { at: number }>)
      .filter(row => planVisible(toJob(row))).map(row => ({ ...toJob(row), trashedAt: iso(row.at) }));
  }

  /** Out of the list and off the clock. Its runs, files and settings stay as they are. */
  trash(id: string, now: number): Plan {
    return this.transaction(() => this.trashRows([this.row(id)], now)[0].plan);
  }

  /** Removing an automation must leave every pending trigger intact if any of its schedules is running. */
  trashRecipe(recipe: string, now: number) {
    return this.transaction(() => {
      const rows = this.db.prepare("SELECT * FROM plans WHERE json_extract(definition,'$.recipe.id')=? AND id NOT IN (SELECT plan FROM trash) ORDER BY rowid DESC").all(recipe);
      return this.trashRows(rows as Row[], now);
    });
  }

  private trashRows(rows: Row[], now: number) {
    const plans = rows.map(({ id, active, definition }) => {
      const plan = readPlan(definition);
      assertPlanAccess(plan, 'change');
      if (active !== null) throw new ScheduleError('Schedule still running.');
      return { id, plan };
    });
    for (const { id } of plans) {
      this.db.prepare('UPDATE plans SET due=NULL WHERE id=?').run(id);
      this.db.prepare('INSERT INTO trash(plan,at) VALUES(?,?)').run(id, now);
      this.chain.forget(id);
      this.arrivals.forget(id);
    }
    return plans;
  }

  /** The plan with this id in the trash, for whoever may change it. */
  private inTrash(id: string): Plan {
    const row = this.trashedAt(id) === undefined ? undefined : this.db.prepare('SELECT definition FROM plans WHERE id=?').get(id);
    if (!row) throw new ScheduleError('This schedule is not in the trash.');
    const plan = readPlan(String(row.definition));
    assertPlanAccess(plan, 'change');
    return plan;
  }

  /** Back as it was. One that was on runs at its next time; what it missed meanwhile is not made up for. One whose only time is over comes back turned off. */
  restore(id: string, now: number, mayBeOn: (plan: Plan) => boolean = () => true): Plan {
    const old = this.inTrash(id), on = old.enabled && mayBeOn(old), due = on ? nextSlot(old, now) : undefined, plan = old.enabled && !on || old.once !== undefined && due === undefined ? { ...old, enabled: false } : old;
    this.transaction(() => {
      this.db.prepare('UPDATE plans SET definition=?, due=? WHERE id=?').run(written(plan), due ?? null, id);
      this.db.prepare('DELETE FROM trash WHERE plan=?').run(id);
      this.edited(id, now);
      // Somebody wants it again: it is not cleared away the next day (finished.ts).
      if (plan.once !== undefined) this.noteSeen(id, now);
    });
    return plan;
  }

  /** For good, with its runs and their files. */
  purge(id: string): Plan {
    const plan = this.inTrash(id);
    this.delete(id);
    return plan;
  }

  /** For good, without the way through the trash. */
  remove(id: string) {
    const plan = this.db.prepare('SELECT 1 FROM plans WHERE id=?').get(id) && this.get(id);
    if (plan) assertPlanAccess(plan, 'change');
    this.delete(id);
  }

  private delete(id: string) {
    const changed = this.db.prepare('DELETE FROM plans WHERE id=? AND active IS NULL').run(id);
    if (!changed.changes) throw new ScheduleError('Schedule missing or still running.');
    this.files.remove(id);
  }

  /**
   * Removes the files of runs that began before `before`, and says so in their records, which stay. The newest run with a
   * large result and the newest with files of its own keep theirs, and so do the newest of those that succeeded: a
   * schedule never ends up without its last result. The files go first; if Waymark ends in between, the next look goes on.
   */
  async clearFiles(before: number, days: number, now: number, goesOn = () => true): Promise<{ runs: number; bytes: number }> {
    const rows = this.db.prepare("SELECT id,plan,started,json_extract(report,'$.status') AS status,json_type(report,'$.resultBytes') IS NOT NULL AS large,json_type(report,'$.files') IS NOT NULL AS files FROM runs " +
      "WHERE json_type(report,'$.cleared') IS NULL AND (json_type(report,'$.resultBytes') IS NOT NULL OR json_type(report,'$.files') IS NOT NULL) ORDER BY plan,started DESC,rowid DESC").all();
    const kept = new Set<string>(), cleared = { runs: 0, bytes: 0 };
    for (const { id, plan, started, status, large, files } of rows) {
      if (!goesOn()) break;
      const firsts = [large ? 'large' : '', files ? 'files' : ''].filter(Boolean).flatMap(kind => [`${plan} ${kind}`, ...(status === 'succeeded' ? [`${plan} ${kind} good`] : [])]);
      const newest = firsts.some(kind => !kept.has(kind));
      for (const kind of firsts) kept.add(kind);
      if (newest || Number(started) >= before || status === 'running') continue;
      try { cleared.bytes += await this.files.removeRun(String(plan), String(id)); } catch (error) { console.warn(`Files of an old run could not be removed: ${(error as Error).message}`); continue; }
      // Its schedule may have been deleted meanwhile, or Waymark may be ending.
      const row = goesOn() ? this.db.prepare('SELECT report FROM runs WHERE id=?').get(id) : undefined;
      if (!row) continue;
      const { files: _files, ...report } = JSON.parse(String(row.report)) as Fields;
      this.db.prepare('UPDATE runs SET report=? WHERE id=?').run(JSON.stringify({ ...report, cleared: { at: iso(now), days } }), id);
      cleared.runs++;
    }
    return cleared;
  }

  /** Removes whole runs, not only their files: `schedules.runDays` (oldRuns.ts). */
  clearRuns(before: number, options?: { goesOn?: () => boolean; preview?: boolean }) { return clearRuns(this.db, this.files, before, options); }

  registerPool(pool: Pool, now: number, preview: boolean) {
    const { members, cohort, interval, timezone, metric, take, script, profile } = pool;
    if (new Set(members.map(m => new URL(m.url).href)).size !== members.length)
      throw new ScheduleError('Duplicate URLs in cohort.');
    return this.transaction(() => {
      if (this.db.prepare("SELECT 1 FROM plans WHERE json_extract(definition,'$.cohort')=? AND id NOT IN (SELECT plan FROM trash)").get(cohort))
        throw new ScheduleError('Group already exists. Use track to compare existing plans.');
      const plans = members.map((m): Plan => ({ ...m, cohort, interval, timezone, script, profile, enabled: true,
        time: '00:00', days: [1,2,3,4,5,6,7] }));
      const { start, offsets } = this.spread(plans, now);
      for (const [i, plan] of plans.entries()) this.write({ ...plan, interval: { ...interval, anchor: iso(start + offsets[i]) } }, now);
      const track = this.tracking.create({ cohort, metric, take }, now, true);
      const spreadMinutes = offsets[plans.length - 1] / 60_000;
      if (!preview) return { preview, track, spreadMinutes };
      return { preview, cohort, size: plans.length, start: iso(track.start), spreadMinutes, metric, take };
    }, preview);
  }

  private siteKey(plan: Pick<PagePlan, 'url' | 'profile'>) { return this.visits.keyOf(this.placeOf(plan)); }

  /** One free slot for each plan of a new group, or a refusal that says how many would fit. */
  private spread(plans: Plan[], now: number) {
    const [first] = plans, period = periodMs(first)!, start = nextSlot(first, now)!, site = this.siteKey(first as PagePlan);
    const others = (this.db.prepare('SELECT * FROM plans WHERE due IS NOT NULL').all() as Row[])
      .map(row => ({ plan: toJob(row), due: row.due! })).filter(({ plan }) => isPage(plan) && this.siteKey(plan) === site)
      .map(({ plan, due }) => ({ due, period: periodMs(plan) ?? DAY }));
    const offsets = freeOffsets(start, period, others);
    if (offsets.length < plans.length) throw new ScheduleError(`This group has ${plans.length} members; at most ${offsets.length} fit. ` +
      `A site gets one visit a minute through one exit, and the group's period is ${period / VISIT_MS} minutes` +
      (others.length ? ', part of it used by other schedules for this site.' : '.') + ' Use a longer interval or a smaller group.');
    return { start, offsets };
  }

  /**
   * Plans whose time has come, the longest waiting first. A run whose lease is over was left by a process that is gone,
   * unless it is still `atWork`: the lease goes by the clock on the wall, and that goes on while the computer sleeps.
   */
  queue(now: number, atWork: (run: string) => boolean = () => false): Job[] {
    const expired = this.db.prepare('SELECT id,active FROM plans WHERE lease<=?').all(now).filter(({ active }) => !atWork(String(active)));
    for (const row of expired) this.complete(String(row.id), String(row.active), {
      status: 'interrupted', message: 'Worker stopped before completion. Check the last observation before retrying.', why: { code: 'WAYMARK_ENDED' }
    }, now);
    // Separate index scans: the common no-work poll need not inspect every definition.
    const rows = this.db.prepare(`SELECT p.id,p.definition,p.due,p.rowid AS position FROM plans p
      WHERE p.active IS NULL AND p.due<=? AND NOT COALESCE(${EVENT},0)
      UNION ALL SELECT p.id,p.definition,c.due,p.rowid FROM causes c JOIN plans p ON p.id=c.plan
      WHERE p.active IS NULL AND c.due<=? AND ${READY} AND p.id NOT IN (SELECT plan FROM trash) ORDER BY due,position`).all(now, now);
    return (rows as Row[]).map(toJob);
  }

  due(now: number, atWork?: (run: string) => boolean) { return this.queue(now, atWork).map(job => job.id); }

  /**
   * The site refused a visit of this run. It rests as the ledger says, and for as long as the round of the run's group
   * lasts: members still to come are not opened. Kept in the store, so that a restart does not visit the site early.
   */
  pause({ job, slot }: Claim, now: number, refusal: Refusal, place = this.placeOf(job as PageJob)): Rest {
    const rest = this.visits.refused(place, refusal, now), period = periodMs(job), site = this.visits.keyOf(place);
    if (!job.cohort || !period || slot === undefined) return rest;
    const mates = (this.db.prepare("SELECT * FROM plans WHERE due IS NOT NULL AND json_extract(definition,'$.cohort')=?").all(job.cohort) as Row[])
      .map(row => ({ plan: toJob(row), due: row.due! }))
      .filter((mate): mate is { plan: PageJob; due: number } => isPage(mate.plan) && this.siteKey(mate.plan) === site && periodMs(mate.plan) === period && (rest.whole || this.placeOf(mate.plan).type === rest.type));
    const first = Math.min(...[job, ...mates.map(({ plan }) => plan)].map(plan => Date.parse(plan.interval?.anchor ?? '')));
    const round = (due: number) => Math.floor((due - first) / period);
    const left = mates.filter(({ due }) => round(due) <= round(slot));
    return left.length ? this.visits.extend(place, Math.max(...left.map(({ due }) => due + 1)), now) ?? rest : rest;
  }

  /**
   * Uses up a due slot without a visit, and records why. One reason that lasts for many slots is one record that counts
   * them. A plan that has no next time waits for the end of the reason instead, as long as its run would not be too late.
   */
  skip(id: string, now: number, { message, ...more }: { message: string; code: string; retryAfterMs?: number; why?: Why }) {
    this.transaction(() => {
      const row = this.row(id);
      if (row.active || row.due === null || row.due > now) return;
      const job = toJob(row), slot = advance(job, row.due, now), state = { status: 'skipped', message: `skipped: ${message}`, ...more, trigger: 'scheduled', dueAt: iso(slot.latest), ...missedOf(slot) };
      if (slot.next === undefined && more.retryAfterMs !== undefined && now + more.retryAfterMs - slot.latest <= mostLate(job)) { this.defer(job, now + more.retryAfterMs); return; }
      this.usedUp(job, slot.next);
      const last = this.db.prepare('SELECT id,report FROM runs WHERE plan=? ORDER BY started DESC,rowid DESC LIMIT 1').get(id);
      const before = last && JSON.parse(String(last.report));
      if (!before || before.status !== 'skipped' || before.code !== more.code || !REPEATED.has(more.code)) return this.record(job, randomUUID(), now, state);
      this.db.prepare('UPDATE runs SET report=? WHERE id=?').run(JSON.stringify({ ...before, ...state, latestAt: iso(now), times: (before.times ?? 1) + 1 }), last.id);
    });
  }

  /** The time of a plan is taken, or came to nothing: on to the next. One that runs once has none, and is off. */
  private usedUp(job: Job, next: number | undefined) {
    this.db.prepare('UPDATE plans SET due=? WHERE id=?').run(next ?? null, job.id);
    this.chain.forget(job.id);
    if (job.once !== undefined) this.turnOff(job.id);
  }
  private defer(job: Job, due: number) {
    if (waits(job)) this.chain.defer(job.id, due);
    else this.db.prepare('UPDATE plans SET due=? WHERE id=?').run(due, job.id);
  }
  private turnOff(id: string) { this.db.prepare('UPDATE plans SET definition=?, due=NULL WHERE id=?').run(written({ ...readPlan(this.row(id).definition), enabled: false }), id); }

  /** Runs of a process that is gone: nobody will finish them, and their schedules must not wait for the lease. */
  abandon(now: number, atWork: (run: string) => boolean = () => false) {
    for (const row of this.db.prepare('SELECT id,active FROM plans WHERE active IS NOT NULL').all()) if (!atWork(String(row.active))) this.complete(String(row.id), String(row.active), {
      status: 'interrupted', code: 'DIED', message: 'Waymark ended before the run did. Check the last observation before retrying.' }, now);
    // An older Waymark in between gave these a time that is none (stored.ts).
    for (const row of this.db.prepare("SELECT * FROM plans WHERE due IS NOT NULL AND json_type(definition,'$.when')='object' AND id NOT IN (SELECT plan FROM trash)").all() as Row[]) {
      const job = toJob(row);
      if (waits(job) && !this.chain.causeOf(job.id) || job.once !== undefined && row.due! > Date.parse(job.once) + MAX_LATE) this.usedUp(job, undefined);
    }
  }

  /** Asked once the time is certain: whether schedules were put off by a clock that was ahead, and how many. */
  bringBack(now: number): number { return this.transaction(() => bringBack(this.db, now)); }

  /** How often a plan failed in a row as it is now, and the slot of the last time. */
  failures(job: Job, excused: ReadonlySet<string>): { times: number; last: number } {
    const rows = this.db.prepare("SELECT report,started FROM runs WHERE plan=? AND json_extract(report,'$.status') IN ('failed','succeeded') ORDER BY started DESC,rowid DESC LIMIT 50").all(job.id);
    const hash = jobHash(job);
    let times = 0, last = 0;
    for (const row of rows) {
      const report = JSON.parse(String(row.report)) as { status: string; code?: string; planHash?: string; dueAt?: string; afresh?: true };
      if (report.status === 'succeeded' || report.planHash !== hash || report.afresh) break;
      if (report.code && excused.has(report.code)) continue;
      last ||= report.dueAt ? Date.parse(report.dueAt) : Number(row.started);
      times++;
    }
    return { times, last };
  }

  /** When the last successful run of a plan began. */
  lastSuccess(id: string): number | undefined {
    const row = this.db.prepare("SELECT started FROM runs WHERE plan=? AND json_extract(report,'$.status')='succeeded' ORDER BY started DESC LIMIT 1").get(id);
    return row && Number(row.started);
  }

  /** The country from which a plan reaches its pages, once it was measured and where it is the same for all of them. */
  exitCountry(plan: Plan): string | undefined {
    return oneCountry((plan.items ?? [plan]).flatMap(({ url }) => url === undefined ? [] : [this.visits.exits.countryOf?.(this.placeOf({ url, profile: plan.profile }).exit)]));
  }

  /** Where a module went when it last ran. */
  lastPlaces(id: string): Place[] {
    const row = this.db.prepare("SELECT json_extract(report,'$.places') AS places FROM runs WHERE plan=? AND json_type(report,'$.places')='array' ORDER BY started DESC LIMIT 1").get(id);
    return row ? JSON.parse(String(row.places)) : [];
  }

  // Consume the wall-clock slot in the same transaction as its claim. A restart
  // may mark an abandoned run interrupted, but never replays its browser actions.
  // `watched`: since when the clock has been looked at without a break; a slot from before it is caught up with.
  claim(id: string, now: number, manual: boolean, timeout: number, by: Starter = CLOCK, watched = -Infinity): Claim | undefined {
    return this.transaction(() => {
      const row = this.row(id);
      if (row.active) {
        if (manual) throw new ScheduleError('Already running.');
        return;
      }
      const job = toJob(row);
      let due = row.due;
      if (!manual && (due === null || due > now)) return;
      const cause = this.causeOf(job, manual);
      let dueAt: string | undefined, missed: Missed = {}, startedBy = by;
      if (!manual && due !== null) {
        const slot = advance(job, due, now);
        dueAt = iso(slot.latest);
        missed = missedOf(slot);
        due = slot.next ?? null;
        if (by.by === 'clock') startedBy = cause ? startedByCause(cause) : slot.latest < watched ? { by: 'catch-up' } : by;
        const late = mostLate(job);
        if (now - slot.latest > late) {
          this.usedUp(job, slot.next);
          this.record(job, randomUUID(), now, { status: 'interrupted', message: (late === MAX_LATE ? 'Missed window (>6h); skipped.' : `Missed its time by more than ${ON_TIME_MS / 60_000} minutes; a recipe that ${job.recipe!.effects}es is not made up for. Skipped.`) + (job.once === undefined ? '' : ' It runs once, so it is off now.'),
            code: 'MISSED', trigger: 'scheduled', ...(cause ? { startedBy } : {}), dueAt, ...missedOf(slot, true) });
          return;
        }
      }
      // What it waited for has come to a run, whoever started that.
      if (waits(job)) { due = null; this.chain.forget(id); }
      const run = randomUUID(), made = planContext(job);
      this.db.prepare('UPDATE plans SET active=?, lease=?, due=? WHERE id=?').run(run, Math.min(now + timeout + 30_000, Number.MAX_SAFE_INTEGER), due, id);
      this.record(job, run, now, { status: 'running', message: manual ? 'Manual' : 'Scheduled',
        trigger: manual ? 'manual' : 'scheduled', startedBy, dueAt, ...missed, ...cause, context: made });
      return { job, run, startedBy, made, started: now, slot: dueAt === undefined ? undefined : Date.parse(dueAt), ...(cause ? { cause } : {}) };
    });
  }

  /**
   * What a run is for. One by hand takes what waits, or else what the last run would have had: the last end of the other
   * schedule, the files of the run before as far as they are there, or all that are.
   */
  private causeOf(job: Job, manual: boolean): Cause | undefined {
    const cause = this.chain.causeOf(job.id);
    if (cause || !manual) return cause;
    if (job.after) { const follows = this.chain.lastEnd(job.after); return follows && { follows }; }
    if (!job.arrives) return undefined;
    const there = this.arrivals.names(job.id).map(name => join(job.arrives!.folder, name)), row = this.db.prepare("SELECT json_extract(report,'$.arrived') AS files FROM runs WHERE plan=? AND json_type(report,'$.arrived')='array' ORDER BY started DESC,rowid DESC LIMIT 1").get(job.id);
    const last = new Set(row ? JSON.parse(String(row.files)) as string[] : []), again = there.filter(path => last.has(path));
    return { arrived: (again.length ? again : there).slice(0, MOST_AT_ONCE).sort() };
  }

  private record(job: Job, run: string, now: number, state: { status: string; message: string; trigger?: string; startedBy?: Starter; dueAt?: string; code?: string; why?: Why; retryAfterMs?: number; context?: RunContext } & Missed & Cause) {
    const report = { ...state, at: iso(now), run, source: series(job), version: runtimeBuildInfo().version,
      mode: job.items ? 'items' : job.module ? 'module' : job.recipe ? 'recipe' : job.instruction ? 'analysis' : 'collect', script: job.script, module: job.module,
      ...(job.recipe ? { recipe: { id: job.recipe.id, version: job.recipe.version, grant: job.recipe.grant?.effect } } : {}),
      cohort: job.cohort, periodMs: periodMs(job),
      planHash: jobHash(job) };
    this.db.prepare('INSERT INTO runs VALUES(?,?,?,?,?)').run(run, job.id, series(job), now, JSON.stringify(report));
  }

  /** Somebody ends this run by hand: noted at once, so that it stays known whatever comes of the run. */
  stopping(run: string, stoppedBy: Starter): void {
    const report = JSON.parse(String(this.db.prepare('SELECT report FROM runs WHERE id=?').get(run)?.report ?? '{}'));
    if (report.status === 'running') this.db.prepare('UPDATE runs SET report=? WHERE id=?').run(JSON.stringify({ ...report, stoppedBy }), run);
  }

  complete(id: string, run: string, result: Result, now = Date.now()) {
    const files: RunFile[] = this.files.list(id, run), ended = this.transaction(() => {
      const changed = this.db.prepare('UPDATE plans SET active=NULL,lease=NULL WHERE id=? AND active=?').run(id, run);
      if (!changed.changes) return;
      const row = this.db.prepare('SELECT report FROM runs WHERE id=?').get(run)!;
      const report = { ...JSON.parse(String(row.report)), ...result, ...(files.length ? { files } : {}), recordedAt: iso(now) }, { name, once } = readPlan(this.row(id).definition);
      this.db.prepare('UPDATE runs SET report=?,series=? WHERE id=?').run(JSON.stringify(report), report.source, run);
      if (result.done || result.next) this.settle(id, result, now);
      if (once !== undefined && report.trigger === 'scheduled') this.turnOff(id);
      if (!atDraft(result)) this.chain.ended({ schedule: id, run, name }, result.status, now);
      return report as RunReport;
    });
    if (!ended || !this.onComplete) return;
    // Who listens never decides whether a run is kept.
    try { this.onComplete(toJob(this.row(id)), ended); } catch { /* reported by the listener */ }
  }

  /** The run of a schedule that waits at its draft with this run of a recipe, or that a person went on with from there and that has not succeeded yet. */
  drafted(recipe: string, recipeRun: string): { plan: string; run: string } | undefined {
    const row = this.db.prepare("SELECT id,plan,report FROM runs WHERE plan IN (SELECT id FROM plans WHERE json_extract(definition,'$.recipe.id')=?) AND json_extract(report,'$.recipeRun')=? ORDER BY started DESC,rowid DESC LIMIT 1").get(recipe, recipeRun);
    const report = row && JSON.parse(String(row.report)) as RunReport & { wentOnAt?: string };
    return report && (atDraft(report) || report.wentOnAt && report.status !== 'succeeded') ? { plan: String(row.plan), run: String(row.id) } : undefined;
  }

  /** How such a run ended after all. What comes after it is due now, and once, however often it was gone on with. */
  wentOn(plan: string, run: string, result: Result, now: number): void {
    this.transaction(() => {
      const row = this.db.prepare('SELECT report,definition FROM runs JOIN plans ON plans.id=runs.plan WHERE runs.id=?').get(run);
      if (!row) return;
      const { code: _code, held: _held, why: _why, ...before } = JSON.parse(String(row.report)) as Fields;
      this.db.prepare('UPDATE runs SET report=? WHERE id=?').run(JSON.stringify({ ...before, ...result, recordedAt: iso(now) }), run);
      if (this.trashedAt(plan) === undefined) this.chain.ended({ schedule: plan, run, name: readPlan(String(row.definition)).name }, result.status, now, before.wentOnAt !== undefined);
    });
  }

  /** A module said that nothing is left to do, or nothing before a certain time. */
  private settle(id: string, { done, next }: Result, now: number) {
    const row = this.row(id), from = Date.parse(next ?? '');
    if (done) this.turnOff(id);
    else if (row.due !== null && from > now) this.defer(toJob(row), Math.max(row.due, nextSlot(readPlan(row.definition), from - 1) ?? from));
  }

  /** Schedules that run once, are off and were over before this moment. Nobody has run or restored them since. */
  over(before: number): Job[] {
    return (this.db.prepare("SELECT * FROM plans WHERE active IS NULL AND json_type(definition,'$.when.once')='text' AND json_extract(definition,'$.enabled')=0 AND id NOT IN (SELECT plan FROM trash)").all() as Row[]).map(toJob)
      .filter(({ id, once }) => Math.max(Date.parse(once!), Number(this.db.prepare('SELECT MAX(COALESCE((SELECT MAX(started) FROM runs WHERE plan=?),0),COALESCE((SELECT at FROM seen WHERE plan=?),0)) AS at').get(id, id)!.at)) < before);
  }

  close() { this.db.close(); }
}
