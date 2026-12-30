import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { readdir, readFile, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../../core/atomicWrite.js';
import { eachInTurn } from '../../core/files.js';
import type { Found } from '../../core/notifications.js';
import type { InputValues, RecipeEffect } from '../../core/plaza/recipe.js';
import { WaymarkError } from '../../errors.js';
import type { RunContext } from '../../schedules/context.js';
import type { Held } from '../../schedules/held.js';
import { RunFiles } from '../../schedules/runFiles.js';
import type { Starter } from '../../schedules/starter.js';

/**
 * The run journal of recipes (#94): one file per run, written before and after every phase. It is what a rerun reads to
 * continue instead of starting again, and what says "this may already have happened" after a crash: the intent of an
 * irreversible phase is on disk before the phase starts. It is also the receipt. Secrets never reach it (recipe.ts
 * keepableInputs). Kept under records/recipes/runs/ (src/core/state/registry.ts, entry recipe-runs).
 */

export type RunStatus = 'running' | 'succeeded' | 'gated' | 'check_failed' | 'failed' | 'stopped' | 'interrupted' | 'needs_look';
/** A run in one of these can go on from where it stopped. */
export const RESUMABLE: ReadonlySet<RunStatus> = new Set(['gated', 'check_failed', 'failed', 'stopped', 'interrupted', 'needs_look']);

export interface PhaseRecord { status: 'running' | 'done' | 'failed' | 'gated' | 'stopped'; startedAt?: string; endedAt?: string; ms?: number; note?: string }
/** Written before an irreversible phase starts; `done` once it finished, `seen` when a rerun looked and found it had happened. */
export interface IntentRecord { at: string; state: 'intended' | 'done' | 'seen'; looked?: { at: string; seen: boolean } }
export interface CheckResult { field: string; phase: string; expected: unknown; actual: unknown; ok: boolean; screenshot?: string }
/** A program that ran: the file as it was at that moment, so that a change between two runs is seen, and how it ended. */
export interface ProgramRecord { file: string; sha256: string; exit?: number | null; ms: number }
export interface SiteTally { due: number; read: number; failed: number; refused: number; works: number; routes: Record<string, number>; missed: string[]; newest?: string }

export interface RunRecord {
  id: string;
  /** The same work: recipe version, profile and inputs (recipe.ts idempotencyKey). */
  key: string;
  /** `name`: what it was called then, for the time when it is gone. */
  recipe: { id: string; version: string; hash: string; effects: RecipeEffect; name?: string };
  profile: string;
  inputs: InputValues;
  /** The highest effect this run may take: `draft` unless a person allowed more for it. */
  grant: RecipeEffect;
  grantedBy?: string;
  trigger: 'console' | 'cli' | 'agent' | 'schedule';
  by: string;
  schedule?: string;
  /** Of a schedule: who set the run off, who had changed its inputs or account last if that was no person, and why it went no further than its draft. */
  startedBy?: Starter;
  filled?: { by?: string; at: string };
  held?: Held;
  status: RunStatus;
  /** The process that runs it; a `running` record of another process was ended by a crash. */
  owner: string;
  startedAt: string;
  updatedAt: string;
  endedAt?: string;
  /** The phase being run, or the one it stopped at. */
  phase?: string;
  phases: Record<string, PhaseRecord>;
  intents: Record<string, IntentRecord>;
  /** Items of `forEach` that are done, by step, so that a rerun takes each item once. */
  progress: Record<string, string[]>;
  vars: Record<string, unknown>;
  checks: CheckResult[];
  screenshots: string[];
  rows?: { count: number; file: string };
  /** What a collecting run found (#330), or what a program left, in a sentence. Its tables are in the file beside the record, as every list of runs reads all the records. `found`: what the person asked to be told of. */
  report?: { summary: string; hits: number; comparedWith?: string; found?: Found[] };
  /** Of a collecting run: pages read of those to read, and whose is read now. Of a program: what it says of itself. */
  counted?: { done: number; total: number; now?: string };
  /** The item each forEach is at, by step: begun, and not done yet. */
  taking?: Record<string, string>;
  /** Of a scheduled reading: in which order the runs before it came to the items, by step (turns.ts). */
  before?: Record<string, string[]>;
  sites?: Record<string, SiteTally>;
  /** What it is made with, as far as that is known: to compare it with another one (schedules/context.ts). */
  context?: RunContext;
  /** By phase. What they said is in the log beside the record (docs/mounting.md). */
  programs?: Record<string, ProgramRecord>;
  /** Where its programs left files, when that is not beside the record: the run of a schedule has a folder of its own. */
  folder?: string;
  /** The site that showed something else instead, such as a captcha, for as long as the run's tab stands there. `page`: this tab was left open for whoever started the run. */
  stands?: { origin: string; page?: number };
  /** `field`: the one whose text was refused. `about`: what the reason is about, in parts, for a page that says it in the person's language. */
  error?: { message: string; code?: string; reason?: string; field?: string; about?: Record<string, string | number> };
  /** What a person can do next, in words. */
  next?: string;
  events: Array<{ at: string; text: string }>;
}

/** What a run's `stands` says of a page that did not let it past. */
export const standsAt = (url: string): RunRecord['stands'] => /^https?:/i.test(url) ? { origin: new URL(url).origin } : undefined;

/** This process. A run another process left `running` is one a crash ended. */
export const OWNER = randomUUID();
const KEPT_RUNS = 400;
const KEPT_EVENTS = 200;
const ID = /^[a-z0-9-]{8,64}$/;
const REPORT = 'report.json';

export class RecipeJournal {
  /** Tests stop a journal to stand for a process that was killed: nothing more reaches the disk. */
  frozen = false;
  private readonly left: RunFiles;

  constructor(readonly dir: string) { this.left = new RunFiles(dirname(dir)); }

  private file(id: string): string {
    if (!ID.test(id)) throw new WaymarkError('USAGE', `"${id}" is no run id.`, { reason: 'RUN_ID' });
    return join(this.dir, `${id}.json`);
  }

  save(record: RunRecord): RunRecord {
    if (this.frozen) return record;
    record.updatedAt = new Date().toISOString();
    record.events = record.events.slice(-KEPT_EVENTS);
    mkdirSync(this.dir, { recursive: true });
    atomicWriteFileSync(this.file(record.id), JSON.stringify(record, null, 1));
    return record;
  }

  get(id: string): RunRecord {
    const file = this.file(id);
    if (!existsSync(file)) throw new WaymarkError('USAGE', `There is no recipe run ${id}. waymark recipes runs lists them.`, { reason: 'RUN_UNKNOWN' });
    return this.read(file)!;
  }

  /** What is written of a run at this moment; undefined when it was cleared away. */
  asItIs(id: string): RunRecord | undefined { return this.read(this.file(id)); }

  private read(file: string): RunRecord | undefined {
    try { return this.parsed(readFileSync(file, 'utf8')); } catch { return undefined; }
  }

  private parsed(text: string): RunRecord | undefined {
    try {
      const record = JSON.parse(text) as RunRecord;
      // Tabs end with the process that had them, and their numbers are given again.
      if (record.owner !== OWNER) delete record.stands;
      // Left running by a process that is gone: a crash ended it, and nothing of it is still happening.
      return record.status === 'running' && record.owner !== OWNER ? { ...record, status: 'interrupted', next: record.next ?? 'Waymark ended during the run. Run it again to continue where it stopped.' } : record;
    } catch { return undefined; }
  }

  /** Newest first. There can be thousands of them, so they are read some at a time while others are served (#262). */
  async list(filter: { recipe?: string; key?: string; limit?: number } = {}): Promise<RunRecord[]> {
    const all: RunRecord[] = [];
    await eachInTurn((await readdir(this.dir).catch(() => [])).filter(name => name.endsWith('.json')), async name => {
      const record = this.parsed(await readFile(join(this.dir, name), 'utf8').catch(() => ''));
      if (record && (!filter.recipe || record.recipe.id === filter.recipe) && (!filter.key || record.key === filter.key)) all.push(record);
    });
    all.sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.updatedAt.localeCompare(a.updatedAt));
    return all.slice(0, filter.limit ?? all.length);
  }

  async latest(key: string): Promise<RunRecord | undefined> { return (await this.list({ key, limit: 1 }))[0]; }

  /** A screenshot of the run, beside its record; the receipt names the file. */
  screenshot(id: string, name: string, png: Buffer): string {
    const folder = join(this.dir, id), file = `${name.replace(/[^a-z0-9-]+/gi, '-').slice(0, 60)}.png`;
    if (this.frozen) return file;
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, file), png);
    return file;
  }

  screenshotFile(id: string, file: string): string {
    if (!/^[a-z0-9-]+\.png$/i.test(file)) throw new WaymarkError('USAGE', `"${file}" is no screenshot of a run.`, { reason: 'SCREENSHOT_NAME' });
    return join(this.file(id).slice(0, -5), file);
  }

  /** Rows a run read, one JSON line each, in a file beside its record. */
  appendRows(id: string, rows: unknown[]): string {
    const folder = join(this.dir, id), file = 'rows.jsonl';
    if (this.frozen || !rows.length) return file;
    mkdirSync(folder, { recursive: true });
    appendFileSync(join(folder, file), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    return file;
  }

  rows(id: string, limit = 2000): unknown[] {
    const file = join(this.file(id).slice(0, -5), 'rows.jsonl');
    if (!existsSync(file)) return [];
    return readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-limit).map(line => JSON.parse(line) as unknown);
  }

  /** The whole report of a run, beside its record. */
  writeReport(id: string, report: unknown): void {
    if (this.frozen) return;
    const folder = join(this.dir, id);
    mkdirSync(folder, { recursive: true });
    atomicWriteFileSync(join(folder, REPORT), JSON.stringify(report));
  }

  report(id: string): unknown {
    const file = join(this.file(id).slice(0, -5), REPORT);
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as unknown : undefined;
  }

  /** The folder of a run beside its record: pictures, rows, the report, the log. */
  folderOf(id: string): string { return this.file(id).slice(0, -5); }
  /** What the programs of a run left behind: `files/` beside its record, or in the folder its schedule has for it. */
  filesOf({ id, folder }: Pick<RunRecord, 'id' | 'folder'>) {
    this.file(id);
    // …/<schedule>/<run>/files
    const [store, plan, run] = folder ? [new RunFiles(dirname(dirname(dirname(folder)))), basename(dirname(dirname(folder))), basename(dirname(folder))] : [this.left, basename(this.dir), id];
    return { folder: () => store.folder(plan, run), list: () => store.list(plan, run), file: (name: string) => store.file(plan, run, name) };
  }

  /**
   * Old finished runs go, because every start reads all the records there are. What stays whatever its age: a run that
   * waits for a look; the newest run of each recipe and schedule, with its rows; and the record of every run that came to
   * an irreversible phase, which is what keeps the same work from being done twice. Where there are too many, those that
   * have the most give first: one that runs every five minutes would otherwise take the files of all others within a day.
   */
  async prune(kept = KEPT_RUNS): Promise<void> {
    if (this.frozen) return;
    const all = await this.list(), workOf = ({ recipe, schedule }: RunRecord) => `${recipe.id} ${schedule ?? ''}`, counts = new Map<string, number>(), seen = new Map<string, number>();
    if (all.length <= kept) return;
    for (const record of all) counts.set(workOf(record), (counts.get(workOf(record)) ?? 0) + 1);
    let each = kept;
    while (each > 1 && [...counts.values()].reduce((sum, count) => sum + Math.min(count, each), 0) > kept) each--;
    for (const record of all) {
      const work = workOf(record), before = seen.get(work) ?? 0;
      seen.set(work, before + 1);
      if (before < each || record.status === 'running' || record.status === 'needs_look') continue;
      // Somebody may have gone on with it since the list was read.
      if (this.asItIs(record.id)?.updatedAt !== record.updatedAt) continue;
      if (!Object.keys(record.intents).length) await rm(this.file(record.id), { force: true });
      await rm(join(this.dir, record.id), { recursive: true, force: true });
    }
  }
}

export function newRecord(fields: Pick<RunRecord, 'key' | 'recipe' | 'profile' | 'inputs' | 'grant' | 'trigger' | 'by'> & Partial<RunRecord>): RunRecord {
  const now = new Date().toISOString();
  return { id: randomUUID(), status: 'running', owner: OWNER, startedAt: now, updatedAt: now, phases: {}, intents: {}, progress: {}, vars: {}, checks: [], screenshots: [], events: [], ...fields };
}

export function note(record: RunRecord, text: string): void { record.events.push({ at: new Date().toISOString(), text }); }
