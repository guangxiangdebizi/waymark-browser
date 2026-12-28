import type { ArmId } from './types.js';

/**
 * One switch per mechanism. An arm is data: the agent loop, the tool catalogue and the scripted provider read these
 * flags and never branch on the arm id.
 */
export interface ArmSpec {
  id: ArmId;
  observation: 'full-ax' | 'compact';
  /** snapshot { since: 'last' } */
  delta: boolean;
  /** read { ifNoneMatch: 'last' } */
  conditionalRead: boolean;
  /** act by role/name/selector/text without a snapshot */
  directTarget: boolean;
  /** the batch tool */
  batch: boolean;
  /** post-condition (expect) inside the step */
  inlineExpect: boolean;
  /** frozen script library lookup + guarded replay */
  replay: boolean;
  description: string;
}

const base = { delta: false, conditionalRead: false, directTarget: false, batch: false, inlineExpect: false, replay: false } as const;

export const ARMS: readonly ArmSpec[] = Object.freeze([
  { ...base, id: 'R', observation: 'full-ax', description: 'Full cleaned accessibility tree, single actions.' },
  { ...base, id: 'L0', observation: 'compact', description: 'Compact snapshot whenever the model asks for one (always full, no delta; nothing re-captures on its own), single actions.' },
  { ...base, id: 'L1d', observation: 'compact', delta: true, description: 'L0 + delta snapshots only.' },
  { ...base, id: 'L1c', observation: 'compact', conditionalRead: true, description: 'L0 + conditional read only.' },
  { ...base, id: 'L1', observation: 'compact', delta: true, conditionalRead: true, description: 'L0 + delta snapshots + conditional read.' },
  { ...base, id: 'D', observation: 'compact', delta: true, conditionalRead: true, directTarget: true, description: 'L1 + snapshot-free direct targeting, single actions.' },
  { ...base, id: 'L2s', observation: 'compact', delta: true, conditionalRead: true, directTarget: true, inlineExpect: true, description: 'D + inline expect, step by step (separates batch from expect).' },
  { ...base, id: 'L2', observation: 'compact', delta: true, conditionalRead: true, directTarget: true, batch: true, inlineExpect: true, description: 'D + batch + inline expect.' },
  { ...base, id: 'L3', observation: 'compact', delta: true, conditionalRead: true, directTarget: true, batch: true, inlineExpect: true, replay: true, description: 'L2 + guarded replay from a library frozen before the run.' }
] satisfies ArmSpec[]);

const MECHANISMS = ['delta', 'conditionalRead', 'directTarget', 'batch', 'inlineExpect', 'replay'] as const;

/** Rules a single arm must satisfy; each names why the combination cannot be measured faithfully. */
const RULES: Array<{ id: string; broken: (arm: ArmSpec) => boolean; why: string }> = [
  { id: 'replay-needs-batch', broken: arm => arm.replay && !arm.batch, why: 'replay runs a frozen script through the batch executor' },
  { id: 'replay-needs-expect', broken: arm => arm.replay && !arm.inlineExpect, why: 'a replay is guarded by the inline post-conditions of its steps' },
  { id: 'delta-needs-compact', broken: arm => arm.delta && arm.observation !== 'compact', why: 'the runtime computes deltas over the compact snapshot only' }
];

export function armViolations(arm: ArmSpec): string[] {
  return RULES.filter(rule => rule.broken(arm)).map(rule => `${arm.id}: ${rule.id} (${rule.why})`);
}

/** Validates a registry: legal arms, unique ids, no two arms with the same mechanism flags. */
export function validateArms(arms: readonly ArmSpec[]): string[] {
  const problems = arms.flatMap(armViolations);
  const ids = new Set<string>(), shapes = new Map<string, string>();
  for (const arm of arms) {
    if (ids.has(arm.id)) problems.push(`${arm.id}: duplicate arm id`);
    ids.add(arm.id);
    const shape = [arm.observation, ...MECHANISMS.map(m => arm[m] ? 1 : 0)].join('');
    const twin = shapes.get(shape);
    if (twin) problems.push(`${arm.id}: same mechanisms as ${twin}`);
    shapes.set(shape, arm.id);
  }
  return problems;
}

export function armById(id: string): ArmSpec {
  const arm = ARMS.find(item => item.id === id);
  if (!arm) throw new Error(`Unknown arm "${id}". Known arms: ${ARMS.map(item => item.id).join(', ')}`);
  return arm;
}

/** The mechanism flags only, in a stable order (recorded in the manifest next to the tool hash). */
export function armFlags(arm: ArmSpec): Record<string, string | boolean> {
  return { observation: arm.observation, ...Object.fromEntries(MECHANISMS.map(m => [m, arm[m]])) };
}

const problems = validateArms(ARMS);
if (problems.length) throw new Error(`Arm registry is invalid: ${problems.join('; ')}`);
