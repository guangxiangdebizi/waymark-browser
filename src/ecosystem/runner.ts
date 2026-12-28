import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { stillStands } from '../browser/perception/readOutcome.js';
import type { ChallengeBroker } from '../challenge/ChallengeBroker.js';
import type { ContentDiscriminator, ContentScoreInput, ContentScoreResult, RiskDiscriminator } from '../core/options.js';
import { WaymarkError } from '../errors.js';
import type { CircuitBreaker } from './CircuitBreaker.js';
import type { NamedExtraction } from './plaza/extractions.js';
import { actOnPackTarget, builtinSitePacks, packsForSteps, type SitePackLookup } from './packTargets.js';
import type { SitePackRef } from '../core/plaza/sitePack.js';
import type { TrackKind, WorkflowManifest, WorkflowStepSpec } from './workflowManifests.js';

/**
 * The one runner for automations (#125). Workflow plugins (PluginRuntime, the old entry point) and plaza automations
 * both come here, so both get the same guardrails: the read track never writes and uses the anonymous pool, writes go to
 * the persistent profile under an hourly cap, every write passes the content gate, every step is checked for a
 * challenge, a lost sign-in or a risk state that trips the profile's breaker, and steps are spaced like a person's.
 */

/**
 * The only element actions that cannot submit, send or change anything. A label or selector never proves that a click
 * is harmless, in any language, so every other action needs the write track.
 */
const READ_ACT_KINDS = new Set(['scroll', 'hover']);
const READ_BATCH_KINDS = new Set(['navigate', 'snapshot', 'read', 'scroll', 'hover', 'wait', 'wait_jitter']);
const ANON_DEFAULT = 'anon_pool';

export interface StepExecutionTrace { step: number; track: TrackKind; profile: string; kind: string; status: 'ok' | 'dry_run' | 'blocked' | 'halted'; detail?: unknown }
export interface WorkflowRunResult {
  ok: boolean; id: string; dryRun: boolean; haltedReason?: string; traces: StepExecutionTrace[]; customResult?: unknown;
  /** Tabs the run opened. They stay open: a stopped run may need a person in them. */
  pages?: Array<{ profile: string; page: number }>;
}
type Guardrails = NonNullable<WorkflowManifest['guardrails']>;

/** Log-normal dwell generator matching human inter-action pacing bounds (#7). */
export function sampleLogNormalMs(range: [number, number] = [350, 1800]): number {
  const [min, max] = range;
  const u1 = Math.max(1e-6, Math.random()), u2 = Math.max(1e-6, Math.random());
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  const median = Math.sqrt(Math.max(1, min) * Math.max(min, max));
  return Math.round(Math.max(min, Math.min(max, median * Math.exp(0.35 * z))));
}

export function isMutatingStep(step: WorkflowStepSpec): boolean {
  return !['navigate', 'snapshot', 'read', 'auth_check', 'sleep'].includes(step.kind) && !READ_ACT_KINDS.has(step.actKind ?? 'click');
}

/** The tabs one run opened, one per profile, and the profile each track is working in. */
interface RunTabs { pages: Map<string, number>; current: Partial<Record<TrackKind, string>> }

export class AutomationRunner {
  private readIdx = 0;

  /** Where a step's site pack comes from: the plaza puts installed versions in front of the built-in ones. */
  sitePacks: SitePackLookup = builtinSitePacks;
  /** What is saved under a name for the site of an address; the plaza sets it. */
  extractions: (url: string, name: string) => NamedExtraction = (_url, name) => { throw new WaymarkError('USAGE', `Nothing is saved under the name "${name}".`, { reason: 'EXTRACTION_UNKNOWN', name }); };

  constructor(private readonly runtime: BrowserRuntime, private readonly challenges: ChallengeBroker, private readonly breaker: CircuitBreaker) {}

  selectProfile(manifest: Pick<WorkflowManifest, 'tracks'>, track: TrackKind): string {
    const tracks = manifest.tracks ?? {};
    if (track === 'write') return tracks.writeProfile ?? 'default';
    const pool = tracks.anonPool?.length ? tracks.anonPool : [tracks.readProfile ?? ANON_DEFAULT];
    const picked = pool[this.readIdx % pool.length];
    this.readIdx++;
    return picked;
  }

  async dwell(manifest: Pick<WorkflowManifest, 'guardrails'>, dryRun: boolean): Promise<number> {
    const ms = dryRun ? 0 : sampleLogNormalMs(manifest.guardrails?.dwellMsRange);
    if (ms > 0) await new Promise(r => setTimeout(r, ms));
    return ms;
  }

  /** Runs declarative workflow steps. Every step is checked up front: a run is never refused half way. */
  async runWorkflow(manifest: WorkflowManifest, opts: { dryRun?: boolean } = {}): Promise<WorkflowRunResult> {
    const dryRun = Boolean(opts.dryRun), tabs: RunTabs = { pages: new Map(), current: {} };
    const result = (ok: boolean, rest: Partial<WorkflowRunResult> = {}): WorkflowRunResult => ({
      ok, id: manifest.id, dryRun, traces: [], ...rest,
      ...(tabs.pages.size ? { pages: [...tabs.pages].map(([profile, page]) => ({ profile, page })) } : {})
    });
    // The steps were written for the pages as they come: one a person has edited since stops the rest (#175).
    return await this.runtime.asOneCall(() => this.runSteps(manifest, dryRun, tabs, result));
  }

  private async runSteps(manifest: WorkflowManifest, dryRun: boolean, tabs: RunTabs, result: (ok: boolean, rest?: Partial<WorkflowRunResult>) => WorkflowRunResult): Promise<WorkflowRunResult> {
    const traces: StepExecutionTrace[] = [], steps = manifest.steps ?? [];
    steps.forEach((step, i) => {
      if ((step.track ?? 'read') === 'read' && isMutatingStep(step)) throw new WaymarkError('USAGE', `Step ${i} attempted mutating action "${step.actKind ?? step.kind}" on read track. Only scroll and hover are allowed there; use "track": "write".`, { reason: 'WRITE_BLOCKED_ON_READ_TRACK', step: i });
    });
    const packs = packsForSteps(manifest, this.sitePacks);
    let readCount = 0;
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i], track: TrackKind = step.track ?? 'read', g = manifest.guardrails ?? {};
      if (track === 'read' && g.maxReadsPerRun !== undefined && readCount >= g.maxReadsPerRun) return result(false, { haltedReason: `maxReadsPerRun (${g.maxReadsPerRun}) reached`, traces });
      const profile = this.profileForStep(manifest, step, track, tabs, dryRun, i);
      const blocked = track === 'write' ? await this.writeBlocked(step, profile, g) : undefined;
      if (blocked) {
        if (blocked.detail) traces.push({ step: i, track, profile, kind: step.kind, status: 'blocked', detail: blocked.detail });
        return result(false, { haltedReason: blocked.reason, traces });
      }
      if (track === 'read') readCount++;
      if (dryRun) { traces.push({ step: i, track, profile, kind: step.kind, status: 'dry_run', detail: { url: step.url } }); continue; }
      // Counted before it runs: a click that then times out may still have gone through.
      if (isMutatingStep(step)) this.breaker.recordWrite(profile);
      const outcome = await this.executeStep(step, profile, tabs, packs.get(i));
      traces.push({ step: i, track, profile, kind: step.kind, status: 'ok', detail: outcome });
      const trip = await this.checkRisk(profile, step, outcome, g);
      if (trip) {
        this.breaker.trip(profile, trip.reason, trip.signals);
        return result(false, { haltedReason: trip.reason, traces });
      }
      if (i + 1 < steps.length) await this.dwell(manifest, dryRun);
    }
    this.runtime.audit.record({ action: 'ecosystem.workflow_run', status: 'success', detail: { id: manifest.id, dryRun, steps: traces.length } });
    return result(true, { traces });
  }

  /**
   * Runs a saved step sequence (the `batch` format) on one track: a read-only sequence on the anonymous pool, anything
   * else on the write profile, behind its breaker and hourly cap. The page is checked for risk afterwards.
   */
  async runBatch(id: string, input: { steps: Array<Record<string, unknown>>; tracks?: WorkflowManifest['tracks']; guardrails?: Guardrails; dryRun?: boolean }): Promise<WorkflowRunResult> {
    const writes = input.steps.some(step => !READ_BATCH_KINDS.has(String(step.kind)));
    const track: TrackKind = writes ? 'write' : 'read', profile = this.selectProfile({ tracks: input.tracks }, track);
    const g = input.guardrails ?? {}, dryRun = Boolean(input.dryRun);
    if (writes) {
      const cap = this.breaker.canWrite(profile, g.maxWritesPerHour);
      if (!cap.allowed) return { ok: false, id, dryRun, haltedReason: cap.reason ?? 'Writes are blocked', traces: [] };
    }
    if (dryRun) return { ok: true, id, dryRun, traces: [{ step: 0, track, profile, kind: 'batch', status: 'dry_run', detail: { steps: input.steps.length } }] };
    const page = (await this.runtime.tabs('new', undefined, undefined, { profile }) as { id: number }).id;
    if (writes) this.breaker.recordWrite(profile);
    const outcome = await this.runtime.batch({ page, steps: input.steps as never }) as unknown as Record<string, unknown>;
    const traces: StepExecutionTrace[] = [{ step: 0, track, profile, kind: 'batch', status: 'ok', detail: outcome }];
    const trip = await this.checkRisk(profile, { kind: 'read' }, outcome, g);
    if (trip) { this.breaker.trip(profile, trip.reason, trip.signals); return { ok: false, id, dryRun, haltedReason: trip.reason, traces, pages: [{ profile, page }] }; }
    this.runtime.audit.record({ action: 'ecosystem.workflow_run', status: 'success', detail: { id, dryRun, steps: input.steps.length, format: 'batch' } });
    return { ok: true, id, dryRun, traces, pages: [{ profile, page }] };
  }

  /** Each navigate picks the track's next profile; the steps after it stay in that profile's tab. */
  private profileForStep(manifest: WorkflowManifest, step: WorkflowStepSpec, track: TrackKind, tabs: RunTabs, dryRun: boolean, index: number): string {
    const current = tabs.current[track];
    if (step.kind !== 'navigate' && current !== undefined) return current;
    if (!dryRun && ['snapshot', 'read', 'act'].includes(step.kind)) throw new WaymarkError('USAGE', `Step ${index} (${step.kind}) has no page: put a navigate step on the ${track} track before it.`, { reason: 'NO_PAGE_ON_TRACK', step: index });
    const profile = this.selectProfile(manifest, track);
    if (step.kind === 'navigate') tabs.current[track] = profile;
    return profile;
  }

  private async writeBlocked(step: WorkflowStepSpec, profile: string, g: Guardrails): Promise<{ reason: string; detail?: unknown } | undefined> {
    const cap = this.breaker.canWrite(profile, isMutatingStep(step) ? g.maxWritesPerHour : undefined);
    if (!cap.allowed) return { reason: cap.reason ?? 'Writes are blocked' };
    const textOut = step.text ?? step.value ?? step.fields?.map(f => f.value).join(' ');
    if (!textOut || step.actKind === 'click' || step.content === false) return undefined;
    const refused = await this.contentRefused({ url: step.url, text: textOut, topic: step.topic, action: step.actKind }, g);
    return refused && { reason: `Content gate blocked: ${refused.why}. A step that fills a form, not a text for readers, says "content": false.`, detail: refused.score };
  }

  /** What the content check has against a text for readers, or nothing. */
  private async contentRefused(input: ContentScoreInput, g: Guardrails): Promise<{ why: string; score: ContentScoreResult } | undefined> {
    if (g.contentMinScore === 0) return undefined;
    const score = await this.runtime.slotProvider<ContentDiscriminator>('discriminator.content').invoke(input);
    if (score.allowAction && Math.min(score.quality, score.humanLikeness, score.relevance) >= (g.contentMinScore ?? 0.45)) return undefined;
    return { why: score.reasons.join('; ') || 'score below threshold', score };
  }

  private async executeStep(step: WorkflowStepSpec, profile: string, tabs: RunTabs, pack?: SitePackRef): Promise<Record<string, unknown>> {
    if (step.kind === 'sleep') { await new Promise(r => setTimeout(r, step.ms ?? 250)); return { sleptMs: step.ms ?? 250 }; }
    if (step.kind === 'auth_check') return await this.runtime.authStatus({ sites: step.sites, profile, mode: 'cookies' }) as unknown as Record<string, unknown>;
    if (step.kind === 'navigate') {
      if (!step.url) throw new WaymarkError('USAGE', 'A navigate step needs a url.');
      if (!tabs.pages.has(profile)) tabs.pages.set(profile, (await this.runtime.tabs('new', undefined, undefined, { profile }) as { id: number }).id);
      const page = await this.tabOf(profile, tabs);
      const outcome = await this.runtime.navigateAction(page, 'url', step.url) as Record<string, unknown>;
      if (typeof outcome.page === 'number') tabs.pages.set(profile, outcome.page);
      // The tab kept its previous page: going on would act on a page this workflow did not ask for.
      if (outcome.outcome === 'download') throw new WaymarkError('NAVIGATION_FAILED', `${step.url} is a file, not a page. The workflow stopped here.`, { reason: 'NAVIGATED_TO_DOWNLOAD', downloadId: outcome.downloadId });
      return outcome;
    }
    const page = await this.tabOf(profile, tabs);
    if (step.kind === 'snapshot') return await this.runtime.snapshot(page) as unknown as Record<string, unknown>;
    if (step.kind === 'read' && step.extraction) return await this.runtime.extract(page, this.extractions(this.runtime.pageLocation(page).origin ?? '', step.extraction).request) as unknown as Record<string, unknown>;
    if (step.kind === 'read') return await this.runtime.read(page) as unknown as Record<string, unknown>;
    if (pack) return await actOnPackTarget(this.runtime, page, step, pack);
    return await this.runtime.act({ page, kind: step.actKind ?? 'click', ref: step.ref, selector: step.selector, text: step.text, value: step.value, fields: step.fields } as never) as Record<string, unknown>;
  }

  /** The run's tab in this profile. Checked at use: acting as the wrong account is worse than failing. */
  private async tabOf(profile: string, tabs: RunTabs): Promise<number> {
    const page = tabs.pages.get(profile);
    const actual = page === undefined ? undefined : await this.runtime.profileOf(page);
    if (page === undefined || actual !== profile) throw new WaymarkError('USAGE', `Expected a tab in profile ${profile}, found ${actual ?? 'none'}. Nothing was done.`, { reason: 'PROFILE_MISMATCH', profile });
    return page;
  }

  /**
   * The write guardrails for a step another part of this runner carries out: a recipe's act (#94). The profile's breaker
   * and hourly cap; the write is counted before it runs. Throws when blocked. `content`: a text that the recipe says goes
   * out to readers. How short it may be is for the form of the recipe to say (`minLength`), and what goes into any other
   * field are the words of the person who filled the form in: they are not judged, nor shown to a check that may be remote (#278).
   */
  async guardWrite(profile: string, act: { kind: string; url?: string; content?: { text: string; field: string } }, g: Guardrails = {}): Promise<void> {
    const blocked = await this.writeBlocked({ kind: 'act', actKind: act.kind as never, track: 'write', url: act.url }, profile, g);
    if (blocked) throw new WaymarkError('ACTION_DENIED', `${blocked.reason}. Nothing more was done on ${profile}.`, { reason: 'WRITE_GUARDRAIL', profile });
    const refused = act.content && await this.contentRefused({ url: act.url, text: act.content.text, action: act.kind, minLength: 0 }, g);
    if (refused) throw new WaymarkError('ACTION_DENIED', `The text for "${act.content!.field}" was not entered; the content check has something against it: ${refused.why}. Nothing more was done on ${profile}.`,
      { reason: 'CONTENT_REFUSED', profile, field: act.content!.field, detail: refused.score, next: `Change the text for "${act.content!.field}" and run it with the new one. The same text is refused each time.` });
    this.breaker.recordWrite(profile);
  }

  /** After a recipe's step: a challenge, a lost sign-in or a risk state trips the profile's breaker and stops the run. */
  async guardAfter(profile: string, outcome: { url?: string; title?: string; text?: string; challenge?: { kind?: string } }, g: Guardrails = {}): Promise<void> {
    const trip = await this.checkRisk(profile, { kind: 'act', url: outcome.url } as WorkflowStepSpec, outcome as Record<string, unknown>, g);
    if (!trip) return;
    this.breaker.trip(profile, trip.reason, trip.signals);
    throw new WaymarkError('ACTION_DENIED', `${trip.reason}. The run stopped and the profile's breaker is open.`, { reason: 'RISK_TRIPPED', profile, signals: trip.signals, url: outcome.url });
  }

  private async checkRisk(profile: string, step: WorkflowStepSpec, outcome: Record<string, unknown>, g: Guardrails): Promise<{ reason: string; signals: string[] } | undefined> {
    if (g.haltOnLoggedOut !== false && step.kind === 'auth_check' && Array.isArray(outcome.sites)) {
      const out = (outcome.sites as Array<{ site: string; state: string }>).find(s => s.state === 'logged_out');
      if (out) return { reason: `Account logged_out on ${out.site}`, signals: ['logged_out', out.site] };
    }
    // Its own, and not whether any tab of this Waymark has one (#352). One that was solved on the way is reported as well, and is none.
    const { challenge } = outcome as { challenge?: { kind?: string } }, kind = stillStands(challenge) ? challenge!.kind : undefined;
    if (g.haltOnChallenge !== false && kind) return { reason: `Active challenge (${kind}) interrupted workflow`, signals: [kind] };
    const text = typeof outcome.text === 'string' ? outcome.text : typeof outcome.snapshot === 'string' ? outcome.snapshot : '';
    const risk = await this.runtime.slotProvider<RiskDiscriminator>('discriminator.risk').invoke({
      url: String(outcome.url ?? step.url ?? ''), title: typeof outcome.title === 'string' ? outcome.title : undefined,
      text, challengeKind: kind
    });
    const haltStates = new Set(g.haltOnRiskStates ?? ['captcha', 'soft_block', 'shadowban']);
    if (risk.haltWrites || haltStates.has(risk.state)) {
      return { reason: `Risk state ${risk.state} on ${profile}`, signals: risk.signals };
    }
    return undefined;
  }
}
