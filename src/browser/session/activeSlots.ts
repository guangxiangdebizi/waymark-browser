import type { AppConfig } from '../../types.js';
import type { CapabilityProvider, CapabilityRegistry } from '../../capabilities/CapabilityRegistry.js';
import { CAPABILITY_SLOTS, fitsSlot, type CapabilitySlot } from '../../capabilities/slots.js';
import type { RuntimeState } from './RuntimeState.js';

type SlotRow = {
  /** Where the settings keep the chosen provider. */
  key: keyof AppConfig['capabilities'];
  /** The provider that ships with Waymark: in use when the settings name none, and when a plaza provider fails (#126). */
  builtin: string;
  /** Set when the runtime holds the provider itself instead of looking it up at each use. */
  held?: 'actor' | 'keyboard' | 'pacing' | 'idle' | 'clipboard';
};

/** One row per slot: a new slot needs no code anywhere else in the runtime. */
const ROWS: Record<CapabilitySlot, SlotRow> = {
  pointer: { key: 'pointer', builtin: 'action.pointer.bezier', held: 'actor' },
  scroll: { key: 'scroll', builtin: 'action.scroll.incremental' },
  keyboard: { key: 'keyboard', builtin: 'action.keyboard.human', held: 'keyboard' },
  pacing: { key: 'pacing', builtin: 'action.pacing.human', held: 'pacing' },
  idle: { key: 'idle', builtin: 'idle.adaptive', held: 'idle' },
  ocr: { key: 'challengeOcr', builtin: 'challenge.ocr.ddddocr' },
  clipboard: { key: 'clipboard', builtin: 'action.clipboard.virtual', held: 'clipboard' },
  'discriminator.content': { key: 'discriminatorContent', builtin: 'discriminator.content.heuristic' },
  'discriminator.risk': { key: 'discriminatorRisk', builtin: 'discriminator.risk.heuristic' },
  'policy.browser': { key: 'policyBrowser', builtin: 'policy.browser.declarative' },
  'policy.safety': { key: 'policySafety', builtin: 'policy.safety.structured' },
  'session.cadence': { key: 'sessionCadence', builtin: 'session.cadence.adaptive' },
  notifier: { key: 'notifier', builtin: 'notifier.webhook' },
  'policy.input': { key: 'policyInput', builtin: 'policy.input.structural' },
  'sync.storage': { key: 'syncStorage', builtin: 'sync.storage.folder' }
};

export function activeSlotId(s: RuntimeState, slot: CapabilitySlot): string {
  const { key, builtin } = ROWS[slot];
  return (s.config.capabilities[key] as string | undefined) ?? builtin;
}

export const builtinOf = (slot: CapabilitySlot): string => ROWS[slot].builtin;
/** The name under `capabilities` in the settings. */
export const settingOf = (slot: CapabilitySlot): string => ROWS[slot].key;

export type SlotReport = Record<CapabilitySlot, { active: string; providers: Array<{ id: string; version: string; description: string; runtime: string }> }>;

export function slotReport(s: RuntimeState): SlotReport {
  return Object.fromEntries(CAPABILITY_SLOTS.map(slot => [slot, {
    active: activeSlotId(s, slot),
    providers: s.capabilities.list().filter(item => fitsSlot(slot, s.capabilities.get(item.id)))
      .map(({ id, version, description, runtime }) => ({ id, version, description, runtime }))
  }])) as SlotReport;
}

/** The provider with this id, or a refusal: there is none, or it is for something else. */
export function providerFor(s: { capabilities: CapabilityRegistry }, slot: CapabilitySlot, id: string): CapabilityProvider<unknown, unknown> {
  const provider = s.capabilities.get(id);
  if (!fitsSlot(slot, provider)) throw new Error(`${id} cannot fill the ${slot} slot`);
  return provider;
}

export function fillSlot(s: RuntimeState, slot: CapabilitySlot, id: string): void {
  if (activeSlotId(s, slot) === id) return;
  const provider = providerFor(s, slot, id);
  const { key, held } = ROWS[slot];
  if (held) (s as unknown as Record<string, unknown>)[held] = provider;
  (s.config.capabilities as unknown as Record<string, unknown>)[key] = id;
  s.audit.record({ action: `settings.${slot}`, status: 'info', detail: { provider: id } });
}
