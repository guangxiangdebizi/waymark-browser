import { agentLabel, type Actor } from '../audit/Actor.js';

/**
 * Who set a run off, or ended it (Z6). `clock`: its time came. `catch-up`: its time had passed while nobody looked, because
 * Waymark was off, paused or asleep. `person`, `agent`: by hand, also while the schedule is paused. `trigger`: a program
 * that did not say whose it is, such as a timer of the computer or a script with a token.
 */
export interface Starter {
  by: 'clock' | 'catch-up' | 'person' | 'agent' | 'trigger';
  /** Of an agent, or of the token a program used. */
  name?: string;
  via?: 'console' | 'cli' | 'mcp' | 'api';
  /** The task of the agent, where its other steps are. */
  task?: string;
}

export const CLOCK: Starter = { by: 'clock' };

const viaOf = ({ transport }: Actor): Starter['via'] => transport === 'cockpit' ? 'console' : transport === 'cli' ? 'cli' : transport.startsWith('mcp') ? 'mcp' : 'api';

/** The caller as the record of a run names it. It is only as sure as what the caller said of itself (audit/Actor.ts). */
export function starterOf(actor: Actor | undefined): Starter {
  if (!actor) return { by: 'trigger', via: 'api' };
  const via = viaOf(actor);
  if (actor.source === 'local-ui' || actor.source === 'tty' || actor.agent === 'human') return { by: 'person', via };
  const named = !['unknown', 'waymark', 'waymark-cli'].includes(actor.agent);
  if (named) return { by: 'agent', name: agentLabel(actor.agent), via, ...(actor.taskId ? { task: actor.taskId } : {}) };
  const token = actor.auth?.name ?? actor.auth?.tokenId;
  return { by: 'trigger', via, ...(token ? { name: token } : {}), ...(actor.taskId ? { task: actor.taskId } : {}) };
}
