/**
 * Fault injection for the recovery tests (review r5 §9.1 item 3): kill this process, without any cleanup, at a named
 * point of a known attempt. Every point where a crash leaves a different set of rows has a name; the tests kill at each
 * one, resume twice and require that the second resume adds no request, attempt, verdict or seal.
 */

export const FAULT_POINTS = [
  'attempt.started',    // attempt_started is durable, nothing else of the attempt exists
  'env.restored',       // the environment holds the task's initial state (real sites: its copies are running)
  'request.sent',       // a sent row without its completed row (cost unknown)
  'request.completed',  // a completed request whose reply was not acted on
  'atomic.dispatched',  // an atomic action row before the action ran
  'tool.done',          // a tool call fully recorded
  'env.accepted',       // the environment accepted a business write and has not committed it (review r6 §5)
  'env.committed',      // the environment committed a business write the ledger has not seen end
  'env.sealed',         // the environment record is written, the lease not yet released (review r6 §5)
  'env.released',       // the lease is released (entry retired), no declaration yet (review r6 §5)
  'evidence.written',   // declaration on disk, no attempt_ended row
  'attempt.ended',      // attempt_ended durable, no attempt record
  'index.committed',    // the immutable attempt record exists, its attempt_indexed row does not (review r6 §5)
  'verdict.written',    // verdict durable (verifier process), cell not sealed
  'cell.sealed'         // cell sealed, shard seal not yet written
] as const;
export type FaultPoint = typeof FAULT_POINTS[number];

export interface CrashHook { point: FaultPoint; cell_order: number; attempt: number; occurrence?: number }

export class Faults {
  private current?: { cell_order: number; attempt: number };
  private seen = 0;

  constructor(private readonly hook?: CrashHook) {
    if (hook && !FAULT_POINTS.includes(hook.point)) throw new Error(`Unknown fault point ${hook.point}; known: ${FAULT_POINTS.join(', ')}`);
  }

  /** The attempt now running in this process (attempts are sequential per worker). */
  enter(cell_order: number, attempt: number): void { this.current = { cell_order, attempt }; this.seen = 0; }

  at(point: FaultPoint): void {
    const hook = this.hook, now = this.current;
    if (!hook || !now || hook.point !== point || hook.cell_order !== now.cell_order || hook.attempt !== now.attempt) return;
    if (++this.seen >= (hook.occurrence ?? 1)) process.kill(process.pid, 'SIGKILL');
  }
}

export const NO_FAULTS = new Faults();
