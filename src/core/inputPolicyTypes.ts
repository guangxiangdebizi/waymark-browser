import type { ResolvedTargetFacts, SafetyManifest } from './safetyTypes.js';

/**
 * How careful the input of an action has to be (#101). The tier comes from what kind of page it is and what is at
 * stake there, never from a list of sites.
 * local_fixture: this machine's own pages. standard_web: every other page. high_risk: a sign-in, a payment, or a site
 * that has begun to doubt the visitor.
 */
export const INPUT_TIERS = ['local_fixture', 'standard_web', 'high_risk'] as const;
export type InputTier = typeof INPUT_TIERS[number];

/**
 * brisk: straight to the point, no reaction times, text at once. human: the pointer, keyboard and pacing the owner set.
 * careful: the same, and every action gets the pause a person makes before a step that counts.
 */
export type InputPace = 'brisk' | 'human' | 'careful';

/** The owner's word on one origin, e.g. {"origin": "http://127.0.0.1:5000", "tier": "standard_web"}, or on "*" for all. */
export interface InputRule { origin: string; tier: InputTier }

export interface InputSignals {
  url: string;
  rules?: readonly InputRule[];
  target?: Pick<ResolvedTargetFacts, 'inputType' | 'autocomplete' | 'formHasSensitiveField' | 'protectedLogin'>;
  /** Signals of the safety policy, e.g. struct:payment_host. */
  safety?: readonly string[];
  /** A challenge is open on the tab. */
  challengeOpen?: boolean;
  /** The profile's reading speed as session.cadence has it: below 1 after a challenge or a login wall. */
  speedFactor?: number;
}
export interface InputPlan { tier: InputTier; pace: InputPace; reason: string }

/** The policy.input slot. */
export interface InputPolicy {
  readonly manifest: SafetyManifest;
  planInput(signals: InputSignals): InputPlan;
  invoke(signals: InputSignals): Promise<InputPlan>;
}
