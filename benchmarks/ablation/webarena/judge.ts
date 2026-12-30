import type { BusinessOutcome, ProtocolOutcome, VerdictCheck } from '../types.js';
import type { LiveHelpers } from './helpers.js';
import type { RawEval } from './rawManifest.js';
import { LAST_ACTION_MAPPING_VERSION, scoreOfficial, type ComponentScore, type ComponentStatus, type OfficialPage, type OfficialTrajectory, type Tokenizer } from './official.js';

/**
 * Dual-track judging shell for WebArena (review r6 §6.3 W3; decision 4). Question: did the attempt reach the business
 * end state, and, separately, what does the official evaluator say? Invariants:
 * - The business judgement is primary and independent: it is computed first, from the environment's own evidence
 *   (initial and end state, write receipts, answer), and never sees the official score.
 * - The official score is its own column, computed after the business evidence was taken, on a frozen copy of the end
 *   state (the official HTML evaluator navigates and runs page scripts; it must not touch the attempt's live copy).
 *   A replica that is not a frozen copy of this attempt's sealed end state gives `unavailable`, never a score.
 * - The frozen copy has its own address (every lease has its own port): the eval spec must be compiled for the copy's
 *   endpoints (compileWebArena with the copy's endpoints; task semantics are the same), and the termination URL is
 *   mapped from the live origin to the copy's through `origin_map`. An eval spec that still names a live origin is
 *   refused (`unavailable`): it would make the evaluator navigate the attempt's own copy.
 * - Disagreements are kept as they are (business vs protocol, business vs official); nothing overrides anything.
 */

export interface BusinessJudgement {
  business: BusinessOutcome;
  checks: VerdictCheck[];
  reason: string;
  rule_version: string;
}

/** A copy of the attempt's end state made for the official evaluator (never the attempt's own live copy). */
export interface FrozenReplica {
  kind: 'frozen_copy';
  replica_id: string;
  /** The lease whose sealed end state was copied, and the digest of that state as the environment sealed it. */
  source_lease_id: string;
  state_sha256: string;
  page: OfficialPage;
  /** Live origin of the attempt -> origin of this copy, for every site of the task. */
  origin_map: Record<string, string>;
}

export interface AttemptFacts {
  lease_id: string;
  /** Replica ids the attempt itself ran on (the official evaluator may not use them). */
  live_replica_ids: string[];
  final_state_sha256: string;
  done_status: string | null;
  answer: string | null;
  /** The page URL at action cutoff. */
  final_url: string;
}

export interface DualTrackVerdict {
  business: BusinessOutcome;
  business_checks: VerdictCheck[];
  business_reason: string;
  business_rule_version: string;
  protocol: ProtocolOutcome;
  strict_success: boolean;
  official: number | null;
  official_status: ComponentStatus;
  official_components: ComponentScore[];
  official_notes: string[];
  /** The official evaluation stopped on a page failure (navigation, content, tokenizer process): not a 0 (review r8 §3.1). */
  official_infrastructure: boolean;
  /** The harness's own termination and the mapping to the official last action, kept as they were (review r8 §3.1). */
  official_termination: OfficialTrajectory['termination'] | null;
  /** Business and protocol disagree (decision 4). */
  conflict: string | null;
  /** Business and the official score disagree; recorded, never resolved here. */
  official_disagreement: string | null;
}

function replicaProblem(attempt: AttemptFacts, replica: FrozenReplica | null): string | null {
  if (!replica) return 'no frozen copy of the end state was made';
  if (replica.kind !== 'frozen_copy') return 'the replica is not a frozen copy';
  if (attempt.live_replica_ids.includes(replica.replica_id)) return 'the replica is the attempt\'s own live copy';
  if (replica.source_lease_id !== attempt.lease_id) return `the replica was copied from lease ${replica.source_lease_id}, not ${attempt.lease_id}`;
  if (replica.state_sha256 !== attempt.final_state_sha256) return 'the replica\'s state is not the sealed end state of this attempt';
  return null;
}

/** The termination URL on the frozen copy: the live origin replaced by the copy's. */
export function mapToReplica(url: string, originMap: Record<string, string>): string {
  for (const [live, copy] of Object.entries(originMap)) if (url === live || url.startsWith(`${live}/`) || url.startsWith(`${live}?`)) return copy + url.slice(live.length);
  return url;
}

export async function judgeDualTrack(attempt: AttemptFacts, businessJudge: () => BusinessJudgement, official: { eval: RawEval; replica: FrozenReplica | null; tokenizer?: Tokenizer; helpers?: LiveHelpers; last_page?: 'live' | 'rebuilt' } | null): Promise<DualTrackVerdict> {
  const b = businessJudge();
  const protocol: ProtocolOutcome = attempt.done_status === 'completed' ? 'completed' : 'not_completed';
  const verdict: DualTrackVerdict = {
    business: b.business, business_checks: b.checks, business_reason: b.reason, business_rule_version: b.rule_version,
    protocol, strict_success: b.business === 'success' && protocol === 'completed',
    official: null, official_status: 'unavailable', official_components: [], official_notes: [], official_infrastructure: false, official_termination: null,
    conflict: b.business !== 'not_judgeable' && (b.business === 'success') !== (protocol === 'completed') ? `business ${b.business}, protocol ${protocol}` : null,
    official_disagreement: null
  };
  if (!official) { verdict.official_notes.push('no official evaluator for this task'); return verdict; }
  const problem = replicaProblem(attempt, official.replica);
  if (problem) { verdict.official_notes.push(problem); return verdict; }
  const live = Object.entries(official.replica!.origin_map).filter(([from, to]) => from !== to).map(([from]) => from);
  const evalText = JSON.stringify(official.eval);
  if (live.some(origin => evalText.includes(origin))) { verdict.official_notes.push('the eval spec names the attempt\'s live origin: compile it for the frozen copy\'s endpoints'); return verdict; }
  const finalUrl = mapToReplica(attempt.final_url, official.replica!.origin_map);
  if (finalUrl !== attempt.final_url) verdict.official_notes.push('termination URL mapped from the live copy to the frozen copy');
  const adaptation = protocol === 'completed' ? [] : ['no completed done: the last action is taken as a stop with an empty answer (the official loop would put its own early-stop text there)'];
  const termination = { done_status: attempt.done_status, raw_answer: attempt.answer, mapping: LAST_ACTION_MAPPING_VERSION };
  const score = await scoreOfficial(official.eval, { answer: protocol === 'completed' ? attempt.answer ?? '' : '', final_url: finalUrl, adaptation, termination }, official.replica!.page, { tokenizer: official.tokenizer, helpers: official.helpers, last_page: official.last_page });
  verdict.official = score.score; verdict.official_status = score.status; verdict.official_components = score.components; verdict.official_notes.push(...score.notes);
  verdict.official_infrastructure = score.infrastructure; verdict.official_termination = score.termination;
  if (score.status === 'scored' && b.business !== 'not_judgeable' && (score.score === 1) !== (b.business === 'success')) verdict.official_disagreement = `business ${b.business}, official ${score.score}`;
  return verdict;
}
