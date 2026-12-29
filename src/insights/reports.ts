import { KNOWN_AGENTS } from '../audit/Actor.js';
import type { AuditEvent, AuditLog } from '../audit/AuditLog.js';
import { eventsOf, type LedgerCut } from '../audit/ledgerRead.js';
import { computeInsights, onlyBuiltIn, serializeReport, type InsightOptions } from './Insights.js';
import { buildProvenance, sessionDetail } from './Provenance.js';

/** What is worked out from a stretch of the ledger. */
const REPORTS = {
  insights: (events: AuditEvent[], options: InsightOptions) => serializeReport(computeInsights(events, options)),
  /** The same without the lists that only a page shows. */
  stats: (events: AuditEvent[], options: InsightOptions) => {
    const { range, metrics, agents, tools, failures, recommendations, assumptions } = computeInsights(events, options);
    return { range, metrics, agents, tools, failures: failures.byCategory, recommendations, assumptions };
  },
  agents: (events: AuditEvent[], options: Parameters<typeof buildProvenance>[1]) => ({ ...buildProvenance(events, options), known: KNOWN_AGENTS.map(({ id, label }) => ({ id, label })) }),
  session: sessionDetail
};
type Reports = typeof REPORTS;
type Asked<Name extends keyof Reports> = Parameters<Reports[Name]> extends [AuditEvent[], ...infer Rest] ? Rest : never;

/** A shorter stretch is counted sooner than a thread has started. */
const SHORT_BYTES = 2 * 1024 * 1024;

const worked = (events: AuditEvent[], name: keyof Reports, asked: unknown[]): string | undefined =>
  JSON.stringify((REPORTS[name] as (events: AuditEvent[], ...asked: unknown[]) => unknown)(events, ...asked));

/** For the thread. */
export const workedFrom = (cut: LedgerCut, name: keyof Reports, asked: unknown[]): string | undefined => worked(eventsOf(cut), name, asked);

let last: Promise<unknown> = Promise.resolve();

/**
 * A report as JSON; undefined when there is nothing to report on. Weeks of the ledger take seconds to read and count, and
 * one thread answers every request, so another one does that. One report at a time: each holds its entries in memory.
 */
export async function report<Name extends keyof Reports>(audit: AuditLog, name: Name, since: string, ...asked: Asked<Name>): Promise<string | undefined> {
  if (audit.bytesSince(since) <= SHORT_BYTES || !onlyBuiltIn()) return worked(await audit.read(since), name, asked);
  const mine = last.then(() => audit.aside<typeof workedFrom>(import.meta.url, 'workedFrom', since, name, asked));
  last = mine.catch(() => undefined);
  return await mine;
}
