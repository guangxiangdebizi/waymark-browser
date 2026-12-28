import type { Page } from 'playwright-core';
import type { RiskAssessResult } from '../../core/options.js';
import type { ReadOutcomeKind } from '../../core/readTypes.js';
import { redactUrl, type AuditLog } from '../../audit/AuditLog.js';
import type { SafetyGateDeps, SiteEvidence } from '../actions/ActionSafetyGate.js';
import { DEEP_DOM_SOURCE, DEEP_TEXT_SOURCE } from '../perception/deepDom.js';
import { evalInIsolatedWorld } from '../perception/isolatedTarget.js';

interface RiskState {
  readonly audit: AuditLog;
  readonly lastNavStatus: ReadonlyMap<number, number>;
  challengeOpen(pageId: number): boolean;
  profileOf(pageId: number): Promise<string>;
}
interface Cadence { recordOutcome?(input: { profile: string; outcome: ReadOutcomeKind }): void | Promise<void> }

/**
 * A page that is a block or a check says so in a few words; one that only talks about them has more to say. The same
 * length decides in the challenge detector (docs/architecture.md 4.1).
 */
const NOTICE_CHARS = 1000;
const NOTICE_TEXT = `(() => { ${DEEP_DOM_SOURCE} ${DEEP_TEXT_SOURCE}
  const text = document.body ? deepText(document.body).replace(/\\s+/g, ' ').trim() : '';
  return text.length <= ${NOTICE_CHARS} ? text : '';
})()`;

/** What the risk discriminator is told of a page, and what follows when it says that the site is pushing back (#102). */
export function siteRiskDeps(s: RiskState, cadence: () => Cadence | undefined): Pick<SafetyGateDeps, 'siteEvidence' | 'onSiteRiskHalt'> {
  const reported = new Map<number, string>();
  return {
    siteEvidence: async (page: Page, pageId: number): Promise<SiteEvidence> => {
      const { result: text } = await evalInIsolatedWorld<string>(page, undefined, NOTICE_TEXT);
      const httpStatus = s.lastNavStatus.get(pageId);
      return { ...(text ? { text } : {}), ...(httpStatus === undefined ? {} : { httpStatus }), ...(s.challengeOpen(pageId) ? { challengeKind: 'open' } : {}) };
    },
    onSiteRiskHalt: (pageId: number, risk: RiskAssessResult, url: string) => {
      // One entry and one step back in pace per page and state: a fill of ten fields is not ten warnings.
      const key = `${risk.state} ${url}`;
      if (reported.get(pageId) === key) return;
      reported.set(pageId, key);
      s.audit.record({ pageId, action: 'safety.site_risk', status: 'warning', detail: { url: redactUrl(url), state: risk.state, confidence: risk.confidence, signals: risk.signals } });
      void s.profileOf(pageId).then(profile => cadence()?.recordOutcome?.({ profile, outcome: 'challenge' })).catch(() => undefined);
    }
  };
}
