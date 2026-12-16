import type { CapabilityProvider } from './CapabilityRegistry.js';

/** The swappable steps of the automation layer: v0.15 discriminator/policy slots (#7), v0.16 reading cadence (#13). */
export const CAPABILITY_SLOTS = [
  'pointer', 'keyboard', 'pacing', 'idle', 'ocr', 'clipboard',
  'discriminator.content', 'discriminator.risk', 'policy.browser', 'session.cadence'
] as const;
export type CapabilitySlot = typeof CAPABILITY_SLOTS[number];

/** Slot membership is decided by shape, so plugins need no registration flag. */
export function fitsSlot(slot: CapabilitySlot, provider: CapabilityProvider<any, any>): boolean {
  const value = provider as unknown as Record<string, unknown>;
  if (slot === 'pointer') return typeof value.move === 'function' && typeof value.invoke === 'function';
  if (slot === 'pacing') return typeof value.delay === 'function';
  if (slot === 'idle') return typeof value.plan === 'function';
  if (slot === 'keyboard') return provider.manifest.kind === 'action' && typeof value.type === 'function';
  if (slot === 'clipboard') return typeof value.read === 'function' && typeof value.write === 'function' && typeof value.invoke === 'function';
  if (slot === 'discriminator.content') return provider.manifest.kind === 'discriminator' && typeof value.scoreContent === 'function';
  if (slot === 'discriminator.risk') return provider.manifest.kind === 'discriminator' && typeof value.assessRisk === 'function';
  if (slot === 'policy.browser') return provider.manifest.kind === 'policy' && typeof value.planSteps === 'function';
  if (slot === 'session.cadence') return provider.manifest.kind === 'policy' && typeof value.planCadence === 'function';
  return provider.manifest.kind === 'challenge' && typeof value.invoke === 'function';
}
