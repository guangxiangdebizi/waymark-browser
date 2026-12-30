import type { DispatchReport } from '../../core/deadline.js';
import type { WaymarkError } from '../../errors.js';
import type { ExpectReport } from '../Expect.js';

/** The reply to an act whose input is out and whose page says nothing more (#284). Whether it took effect cannot be told from here. */
export function unanswered({ message, data: { waitingFor, silentMs } }: WaymarkError, report: DispatchReport, expect?: Pick<ExpectReport, 'waitedMs' | 'context'>) {
  return {
    outcome: 'unknown' as const,
    outcomeNote: `The input was sent, and what became of it is not known yet. ${message} ${waitingFor ? 'Wait for the page, or open another address, which works at once, and look there' : 'Look at the page'} before you repeat it.`,
    ...report, ...(waitingFor ? { waitingFor } : { silentMs }),
    ...(expect ? { expect: { passed: false, ...expect, checks: [{ kind: 'page', passed: false }] } } : {})
  };
}

/** The page said nothing before all of the input was out, or has crashed. */
export function notSent(error: WaymarkError, report: DispatchReport): WaymarkError {
  error.message = `${error.message} ${report.dispatched === 'none' ? `Nothing was sent.${error.data.waitingFor ? ' Wait for the page, or open another address, which works at once.' : ''}` : `${report.dispatched === 'part' ? 'Part of the input' : 'The input'} was sent before that: look at the page before you repeat it.`}`;
  Object.assign(error.data, report);
  return error;
}
