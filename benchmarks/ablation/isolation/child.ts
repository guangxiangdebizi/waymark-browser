import { armById } from '../arms.js';
import { LibraryView, type ScriptEntry } from '../library.js';
import { Deadline } from '../stepRunner.js';
import type { FrameChannel } from './frames.js';
import { RemoteLedger, RemoteMeter, remoteProvider, type Forwarder } from './remote.js';

/** What the executor child holds for one attempt: the channel, the public issue, its loopback forwarder. */

export interface Issue {
  attempt_id: string; task_id: string; intent: string; start_path: string; entry_prefix: string; arm: string; backend: string;
  limits: { maxTurns: number; maxToolCalls: number; maxMicroActions: number; timeBudgetMs: number };
  wait_policy: { settle_ms: number; pacing: 'zero'; typing_tier: string };
  library: Array<{ name: string; description: string; steps: unknown }>;
}

export interface ExecutorContext { channel: FrameChannel; issue: Issue; forwarder: Forwarder }

/** Reports ready (setup done) and returns the attempt clock the coordinator started (its remaining budget). */
export async function ready(channel: FrameChannel, setupMs: number, witness: Record<string, unknown> | null): Promise<Deadline> {
  const ack = await channel.request({ type: 'attempt.ready', setup_ms: Math.round(setupMs), browser_witness: witness });
  if (ack.type !== 'ack' || typeof ack.deadline_ms !== 'number') throw new Error('the coordinator did not start the attempt clock');
  return new Deadline(ack.deadline_ms);
}

/** The replay library as issued: names, descriptions and steps for this arm, nothing about outcomes. */
export function libraryOf(issue: Issue): LibraryView {
  const entries = issue.library.map(e => ({ name: e.name, task_id: '', description: e.description, steps: e.steps as ScriptEntry['steps'], captured_from: { run: 'issued', cell: '', attempt_id: '', verdict_id: '' } }));
  return new LibraryView(entries.length ? { path: 'issued', sha256: 'issued', file: { schema: 'wm-ablation-library/1', frozen_at: '', entries } } : undefined);
}

/** The parts of runAgent's dependencies that go through the coordinator (model, ledger) or come from the issue. */
export function remoteAgentDeps(x: ExecutorContext) {
  return {
    arm: armById(x.issue.arm), provider: remoteProvider(), meter: new RemoteMeter(x.channel).asMeter(), ledger: new RemoteLedger(x.channel).asLedger(), library: libraryOf(x.issue),
    limits: x.issue.limits, retry: { maxRetries: 0, backoffMs: [0] }, sampling: {}, attempt: { attempt_id: x.issue.attempt_id, cell: '' }
  };
}
