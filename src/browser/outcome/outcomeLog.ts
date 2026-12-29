import { AsyncLocalStorage } from 'node:async_hooks';
import type { ElementHandle } from 'playwright-core';
import { limitMs } from '../../core/deadline.js';
import { WaymarkError } from '../../errors.js';
import type { ExpectReport } from '../Expect.js';
import type { DispatchLog } from '../session/dispatchLog.js';
import { judgeField, readField, type FieldReading, type FieldResult, type FieldWant } from './fieldCheck.js';

/**
 * What became of an action (#183). `ok: true` says that its input was sent; this says what the page shows for it.
 * verified: a check passed. observed: the page changed, or the site put the value in a format of its own. sent: nothing
 * to be seen. failed: a check did not pass. unknown: the connection or the time ended after something had been sent.
 */
export type Outcome = 'verified' | 'observed' | 'sent' | 'failed' | 'unknown';
export interface OutcomeEvidence { checked?: number; verified?: number; problems?: Array<Omit<FieldResult, 'verdict'> & { field: number }>; reformatted?: Array<{ field: number; actual?: string }> }
export interface OutcomeReport { outcome: Outcome; evidence?: OutcomeEvidence; outcomeNote?: string }

interface Watched { want: FieldWant; read: () => Promise<FieldReading | undefined>; dispose?: () => Promise<void> }

/** A framework may set a value back a moment after the last key, and a field that lags needs one to show it. */
const SETTLED_MS = 150;
const LAG_MS = 400;
const MAX_LISTED = 5;

/** The checks of one action. They are registered while it types and read at its end, when the page has had its say. */
export class OutcomeLog {
  private readonly watched: Watched[] = [];
  private last = 0;

  watch(want: FieldWant, read: Watched['read'], dispose?: Watched['dispose']): void {
    this.watched.push({ want, read, dispose });
    this.last = Date.now();
  }

  /**
   * Read every control again; one that does not hold its value yet gets a short time to. `settledMs`: how long after the
   * last key a value counts. An instant fill has no fixed wait, so what a site undoes later is not seen there.
   */
  async results(settledMs = SETTLED_MS): Promise<FieldResult[]> {
    if (!this.watched.length) return [];
    const wait = this.last + settledMs - Date.now();
    if (wait > 0) await pause(wait);
    const readAll = () => Promise.all(this.watched.map(async item => judgeField(item.want, await item.read().catch(() => undefined))));
    let results = await readAll();
    for (const end = Date.now() + LAG_MS; results.some(item => item.verdict === 'failed') && Date.now() < end;) {
      await pause(80);
      results = await readAll();
    }
    return results;
  }

  async dispose(): Promise<void> {
    await Promise.all(this.watched.splice(0).map(item => item.dispose?.().catch(() => undefined)));
  }
}
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, limitMs(ms)));

export const outcomeLogs = new AsyncLocalStorage<OutcomeLog>();

/** Check `handle` at the end of the current action. The caller keeps its own handle; this one is another. */
export async function watchElement(handle: ElementHandle | null | undefined, want: FieldWant): Promise<void> {
  const log = outcomeLogs.getStore();
  if (!log || !handle) return;
  const own = (await handle.evaluateHandle(el => el).catch(() => undefined))?.asElement();
  if (own) log.watch(want, () => readField(own, want), () => own.dispose());
}

function evidenceOf(results: FieldResult[]): OutcomeEvidence | undefined {
  if (!results.length) return undefined;
  const numbered = results.map(({ verdict, ...item }, field) => ({ verdict, item: { field, ...item } }));
  const problems = numbered.filter(entry => entry.verdict === 'failed').slice(0, MAX_LISTED).map(entry => entry.item);
  const reformatted = numbered.filter(entry => entry.verdict === 'reformatted').slice(0, MAX_LISTED).map(({ item }) => ({ field: item.field, actual: item.actual }));
  return { checked: results.length, verified: results.filter(item => item.verdict === 'verified').length, ...(problems.length ? { problems } : {}), ...(reformatted.length ? { reformatted } : {}) };
}

/** The caller's own check decides when there is one: it names what the action was for. */
export function concludeOutcome(results: FieldResult[], seen: { changed: boolean; expect?: ExpectReport }): OutcomeReport {
  const evidence = evidenceOf(results), other = results.find(item => item.check === 'option' && item.verdict !== 'failed' && item.actual !== undefined);
  const report = (outcome: Outcome, outcomeNote = other && `The option chosen is ${JSON.stringify(other.actual)}.`): OutcomeReport => ({ outcome, ...(evidence ? { evidence } : {}), ...(outcomeNote ? { outcomeNote } : {}) });
  if (seen.expect) return seen.expect.passed ? report('verified') : report('failed', 'The input was sent, but what you expected did not show. Look at the page before repeating the action.');
  if (results.some(item => item.verdict === 'failed')) return report('failed', 'The input was sent, but the page does not hold the value asked for; see evidence.problems.');
  if (results.length && results.every(item => item.verdict === 'verified')) return report('verified');
  return report(seen.changed || results.some(item => item.verdict === 'reformatted' || item.verdict === 'verified') ? 'observed' : 'sent');
}

/**
 * An action that ended in an error after something had left for the page says how much it was: a field that is filled stays
 * filled, and a list that was opened stays open. Where the answer of the page is what is missing, it may have taken effect
 * all the same. Waymark never repeats it; the caller is told so, and looks first.
 */
export function unknownOnceSent(error: unknown, log: DispatchLog): unknown {
  const report = log.report();
  if (!(error instanceof Error) || report.dispatched === 'none') return error;
  const data = (error instanceof WaymarkError ? error.data : error) as Record<string, unknown>;
  for (const [key, value] of Object.entries(report)) data[key] ??= value;
  if (error instanceof WaymarkError && ['CONNECTION_LOST', 'TIMEOUT', 'PAGE_CLOSED', 'USER_ABORTED'].includes(error.code)) data.outcome ??= 'unknown';
  return error;
}
