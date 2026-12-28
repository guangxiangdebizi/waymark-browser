import type { TaskSpec } from '../types.js';
import type { EnvironmentLease, InitialWitness, SeedMapping, TaskAdapter } from './types.js';

/**
 * WorkArena adapter (TaskAdapter shape): still a stub. The offline half of work package 2b lives in ../workarena/
 * (exported L1 curriculum, table-only seed mapping, bridge contract and episode lifecycle); the Python bridge needs an
 * authorised instance. Planned shape: tasks from the WorkArena task registry with
 * their seeds (seedMapping maps seed_position to them), lease()/restore() through the task's own setup on a dedicated
 * ServiceNow instance, seal() as the records the task's validator reads; the validator runs in the verifier process.
 */
export class WorkArenaAdapter implements TaskAdapter {
  readonly benchmark = 'workarena';
  readonly release = 'TODO';
  readonly quarantined = null;
  private fail(): never { throw new Error('WorkArena adapter is work package 2b (#146); not implemented.'); }
  tasks(): TaskSpec[] { return this.fail(); }
  task(_id: string): TaskSpec { return this.fail(); }
  seedMapping(_taskId: string, _position: number): SeedMapping { return this.fail(); }
  witnessOf(_taskId: string, _position: number): InitialWitness { return this.fail(); }
  start(): Promise<void> { return this.fail(); }
  stop(): Promise<void> { return Promise.resolve(); }
  lease(): Promise<EnvironmentLease> { return this.fail(); }
}
