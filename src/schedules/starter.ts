import { basename } from 'node:path';
import { agentLabel, type Actor } from '../audit/Actor.js';
import type { Cause } from './chain.js';

/**
 * Who set a run off, or ended it (Z6). `clock`: its time came. `catch-up`: its time had passed while nobody looked, because
 * Waymark was off, paused or asleep. `person`, `agent`: by hand, also while the schedule is paused. `trigger`: a program
 * that did not say whose it is, such as a timer of the computer or a script with a token. `after`: the run of another
 * schedule had ended. `files`: files had come into its folder.
 */
export interface Starter {
  by: 'clock' | 'catch-up' | 'person' | 'agent' | 'trigger' | 'after' | 'files';
  /** Of an agent, of the token a program used, of the other schedule, or of the first of the files. */
  name?: string;
  /** The other schedule and its run. */
  schedule?: string; run?: string;
  /** How many files. */
  count?: number;
  via?: 'console' | 'cli' | 'mcp' | 'api';
  /** The task of the agent, where its other steps are. */
  task?: string;
}

export const CLOCK: Starter = { by: 'clock' };
/** Of a run that no clock set off. */
export const startedByCause = ({ follows, arrived = [] }: Cause): Starter => follows ? { by: 'after', ...follows } : { by: 'files', name: arrived[0] === undefined ? undefined : basename(arrived[0]), count: arrived.length };
/** Nobody did it; it is what the schedule says. */
export const isBySchedule = ({ by }: Starter): boolean => ['clock', 'catch-up', 'after', 'files'].includes(by);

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
