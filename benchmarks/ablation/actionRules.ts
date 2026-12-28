/**
 * The rules of the atomic action schema as data, without imports (review r6 §3): actionSchema.ts validates with them
 * and protocol.ts freezes their SHA-256 (l2.atomic_schema_sha), so a change of what a step may say changes the
 * protocol hash and a run with other rules is refused on resume.
 */

export type ActKind = 'click' | 'fill' | 'select' | 'type' | 'press' | 'hover' | 'scroll';
export type StepKind = ActKind | 'navigate' | 'wait';
export type Need = 'required' | 'optional' | 'forbidden';
export interface KindRule { target: Need; value: Need; key: Need; url: Need; ms: Need; expect: boolean }

const rule = (r: Partial<KindRule>): KindRule => ({ target: 'forbidden', value: 'forbidden', key: 'forbidden', url: 'forbidden', ms: 'forbidden', expect: true, ...r });

export const BATCH_MAX_STEPS = 25;
export const KINDS: Readonly<Record<StepKind, KindRule>> = Object.freeze({
  click: rule({ target: 'required' }),
  hover: rule({ target: 'required' }),
  fill: rule({ target: 'required', value: 'required' }),
  select: rule({ target: 'required', value: 'required' }),
  type: rule({ target: 'required', value: 'required' }),
  press: rule({ target: 'optional', key: 'required' }),
  scroll: rule({ target: 'optional' }),
  navigate: rule({ url: 'required', expect: false }),
  wait: rule({ ms: 'required', expect: false })
});
export const ACT_KINDS: readonly ActKind[] = ['click', 'fill', 'select', 'type', 'press', 'hover', 'scroll'];
export const STEP_KINDS: readonly StepKind[] = [...ACT_KINDS, 'navigate', 'wait'];
export const DIRECT_KEYS = ['role', 'name', 'text', 'selector'] as const;
export const TARGET_MODIFIERS = ['exact', 'nth'] as const;
export const EXPECT_KEYS = ['text', 'noText', 'url', 'selector', 'timeoutMs'] as const;
export const REF_PATTERN = '^e[0-9]+$';
export const LIMITS = Object.freeze({ wait_ms_max: 30_000, expect_timeout_ms_max: 30_000, nth_max: 1000 });

/** Everything above, as one object (its canonical SHA-256 is protocol l2.atomic_schema_sha). */
export const ATOMIC_SCHEMA = Object.freeze({
  kinds: KINDS, act_kinds: ACT_KINDS, step_kinds: STEP_KINDS, direct_keys: DIRECT_KEYS, target_modifiers: TARGET_MODIFIERS,
  expect_keys: EXPECT_KEYS, ref_pattern: REF_PATTERN, limits: LIMITS, batch_max: BATCH_MAX_STEPS,
  fill: 'one field per step (no fields parameter anywhere)', target: 'ref or direct keys, never both'
});
