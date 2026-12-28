import type { Share } from './metrics.js';

/** What a release may not get worse at: pages that only ask for a one-time code and are held up as a challenge. */
export interface Baseline { seed: string; templates: number; measured: { version: string; commit: string }; otpMisLock: { hits: number; n: number }; otpFlowBlocked: { hits: number; n: number } }

export interface GateInput { seed: string; templates: number; otpMisLock: Share; otpFlowBlocked: Share }
/** Why the gate is shut, or nothing. The set is the same for the same seed, so one page more is already a change. */
export function gate(now: GateInput, baseline: Baseline): string[] {
  if (now.seed !== baseline.seed || now.templates !== baseline.templates) return [`The baseline is for seed ${baseline.seed} and ${baseline.templates} templates, and this run was with ${now.seed} and ${now.templates}. Run it with those, or write a new baseline.`];
  return (['otpMisLock', 'otpFlowBlocked'] as const).filter(name => now[name].hits > baseline[name].hits)
    .map(name => `${name === 'otpMisLock' ? 'One-time-code pages taken for a challenge' : 'One-time codes that did not reach the site'}: ${now[name].hits} of ${now[name].n}, and ${baseline[name].hits} of ${baseline[name].n} at ${baseline.measured.version} (${baseline.measured.commit}).`);
}
