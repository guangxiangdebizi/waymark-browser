import { randomUUID } from 'node:crypto';
import type { Page } from 'playwright-core';
import { currentActor } from '../../audit/Actor.js';
import { combineSignals, throwIfUserAborted, type AbortRegistry } from '../../core/abortRegistry.js';
import type { RiskAssessInput, RiskAssessResult, RiskDiscriminator } from '../../core/options.js';
import {
  asksPerson, DEFAULT_SAFETY,
  type ActionSafetyAssessment, type ActionSafetyInput, type ActionSafetyPolicy,
  type ConfirmDecision, type ConfirmPort, type DraftField, type DryRunPreview, type PrivilegedRequest, type ResolvedTargetFacts, type SafetyMode, type SafetyOptions
} from '../../core/safetyTypes.js';
import { seenSecrets } from '../../core/secrets/seenSecrets.js';
import { usage, WaymarkError } from '../../errors.js';
import type { ObservationTracker } from '../perception/ObservationTracker.js';
import type { ActOn } from '../session/actTypes.js';
import { draftOfCall, readPageDraft, writePageDraft, type PageDraft } from './draftPreview.js';

export interface SafetyGateDeps {
  getSafetyConfig: () => Required<SafetyOptions>;
  getPolicy: () => ActionSafetyPolicy;
  getRiskDiscriminator?: () => RiskDiscriminator | undefined;
  observation: ObservationTracker;
  getConfirmPort: () => ConfirmPort | undefined;
  isProtectedLoginRef?: (page: Page, ref?: string) => boolean;
  /** What Waymark knows of the page besides its address and title: the answer of the site, an open challenge, its text. */
  siteEvidence?: (page: Page, pageId: number) => Promise<SiteEvidence>;
  onSiteRiskHalt?: (pageId: number, risk: RiskAssessResult, url: string) => void;
  /** A question put to the person ends when they pause or take over. */
  aborts?: AbortRegistry;
  /** The tab is not to be closed or parked while its question is open; returns the end of that. */
  asking?: (pageId: number) => () => void;
  /** For the ledger: that a question was asked and how it ended, never what the draft says. */
  onConfirm?: (event: { pageId: number; kind: string; url: string; signals: string[]; decision: string; decidedBy: string; edited: boolean; waitedMs: number }) => void;
}
export type SiteEvidence = Pick<RiskAssessInput, 'text' | 'httpStatus' | 'challengeKind'>;

/** Asked when an act is assessed, and again when a person took their time over it. */
export interface SharedCheck { begin(assessment: ActionSafetyAssessment, facts: ResolvedTargetFacts): Promise<void>; recheck(): Promise<void> }

export interface GateCheckResult {
  assessment: ActionSafetyAssessment;
  facts: ResolvedTargetFacts;
  confirmedBy?: string;
  /** The person changed the text the call would have entered: this is what to enter. */
  editedValue?: string;
  /** The person changed the text on the page, and Waymark put it there. */
  draftEdited?: boolean;
}

interface Question { pageId: number; kind: string; url: string; facts?: ResolvedTargetFacts; signal?: AbortSignal; draft?: () => Promise<DraftField[] | undefined> }
interface Answer { confirmedBy?: string; editedValue?: string }
interface TargetCheck { input: ActOn; facts: ResolvedTargetFacts; assessment: ActionSafetyAssessment; url: string }
const SEVERITY: Record<ActionSafetyAssessment['verdict'], number> = { allow: 0, confirm: 1, deny: 2 };

/** A cookie domain (".example.com" or "example.com") as the https origin the allowlist and policy reason about. */
function cookieUrl(domain: string): string {
  return `https://${domain.trim().replace(/^\./, '')}/`;
}

/**
 * The address an element action really acts on: the target's own frame when it is from another origin than the
 * tab (a payment or sign-in iframe), so the allowlist, the policy and the confirmation all see that origin.
 */
function actingUrl(pageUrl: string, facts?: ResolvedTargetFacts): string {
  return facts?.frameUrl && originOf(facts.frameUrl) !== originOf(pageUrl) ? facts.frameUrl : pageUrl;
}

function originOf(url: string): string {
  try { return new URL(url).origin.toLowerCase(); } catch { return ''; }
}

/** The call with the wording the person approved in place of the agent's. */
export function withApprovedText(input: ActOn, text: string | undefined): ActOn {
  if (text === undefined) return input;
  return input.fields?.length === 1 ? { ...input, fields: [{ ...input.fields[0], value: text }] } : { ...input, value: text };
}

/** The person did not allow it. Nothing was sent in any of these cases. */
function refused(assessment: ActionSafetyAssessment, { pageId: page, kind }: Question, { decision, decidedBy, reason }: ConfirmDecision): WaymarkError {
  switch (decision) {
    case 'timeout': return new WaymarkError('CONFIRM_TIMEOUT', `Confirmation timed out for "${assessment.summary}" (fail-closed).`, { page, kind, decidedBy });
    case 'deny-takeover': return new WaymarkError('HUMAN_TAKEOVER', `Operator rejected "${assessment.summary}" and took over page ${page}.`, { page, kind, decidedBy });
    case 'unavailable': return new WaymarkError('CONFIRM_UNAVAILABLE', reason || 'Confirmation surface became unavailable.', { page, kind });
    default: return new WaymarkError('CONFIRM_DENIED', reason || `Operator denied "${assessment.summary}".`, { page, kind, decidedBy });
  }
}

/**
 * Single enforcement point for 4-tier structural action safety + TOCTOU recheck.
 * Runs BEFORE input locks are held so user confirmation can never deadlock a tab.
 */
export class ActionSafetyGate {
  constructor(private readonly deps: SafetyGateDeps) {}

  mode(): SafetyMode {
    return this.deps.getSafetyConfig().mode ?? DEFAULT_SAFETY.mode;
  }

  confirmAvailable(): boolean {
    return Boolean(this.deps.getConfirmPort()?.isAvailable());
  }

  /**
   * Assesses every concrete target the action writes to. A multi-field fill is one write per field, so each field is
   * probed and assessed on its own and the most severe verdict decides (a fill can never hide a sensitive field).
   */
  async evaluate(page: Page, input: ActOn, opts: { title?: string } = {}): Promise<{ assessment: ActionSafetyAssessment; facts: ResolvedTargetFacts; targets: TargetCheck[]; url: string }> {
    const parts: ActOn[] = input.fields?.length
      ? input.fields.map(field => ({ ...input, ref: field.ref, value: field.value, fields: undefined }))
      : [input];
    const targets: TargetCheck[] = [];
    const evidence = this.deps.getRiskDiscriminator?.() ? await this.deps.siteEvidence?.(page, input.page).catch(() => undefined) : undefined;
    for (const part of parts) {
      // An exact point can be on the protected control whatever ref it counts from, so no ref narrows the question.
      const protectedLogin = Boolean(this.deps.isProtectedLoginRef?.(page, part.offset ? undefined : part.ref));
      const facts = await this.deps.observation.probeTargetFacts(page, part, undefined, protectedLogin);
      if (part.at || part.offset) this.checkPointTarget(part, facts);
      // Whatever the site calls the field, the network record then knows the value when it is sent (#196).
      if (facts.inputType === 'password' || /one-time-code|password/.test(facts.autocomplete ?? '')) seenSecrets.note(part.value, 4);
      const url = actingUrl(page.url(), facts);
      const assessment = await this.assess(url, part, facts, opts.title, input.fields?.length, evidence);
      targets.push({ input: part, facts, assessment, url });
      const above = await this.probeCover(page, part, facts);
      if (above) targets.push({ input: above.input, facts: above.facts, url, assessment: await this.assess(url, above.input, above.facts, opts.title, undefined, evidence) });
    }
    const mode = this.mode(), rank = ({ assessment }: TargetCheck) => SEVERITY[assessment.verdict] + (asksPerson(mode, input.kind, assessment) ? 0.5 : 0);
    const worst = targets.reduce((a, b) => (rank(b) > rank(a) ? b : a));
    return { assessment: worst.assessment, facts: worst.facts, targets, url: worst.url };
  }

  /** A click lands on what is on top, whatever it was aimed at: a see-through "Pay" over "Read more" is judged as what it is. */
  private async probeCover(page: Page, input: ActOn, facts: ResolvedTargetFacts): Promise<Pick<TargetCheck, 'input' | 'facts'> | undefined> {
    const { box } = facts;
    if (input.kind !== 'click' || input.at || !facts.occluded || !box || facts.frameUrl && facts.frameUrl !== page.url()) return undefined;
    const point: ActOn = { page: input.page, kind: input.kind, button: input.button, at: { x: Math.round(box.x + (input.offset?.x ?? box.width / 2)), y: Math.round(box.y + (input.offset?.y ?? box.height / 2)) } };
    const above = await this.deps.observation.probeTargetFacts(page, point, undefined, false).catch(() => undefined);
    return above?.found ? { input: point, facts: above } : undefined;
  }

  /** A point is only as good as what can be read at it: nothing is, outside the viewport or inside an embedded document. */
  private checkPointTarget(input: ActOn, facts: ResolvedTargetFacts): void {
    if (input.at && !facts.found) throw usage(`There is no element at (${input.at.x}, ${input.at.y}): at counts CSS pixels from the top left corner of the visible viewport. Take a screenshot, or scroll first.`, { kind: 'click', at: { x: 120, y: 340 } });
    if (facts.tag && ['iframe', 'frame', 'object', 'embed'].includes(facts.tag)) {
      throw usage(`That point is inside an embedded <${facts.tag}>, where Waymark cannot check what it would ${input.kind}. Take a snapshot and use the ref of the element in the frame, with offset if needed.`, { kind: input.kind, ref: 'e12', offset: { x: 10, y: 10 } });
    }
  }

  /**
   * The last look at an exact point, right before the pointer goes there and after everything that may have moved the
   * page (confirmation, pacing, scrolling into view). What was assessed must still be what is there, unless the new
   * element needs no confirmation either.
   */
  async recheckPoint(page: Page, input: ActOn, assessed: ResolvedTargetFacts): Promise<void> {
    const { assessment, facts } = await this.evaluate(page, input);
    if (assessment.verdict === 'deny') this.deny(assessment, input.page, input.kind);
    const mode = this.mode();
    if (mode === 'off') return;
    const drift = (reason: string, text: string) => new WaymarkError('TARGET_DRIFT', text, { page: input.page, ref: input.ref, reason });
    if (!facts.found) throw drift('target_gone', `Nothing is at that point any more; ${input.kind} was not sent.`);
    if (facts.occluded) throw drift('occluded', `The point of the target is covered by another element; ${input.kind} was not sent.`);
    const same = facts.tag === assessed.tag && facts.nameHash === assessed.nameHash && facts.frameUrl === assessed.frameUrl;
    if (asksPerson(mode, input.kind, assessment) && !same) {
      throw drift('point_changed', `"${facts.visibleText || facts.name || facts.tag}" is at that point now and needs its own confirmation; ${input.kind} was not sent.`);
    }
  }

  private async assess(url: string, input: ActOn, facts: ResolvedTargetFacts | undefined, title?: string, fieldsCount?: number, evidence?: SiteEvidence): Promise<ActionSafetyAssessment> {
    const cfg = this.deps.getSafetyConfig();
    const origin = originOf(url);
    const allowlistedOrigin = Boolean(origin && cfg.allowlistOrigins.some(item => item.toLowerCase() === origin));
    const valueText = input.value;
    const siteRisk = facts ? await this.probeSiteRisk(url, title, input, facts, evidence) : undefined;
    const payload: ActionSafetyInput = {
      kind: input.kind,
      url,
      title,
      ...(input.button ? { button: input.button } : {}),
      key: input.key,
      value: valueText,
      fieldsCount,
      hasNewlineInText: Boolean(valueText && /\r|\n/.test(valueText)),
      target: facts,
      siteRisk,
      allowlistedOrigin
    };
    try {
      return await this.deps.getPolicy().assessAction(payload);
    } catch (err) {
      // Fail-closed: a malfunctioning external safety provider must escalate to confirm, never silently allow.
      return {
        verdict: 'confirm',
        tier: 'structural-confirm',
        fastPath: false,
        reasons: [`Safety policy provider failed (${err instanceof Error ? err.message : String(err)}); fail-closed to confirm.`],
        signals: ['policy:error_fail_closed'],
        summary: `${input.kind} (policy fallback)`
      };
    }
  }

  /**
   * Judge each cookie domain separately. The confirmation identifies the most restrictive
   * origin and lists the entire scope. Unscoped transfers cannot inherit a site exemption.
   */
  async enforcePrivileged(request: PrivilegedRequest & { signal?: AbortSignal }): Promise<{ confirmedBy?: string; dryRun?: DryRunPreview }> {
    throwIfUserAborted(request.signal);
    const pageId = request.pageId ?? 0;
    const transfer = request.kind === 'cookies.export' || request.kind === 'cookies.import';
    const urls = transfer ? (request.domains?.length ? request.domains.map(cookieUrl) : ['about:blank']) : [request.url];
    let decidingUrl = urls[0];
    let assessment: ActionSafetyAssessment | undefined;
    for (const url of urls) {
      const input = { page: pageId, kind: request.kind, value: request.kind === 'navigate' ? url : undefined } as unknown as ActOn;
      const one = await this.assess(url, input, undefined);
      if (!assessment || SEVERITY[one.verdict] > SEVERITY[assessment.verdict]) {
        assessment = one;
        decidingUrl = url;
      }
    }
    if (transfer) {
      const verb = request.kind === 'cookies.export' ? 'export' : 'import';
      assessment = { ...assessment!, summary: `${verb} ${(request.parts ?? ['cookies']).map(part => part === 'storage' ? 'site storage' : part).join(', ')} for ${request.domains?.length ? request.domains.join(', ') : 'all sites'}` };
    }
    if (assessment!.verdict === 'deny') this.deny(assessment!, pageId, request.kind);
    if (this.mode() === 'dry-run' && request.kind !== 'navigate') return { dryRun: this.preview(request.kind, assessment!) };
    const files = request.files?.map((name): DraftField => ({ fieldLabel: 'file', charCount: name.length, snippet: name }));
    const { confirmedBy } = await this.decide(assessment!, { pageId, kind: request.kind, url: decidingUrl, signal: request.signal, draft: async () => files });
    return { confirmedBy };
  }

  /** The answer a side-effecting call gives in dry-run mode: what the gate would have decided, nothing executed. */
  preview(kind: DryRunPreview['kind'], assessment: ActionSafetyAssessment): DryRunPreview {
    return {
      ok: true, dryRun: true, kind, verdict: assessment.verdict, summary: assessment.summary, reasons: assessment.reasons,
      note: 'Safety mode is dry-run: this was assessed but not executed.'
    };
  }

  async enforceBeforeAction(
    page: Page,
    pageId: number,
    input: ActOn,
    opts: { title?: string; signal?: AbortSignal; shared?: SharedCheck } = {}
  ): Promise<GateCheckResult> {
    const mode = this.mode();
    throwIfUserAborted(opts.signal);
    const { assessment, facts, targets, url } = await this.evaluate(page, input, { title: opts.title });
    if (assessment.verdict === 'deny') this.deny(assessment, pageId, input.kind);
    if (mode === 'dry-run') return { assessment, facts };
    // Before a person is asked: what another task holds or changed is no question for them (#187).
    await opts.shared?.begin(assessment, facts);
    if (mode === 'off') return { assessment, facts };

    // Implicit semantic drift guard on ref-addressed writes in guard & review modes, one check per written field. What
    // evaluate() has just read is the live state; only the wait for a person below makes another look worth its time (#101).
    for (const target of targets) if (target.input.ref || target.input.at || target.input.offset) await this.deps.observation.verifyTargetIntegrity(page, pageId, target.input, target.facts, target.facts);
    if (!asksPerson(mode, input.kind, assessment)) return { assessment, facts };

    const entered = draftOfCall(input, targets), frameOf = (ref: string) => this.deps.observation.frameOf(pageId, ref);
    let draft: PageDraft | undefined;
    const { confirmedBy, editedValue } = await this.decide(assessment, {
      pageId, kind: input.kind, url, facts, signal: opts.signal,
      draft: async () => entered ?? (draft = await readPageDraft(page, input, frameOf))?.fields
    });
    // Atomic post-approval TOCTOU check: abort if page or any target drifted while waiting for the user.
    let rechecked = facts;
    for (const target of targets) {
      const live = await this.deps.observation.verifyTargetIntegrity(page, pageId, target.input, target.facts);
      if (target.facts === facts) rechecked = live;
    }
    await opts.shared?.recheck();
    // The text the person read has to be the text that goes.
    if (draft && (await readPageDraft(page, input, frameOf))?.fingerprint !== draft.fingerprint) {
      throw new WaymarkError('TARGET_DRIFT', `The text on page ${pageId} changed while the user was deciding on it; ${input.kind} was not sent. Look at the page and ask again.`, { page: pageId, ref: input.ref, reason: 'draft_changed' });
    }
    if (draft && editedValue !== undefined) await writePageDraft(page, draft, editedValue);
    return { assessment, facts: rechecked, confirmedBy, ...(editedValue === undefined ? {} : draft ? { draftEdited: true } : { editedValue }) };
  }

  private deny(assessment: ActionSafetyAssessment, pageId: number, kind: string): never {
    throw new WaymarkError('ACTION_DENIED', assessment.reasons[0] || `Action ${kind} denied by safety policy.`, {
      page: pageId, kind, tier: assessment.tier, reasons: assessment.reasons, signals: assessment.signals
    });
  }

  /** Applies the mode to a verdict. Returns who confirmed, and with what text; nothing when no confirmation was needed. */
  private async decide(assessment: ActionSafetyAssessment, ctx: Question): Promise<Answer> {
    throwIfUserAborted(ctx.signal);
    if (assessment.verdict === 'deny') this.deny(assessment, ctx.pageId, ctx.kind);
    return asksPerson(this.mode(), ctx.kind, assessment) ? await this.ask(assessment, ctx) : {};
  }

  /** A person who chose to approve every use of a saved sign-in is asked, whatever the safety mode. Returns who said yes. */
  async askSignIn(pageId: number, { summary, origin, account }: { summary: string; origin: string; account: string }, facts: ResolvedTargetFacts, signal?: AbortSignal): Promise<string | undefined> {
    const assessment: ActionSafetyAssessment = { verdict: 'confirm', tier: 'structural-confirm', fastPath: false, summary, signals: ['person:sign_in'], reasons: ['Your settings ask before a saved sign-in is used.'] };
    try { return (await this.ask(assessment, { pageId, kind: 'sign-in', url: origin, facts, signal, draft: async () => account ? [{ fieldLabel: 'account', charCount: account.length, snippet: account }] : undefined })).confirmedBy; }
    catch (error) {
      if (error instanceof WaymarkError && error.code.startsWith('CONFIRM_')) throw new WaymarkError(error.code, `${error.message} Nothing was typed. Go on with what works without signing in, and say what is left.`, error.data);
      throw error;
    }
  }

  private async ask(assessment: ActionSafetyAssessment, ctx: Question): Promise<Answer> {
    // Request out-of-DOM user confirmation (locks NOT held yet).
    const port = this.deps.getConfirmPort();
    if (!port?.isAvailable()) {
      throw new WaymarkError(
        'CONFIRM_UNAVAILABLE',
        `Action "${assessment.summary}" requires local user confirmation, but no interactive approval surface is available.`,
        { page: ctx.pageId, kind: ctx.kind, reasons: assessment.reasons, signals: assessment.signals, summary: assessment.summary }
      );
    }
    const taskId = currentActor()?.taskId, held = this.deps.aborts?.register({ pageId: ctx.pageId, taskId });
    const signal = combineSignals(ctx.signal, held?.signal), asked = performance.now(), answered = this.deps.asking?.(ctx.pageId);
    try {
      const draftPreview = await ctx.draft?.();
      const decision = await port.requestConfirm({
        requestId: randomUUID(),
        pageId: ctx.pageId,
        taskId,
        actionKind: ctx.kind,
        summary: assessment.summary,
        url: ctx.url,
        reasons: assessment.reasons,
        signals: assessment.signals,
        targetBox: ctx.facts?.box,
        targetLabel: ctx.facts ? ctx.facts.visibleText || ctx.facts.name || ctx.facts.ariaLabel : undefined,
        timeoutMs: this.deps.getSafetyConfig().confirmTimeoutMs,
        ...(draftPreview?.length ? { draftPreview } : {})
      }, signal);
      // Only a text that was offered for editing comes back changed.
      const editable = draftPreview?.[0]?.text, edited = decision.decision === 'allow' && editable !== undefined && decision.editedValue !== undefined && decision.editedValue !== editable;
      this.deps.onConfirm?.({ pageId: ctx.pageId, kind: ctx.kind, url: ctx.url, signals: assessment.signals, decision: decision.decision, decidedBy: decision.decidedBy, edited, waitedMs: Math.round(performance.now() - asked) });
      // Taking the tab over is an answer and ends this call too; the answer says more than the end of the call does.
      if (decision.decision !== 'deny-takeover') throwIfUserAborted(signal);
      if (decision.decision !== 'allow') throw refused(assessment, ctx, decision);
      return { confirmedBy: decision.decidedBy, ...(edited ? { editedValue: decision.editedValue } : {}) };
    } finally { held?.dispose(); answered?.(); }
  }

  private async probeSiteRisk(url: string, title: string | undefined, input: ActOn, facts: ResolvedTargetFacts, evidence?: SiteEvidence): Promise<RiskAssessResult | undefined> {
    const disc = this.deps.getRiskDiscriminator?.();
    if (!disc) return undefined;
    try {
      const risk = await disc.assessRisk({
        url,
        title,
        ...evidence,
        action: { kind: input.kind, targetRole: facts.role, targetName: facts.name, valueLength: input.value?.length }
      });
      if (risk.haltWrites) this.deps.onSiteRiskHalt?.(input.page, risk, url);
      return risk;
    } catch {
      return undefined;
    }
  }
}
