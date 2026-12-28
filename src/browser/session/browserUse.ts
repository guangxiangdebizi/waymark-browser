import { currentActor } from '../../audit/Actor.js';
import type { SlotUse } from '../engine/slotsBusy.js';
import { leaseText, parkableTabs, tabLease } from '../hygiene/leases.js';
import type { RuntimeState } from './RuntimeState.js';

/** What a profile's external browser is used for now, for a caller that has to wait for one (#223). */
export function useOf(s: RuntimeState, profile: string): Omit<SlotUse, 'profile' | 'engine'> {
  const tabs = parkableTabs(s, profile).map(id => ({ id, idleMs: s.observedAt.idleMs(id), lease: tabLease(s, id) })).sort((a, b) => a.idleMs - b.idleMs);
  const [last] = tabs, held = tabs.find(({ lease }) => lease === 'agent_call') ?? tabs.find(({ lease }) => lease);
  if (!last) return {};
  const owner = s.tabOwnership.get(held?.id ?? last.id)?.taskId, task = owner ? s.tasks?.get(owner) : undefined, by = task ? `${task.client.label}, ${task.name}` : s.openers.get(held?.id ?? last.id)?.agent;
  return { tabs: tabs.length, idleMs: Math.round(last.idleMs), ...(held?.lease ? { doing: leaseText(held.lease) } : {}), ...(by ? { by } : {}), ...(owner && owner === currentActor()?.taskId ? { yours: true } : {}) };
}
