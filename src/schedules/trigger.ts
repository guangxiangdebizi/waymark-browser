import type { Cause } from './chain.js';
import { summaryOf, tablesOf } from './results.js';
import type { Starter } from './starter.js';

/** The run of another schedule after which this one comes, as far as code and recipes can use it. */
export interface RunBefore {
  /** The id of the other schedule, its name, and the id of the run. */
  schedule: string; name: string; run: string;
  /** `succeeded`, `failed` or `interrupted`. */
  status: string; code?: string; message: string; startedAt?: string; endedAt?: string;
  /** What it came to in a sentence: that of the result, what the model said of the page, or the message of the run. */
  summary: string;
  /** Its rows: the table that has all of them, or the first one. */
  rows: Array<Record<string, unknown>>;
  /** What it returned beside its rows, such as `blocks`. */
  result?: Record<string, unknown>;
  /** Of a page: its title and how its text begins. */
  excerpt?: { title: string; text: string };
  /** The files it left, with their full paths. */
  files: string[];
}
/** What set a run off, where that was no clock. A module has both in its context, and the inputs of a recipe can name them. */
export interface RunTrigger { before?: RunBefore; /** The files that came, with their full paths. */ files?: string[];
  /** For recipes: who set it off. `behind`: who did so by hand, this run or the first of those that led to it. */
  startedBy?: Starter; behind?: Starter }

/** The part of the store that is asked here. */
interface Runs { runOf(plan: string, run: string): unknown; fileOf(plan: string, run: string, name: string): string }
type Report = Partial<Pick<RunBefore, 'status' | 'code' | 'message' | 'summary' | 'excerpt'>> & { result?: unknown; at?: string; recordedAt?: string; analysis?: string; files?: Array<{ name: string }> };
/** The rows are there once. A list of them is all that some modules return. */
const besideRows = (result: unknown): Record<string, unknown> | undefined => {
  if (result === undefined || Array.isArray(result)) return undefined;
  const { rows: _rows, ...rest } = result && typeof result === 'object' ? result as Record<string, unknown> : { value: result };
  return Object.keys(rest).length ? rest : undefined;
};

export function triggerOf(store: Runs, { follows, arrived }: Cause = {}): Pick<RunTrigger, 'before' | 'files'> {
  if (!follows) return arrived ? { files: arrived } : {};
  const { schedule, run } = follows, read = <T>(work: () => T): T | undefined => { try { return work(); } catch { return undefined; } };
  // It may have been removed for good in between. That there was one is still true.
  const report: Report = read(() => store.runOf(schedule, run) as Report) ?? { message: 'The record of this run has been removed.' }, { at, recordedAt, code, excerpt, result, status = 'succeeded', message = '' } = report, tables = tablesOf(result), rest = besideRows(result);
  return { before: {
    ...follows, status, ...(code ? { code } : {}), message, startedAt: at, endedAt: recordedAt, summary: report.summary ?? summaryOf(result) ?? report.analysis ?? message,
    rows: (tables.find(({ whole }) => whole) ?? tables[0])?.rows ?? [], ...(rest ? { result: rest } : {}), ...(excerpt ? { excerpt } : {}),
    files: (report.files ?? []).flatMap(({ name }) => read(() => store.fileOf(schedule, run, name)) ?? [])
  } };
}
