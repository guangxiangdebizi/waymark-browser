import type { Page } from 'playwright-core';
import type { SessionCadence } from '../../capabilities/providers/SessionCadence.js';
import type { InputPlan, InputPolicy } from '../../core/inputPolicyTypes.js';
import type { ActionSafetyAssessment, ResolvedTargetFacts } from '../../core/safetyTypes.js';
import type { RuntimeState } from '../session/RuntimeState.js';

/** Ask the policy.input slot. A provider that fails leaves the input as careful as it is on an ordinary site. */
export async function planInput(s: RuntimeState, page: Page, pageId: number, seen: { facts?: ResolvedTargetFacts; assessment?: ActionSafetyAssessment } = {}): Promise<InputPlan> {
  const { capabilities } = s.config, { facts, assessment } = seen;
  try {
    const cadence = s.capabilities.get(capabilities.sessionCadence ?? 'session.cadence.adaptive') as unknown as SessionCadence;
    // A control in a frame from elsewhere is that site's, also on a page of this machine.
    return (s.capabilities.get(capabilities.policyInput ?? 'policy.input.structural') as unknown as InputPolicy).planInput({
      url: facts?.frameUrl || page.url(), rules: s.config.browser.inputRules, target: facts, safety: assessment?.signals,
      challengeOpen: s.challengeOpen(pageId), speedFactor: cadence.profileState?.(await s.profileOf(pageId))?.speedFactor
    });
  } catch { return { tier: 'standard_web', pace: 'human', reason: 'the input policy did not answer' }; }
}
