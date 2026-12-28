import type { Owner } from '../adapters/types.js';
import { compileWebArena, publicIssue, type DependencyRow, type PrivateEvalTask } from './compile.js';
import type { RawTask } from './rawManifest.js';
import { webarenaSeed, type SiteLease, type SitePool } from './sitePool.js';

/**
 * The controlled preparation step of one WebArena attempt (review r6 §5.1, §6.3). Question: what exactly goes to the
 * executor and what to the verifier? Invariants: placeholders are resolved against this lease's own endpoints (each
 * lease has its own ports, so the compile runs per lease; task semantics are hashed before resolution, so they are the
 * same for every lease); the executor gets the public issue only (task text, start address, allowed origins, a page
 * handle); the evaluator material (eval spec, reference answers, login state path, template) goes to the verifier
 * sink; a task whose sites are not all deployed is refused before anything is created; a seed position other than 0
 * does not exist for WebArena.
 */

export interface PreparedAttempt {
  lease: SiteLease;
  issue: { intent: string; startUrl: string; allowedOrigins: string[]; page_handle: string };
  dependency: DependencyRow;
}

export async function prepareWebArenaAttempt(input: {
  pool: SitePool; rawBytes: Buffer; task: RawTask; owner: Owner; revision: string; order: number; pageHandle: string;
  /** Receives the evaluator material; only the verifier side may read what it stores. */
  toVerifier: (evalTask: PrivateEvalTask) => void;
}): Promise<PreparedAttempt> {
  const id = String(input.task.task_id);
  const seed = webarenaSeed(id, 0, input.order);
  const lease = await input.pool.acquire(input.owner, input.task.sites, input.revision, seed);
  try {
    const compiled = compileWebArena(input.rawBytes, lease.endpoints(), { select: t => t.task_id === input.task.task_id });
    const dependency = compiled.dependencies.find(d => d.task_id === id)!;
    if (dependency.status !== 'ready') throw new Error(`task ${id} is not runnable here: ${dependency.reasons.join('; ')}`);
    const [pub] = compiled.public, [evalTask] = compiled.privateEval;
    input.toVerifier(evalTask);
    return { lease, issue: publicIssue(pub, input.pageHandle), dependency };
  } catch (err) {
    await lease.release();
    throw err;
  }
}
