import type { TaskSpec } from '../types.js';
import type { EnvironmentLease, InitialWitness, SeedMapping, TaskAdapter } from './types.js';

/**
 * WebArena adapter (TaskAdapter shape): still a stub. The offline half of work package 2b lives in ../webarena/
 * (pinned list, compile per lease, SitePool with a Docker-backed pool, official evaluator port, dual-track judging);
 * wiring it into this interface needs the environment layer of review r6 §5.1 (login, witness, settle) on the Docker
 * machine. Planned shape:
 * - tasks() from the official config files (812 tasks); task ids as in WebArena; intent text verbatim.
 * - lease(): one exclusive site copy per attempt; restore() resets its containers from their snapshot and logs the
 *   profile in; witness() fingerprints the restored state; settle()/seal() collect what the official evaluator needs
 *   (final URL, answer, and for program_html checks the DOM/DB queries it defines) as evidence; the official evaluator
 *   then runs inside the verifier process, never the executor.
 */
export class WebArenaAdapter implements TaskAdapter {
  readonly benchmark = 'webarena';
  readonly release = 'TODO';
  readonly quarantined = null;
  private fail(): never { throw new Error('WebArena adapter is work package 2b (#146); not implemented.'); }
  tasks(): TaskSpec[] { return this.fail(); }
  task(_id: string): TaskSpec { return this.fail(); }
  seedMapping(_taskId: string, _position: number): SeedMapping { return this.fail(); }
  witnessOf(_taskId: string, _position: number): InitialWitness { return this.fail(); }
  start(): Promise<void> { return this.fail(); }
  stop(): Promise<void> { return Promise.resolve(); }
  lease(): Promise<EnvironmentLease> { return this.fail(); }
}
