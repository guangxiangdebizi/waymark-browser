import type { InputValues, ProgramStep } from '../../core/plaza/recipe.js';
import type { Found } from '../../core/notifications.js';
import { WaymarkError } from '../../errors.js';
import { cut, summaryOf, tablesOf, withFiles } from '../../schedules/results.js';
import type { ProgramEnd } from '../programs/run.js';
import type { ProgramResult, Progress } from '../programs/output.js';
import type { RecipeJournal, RunRecord } from './journal.js';

/**
 * What a program leaves to its run. Its result has the fields a module's has (schedules/results.ts), and none of them is
 * needed: without one, the last line it said is the conclusion. It becomes the report of the run, so the receipt, the
 * schedule, the files for other programs and an agent all find it where they find that of every other recipe.
 */

/** What the runner hands on to whoever runs programs (recipes/service.ts). */
export interface ProgramAsk {
  record: RunRecord; inputs: InputValues; secret: string[]; before?: unknown;
  /** Where its log goes, and where it may leave files. */
  folder: string; files: string;
  signal: AbortSignal; deadline: number; onProgress(progress: Progress): void;
}
export type RunProgram = (step: ProgramStep, ask: ProgramAsk) => Promise<ProgramEnd & { file: string }>;

/** So many things go into a message; the rest is in the result. */
export const TOLD = 3;

/** What it wants a person to be told of: objects with a text, or lines of text alone. */
export function foundIn({ found }: ProgramResult): Found[] {
  return (Array.isArray(found) ? found : []).flatMap(item => {
    const { text, title, value, url } = (item && typeof item === 'object' ? item : { text: item }) as Record<string, unknown>, said = text ?? title;
    return said === undefined || said === null || said === '' ? [] : [{ text: cut(String(said), 300), ...(value === undefined || value === null ? {} : { value: cut(String(value), 80) }), ...(typeof url === 'string' ? { url } : {}) }];
  });
}

/** What came before this phase: what an earlier program of the run left, what its pages gave, or the run that set this one off. */
export function beforeOf(journal: RecipeJournal, record: RunRecord, vars: Record<string, unknown>, given: unknown): unknown {
  const report = journal.report(record.id);
  if (report !== undefined) return report;
  return record.rows || Object.keys(vars).length ? { rows: journal.rows(record.id, Infinity), vars } : given;
}

/** Keeps what a program left, and answers what is wrong with it, if anything is. */
export async function keepProgram(journal: RecipeJournal, record: RunRecord, phase: string, { file, sha256, exit, ms, result, last, failure }: ProgramEnd & { file: string }, keep: (path: string) => Promise<string>): Promise<WaymarkError | undefined> {
  record.programs = { ...record.programs, [phase]: { file, sha256, exit, ms } };
  if (record.context) record.context.programs = { ...record.context.programs, [phase]: { file: file.split(/[\\/]/).pop()!, sha256: sha256.slice(0, 16) } };
  if (result || !failure) {
    const whole = { ...result, ...withoutPaths(await withFiles(result ?? {}, keep)), summary: summaryOf(result) ?? last.at(-1)?.trim() ?? '' } as ProgramResult, tables = tablesOf(whole), found = foundIn(whole);
    journal.writeReport(record.id, { ...whole, ...(found.length ? { found } : {}) });
    record.report = { summary: cut(String(whole.summary), 500), hits: found.length, ...(found.length ? { found: found.slice(0, TOLD) } : {}) };
    if (tables.length) record.rows = { count: tables.find(table => table.whole)?.rows.length ?? tables.reduce((all, { rows }) => all + rows.length, 0), file: 'report.json' };
  }
  if (failure) return new WaymarkError('USAGE', failure.message, { reason: failure.reason, about: failure.about, ...(failure.next ? { next: failure.next } : {}) });
  // It ended well as a program, and says itself that its work did not.
  const said = result?.error;
  if (result?.ok === false || result?.ok === undefined && typeof said === 'string' && said.trim()) return new WaymarkError('USAGE', cut(typeof said === 'string' && said.trim() ? said.trim() : summaryOf(result) ?? 'The program says that it did not succeed.', 1000), { reason: 'PROGRAM_SAYS_FAILED' });
  return undefined;
}

/** A file it named stands with the run now, and goes by its name there; where it came from is nobody's concern later. */
function withoutPaths(result: unknown): ProgramResult {
  const { blocks } = result as { blocks?: unknown };
  return { ...result as ProgramResult, ...(Array.isArray(blocks) ? { blocks: blocks.map(block => block && typeof block === 'object' && typeof (block as Record<string, unknown>).file === 'string' ? { ...block, path: (block as { file: string }).file } : block) } : {}) };
}
