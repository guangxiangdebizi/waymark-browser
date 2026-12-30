import type { EnvironmentRecord, WriteReceipt } from '../adapters/types.js';
import { canonicalSha256, sha256 } from '../canonical.js';
import type { Evidence, OfficialDetail, VerdictCheck } from '../types.js';
import { compileWebArena, type Endpoints } from '../webarena/compile.js';
import { gitlabMemberRole, HelperError, type LiveHelpers } from '../webarena/helpers.js';
import { judgeDualTrack, type BusinessJudgement, type FrozenReplica } from '../webarena/judge.js';
import type { SiteLock } from '../webarena/lock.js';
import type { Tokenizer } from '../webarena/official.js';
import { loadPinnedManifest } from '../webarena/pin.js';
import { parseRawManifest, type RawTask, type Site } from '../webarena/rawManifest.js';
import { postmillEvidence, ruleFor, RULES_VERSION, type SiteStates } from '../webarena/rules.js';
import { ReplayPage, type OfficialTrace } from '../webarena/trace.js';
import type { Judgement } from './fixture.js';

/**
 * The WebArena judge (review r6 §6.3 W3, inside the verifier process). Question: from the sealed files alone, did the
 * attempt reach the business end state, and what does the official evaluator say? It reads the pinned task list, the
 * frozen site lock and the attempt's environment record; it starts no container and no browser, so the same files give
 * the same verdict at any time. Invariants: the initial state must be the locked one; every change of the end state must
 * belong to a receipt; a write whose outcome is unknown makes the attempt not judgeable; the official score is the
 * evaluator run again on the recorded answers of the frozen copy, with the attempt's own final answer; whatever is
 * missing leaves that column empty with the reason, and never touches the other one.
 */

export interface WebArenaJudgeOptions { manifestPath: string; lock: SiteLock; lockSha256: string; tokenizer: Tokenizer; tokenizerVersion: string | null }

const isStates = (v: unknown): v is SiteStates => Boolean(v) && (v as SiteStates).schema === 'wm-site-state/1' && typeof (v as SiteStates).sites === 'object';

/** The helper answers of a trace; the page-reading GitLab helper asks the replayed page instead. */
const replayedHelpers = (page: ReplayPage): LiveHelpers => page.helpers({
  call: async (name, args, at) => { if (name === 'gitlab_get_project_memeber_role') return await gitlabMemberRole(at, args[0]); throw new HelperError(`${name} is not in the trace`); }
});

export class WebArenaJudge {
  private readonly bytes: Buffer;
  private readonly tasks: Map<string, RawTask>;

  constructor(private readonly options: WebArenaJudgeOptions) {
    this.bytes = loadPinnedManifest(options.manifestPath);
    this.tasks = new Map(parseRawManifest(this.bytes).map(t => [String(t.task_id), t]));
  }

  /** The digest of the public task definition (the same shape the adapter gives: id, intent, start with placeholders). */
  taskVersion(taskId: string): string | undefined {
    const t = this.tasks.get(taskId);
    return t && canonicalSha256({ id: taskId, intent: t.intent, start: t.start_url });
  }

  /** Every committed receipt names a change, and names it as the end state has it. */
  receiptObjects(env: EnvironmentRecord): boolean {
    const known = new Map(isStates(env.final_state) ? Object.values(env.final_state.sites).flatMap(s => (s!.changes ?? []).map(c => [c.seq, c] as const)) : []);
    return env.receipts.filter(r => r.status === 'committed').every(r => r.effect?.kind === 'site_write' && r.effect.changes.length > 0 && r.effect.changes.every(c => { const row = known.get(c.seq); return row !== undefined && row.table === c.table && row.op === c.op && row.key === c.key; }));
  }

  async judge(evidence: Evidence, read: (rel: string) => Buffer | undefined): Promise<Judgement> {
    const protocol = evidence.outcome === 'done' && evidence.done_status === 'completed' ? 'completed' as const : 'not_completed' as const;
    const task = this.tasks.get(evidence.task_id), site = evidence.site, initial = evidence.initial_state, final = evidence.final_state;
    const none = (reason: string, checks: VerdictCheck[] = []): Judgement => ({ verifiable: false, success: false, business: 'not_judgeable', protocol, official: null, conflict: null, reason, checks });
    if (!task) return none(`no task ${evidence.task_id} in the pinned list`);
    if (!site || !isStates(initial) || !isStates(final)) return none('the evidence lacks the site states');
    const changed = Object.values(final.sites).flatMap(s => s!.changes ?? []), explained = new Set(evidence.receipts.flatMap(r => (r.status === 'committed' && r.effect?.kind === 'site_write' ? r.effect.changes.map(c => c.seq) : [])));
    const locked = this.options.lock.witnesses[evidence.task_id]?.initial_sha256, digest = canonicalSha256(initial);
    const checks: VerdictCheck[] = [
      { id: 'witness.initial_is_locked', passed: locked !== undefined && digest === locked },
      { id: 'witness.matches_evidence', passed: evidence.witness.initial_sha256 === digest },
      { id: 'witness.final_hash', passed: evidence.final_sha256 === canonicalSha256(final) },
      { id: 'site.lock_and_images', passed: site.lock_sha256 === this.options.lockSha256 && site.revision === this.options.lock.revision && site.replicas.length === task.sites.length && site.replicas.every(r => this.options.lock.sites[r.site as Site]?.image_id === r.image_id && task.sites.includes(r.site as Site)) },
      { id: 'receipts.settled', passed: evidence.pending_writes === 0 && evidence.receipts.every(r => r.status !== 'abandoned' && r.status !== 'unconfirmed') },
      { id: 'receipts.this_lease', passed: evidence.receipts.every((r: WriteReceipt) => r.lease_id === evidence.lease_id && r.attempt_id === evidence.attempt_id && r.epoch === evidence.epoch) },
      { id: 'changes.explained_by_receipts', passed: changed.every(c => explained.has(c.seq)) }
    ];
    const broken = checks.filter(c => !c.passed).map(c => c.id), rule = ruleFor(task);
    const business = (): BusinessJudgement => {
      if (broken.length) return { business: 'not_judgeable', checks: [], reason: `no trustworthy evidence: ${broken.join(', ')}`, rule_version: RULES_VERSION };
      const state = rule && { initial: initial.sites[rule.site], final: final.sites[rule.site] };
      if (!rule || !state?.initial || !state.final) return { business: 'not_judgeable', checks: [], reason: 'no business rule for this task', rule_version: RULES_VERSION };
      const x = { initial: state.initial, final: state.final, receipts: evidence.receipts, site, answer: evidence.answer };
      return rule.judge(postmillEvidence(x), task, x);
    };
    const track = await this.official(evidence, site, read);
    const facts = { lease_id: evidence.lease_id, live_replica_ids: site.replicas.map(r => r.replica_id), final_state_sha256: evidence.final_sha256, done_status: protocol === 'completed' ? 'completed' : evidence.done_status === 'completed' ? null : evidence.done_status, answer: evidence.answer, final_url: site.final_url ?? '' };
    const v = await judgeDualTrack(facts, business, track.input);
    const over = track.page && v.official_status === 'scored' ? track.page.left : 0;
    const detail: OfficialDetail = {
      status: over ? 'unavailable' : v.official_status, score: over ? null : v.official, components: v.official_components.map(({ component, status, score, reason, version }) => ({ component, status, score, reason, version })),
      notes: [...(track.reason ? [track.reason] : []), ...v.official_notes, ...(over ? [`the trace holds ${over} operation(s) the evaluator did not ask for`] : [])].slice(0, 20), infrastructure: v.official_infrastructure, disagreement: over ? null : v.official_disagreement,
      termination: v.official_termination ?? null, tokenizer: this.options.tokenizerVersion, trace_sha256: site.official.trace?.sha256 ?? null
    };
    return {
      verifiable: v.business !== 'not_judgeable', success: v.strict_success, business: v.business, protocol, official: detail.score, official_detail: detail, conflict: v.conflict,
      reason: `${v.business_reason}${rule ? ` [${rule.id}, ${v.business_rule_version}]` : ''}`, checks: [...checks, ...v.business_checks]
    };
  }

  /** The frozen copy as the judging shell wants it, its page answering from the trace; or why there is none. */
  private async official(evidence: Evidence, site: NonNullable<Evidence['site']>, read: (rel: string) => Buffer | undefined): Promise<{ input: Parameters<typeof judgeDualTrack>[2]; page: ReplayPage | null; reason: string | null }> {
    const o = site.official, bytes = o.trace ? read(o.trace.path) : undefined, missing = (reason: string) => ({ input: null, page: null, reason });
    if (o.status !== 'recorded' || !o.trace || !o.endpoints) return missing(o.reason ?? 'no official evaluation was recorded');
    if (!bytes || sha256(bytes) !== o.trace.sha256) return missing('the recorded evaluation is missing or changed');
    const trace = JSON.parse(bytes.toString('utf8')) as OfficialTrace;
    const [spec] = compileWebArena(this.bytes, o.endpoints as Endpoints, { select: t => String(t.task_id) === evidence.task_id }).privateEval;
    if (trace.schema !== 'wm-official-trace/1' || trace.task_id !== evidence.task_id || trace.eval_sha256 !== sha256(JSON.stringify(spec.eval))) return missing('the recorded evaluation is for another eval spec');
    const page = new ReplayPage(trace.ops);
    const replica: FrozenReplica = { kind: 'frozen_copy', replica_id: o.replicas.map(r => r.replica_id).join('+'), source_lease_id: evidence.lease_id, state_sha256: o.state_sha256 ?? '', page, origin_map: o.origin_map };
    return { input: { eval: spec.eval, replica, tokenizer: this.options.tokenizer, helpers: replayedHelpers(page), last_page: 'rebuilt' }, page, reason: o.reason };
  }
}
