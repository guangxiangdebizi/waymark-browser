import { randomUUID } from 'node:crypto';
import type { Frame, Page } from 'playwright-core';
import type { AppConfig, ChallengeJob, ChallengeStatus, ChallengeSummary } from '../types.js';
import { BrowserRuntime } from '../browser/BrowserRuntime.js';
import type { CapabilityRegistry } from '../capabilities/CapabilityRegistry.js';
import { setTimeout as delay } from 'node:timers/promises';
import { currentActor } from '../audit/Actor.js';
import { bounded, originOf, probeKey, type PageFacts } from './settle.js';
export { probeKey, type PageFacts } from './settle.js';
import { challengeFrameUrl, challengePage, checkStands, detectInFrames, detectWidgetOnTarget, FACTS, ordinaryForm, tencentDragTemplate, titleNamesChallenge, waitingPage, worthChecking, type Detection } from './widgetDetector.js';
export { challengeFrameUrl, challengePage, FACTS, tencentDragTemplate, titleNamesChallenge, worthChecking };
import { allAnswered, renderState } from './renderState.js';
import { runLocalAttempt, runOcrAttempt, solveClicksChallenge, solveSliderChallenge, type SolverHost } from './localSolvers.js';

const OPEN: ChallengeStatus[] = ['detected', 'ocr_running', 'ai_recovery_required', 'human_required', 'human_takeover'];

export function challengeSummary(job: ChallengeJob): ChallengeSummary {
  const id = JSON.stringify(job.id);
  const next = job.kind === 'interstitial' && OPEN.includes(job.status)
    ? 'Wait for the interstitial to clear with wait {"challenge":"passed"}; if it needs a person, use request_human_help.'
    : job.status === 'detected' || job.status === 'ocr_running'
    ? 'Waymark is solving this challenge locally; wait a moment, then read or snapshot again. Do not treat this page as business data.'
    : job.status === 'ai_recovery_required'
      ? `This tab shows a verification page (${job.kind}), not business data. Take a snapshot (elements inside frames are listed too), solve it with act (a slider or puzzle piece: act {"kind": "drag", "ref": "<handle ref>", "dx": <pixels>}, or from/to points {x, y} read off a screenshot), then call challenge {"action": "ai_resolved", "id": ${id}}; if you cannot, call challenge {"action": "ai_failed", "id": ${id}}. If this verification needs a person, call challenge {"action": "human_start", "id": ${id}} now. Have the person complete it in the Waymark window, then verify the business result.`
      : job.status === 'human_required' || job.status === 'human_takeover'
        ? `A person has to solve this challenge in the Waymark window; automated writes on this tab are refused until then. Check challenge {"action": "status", "id": ${id}} later.`
        : job.status === 'resolved_unverified'
          ? 'The challenge is over but nothing verified the result: check that the page shows what you expected before going on.'
          : 'This challenge job is closed; if the page still shows a challenge, navigate again.';
  return { id: job.id, kind: job.kind, status: job.status, origin: job.origin, detail: job.detail, updatedAt: job.updatedAt, next };
}

export class ChallengeBroker {
  private jobs = new Map<string, ChallengeJob>();
  private byPage = new Map<number, string>();
  private probes = new Map<number, string>();
  /** What the page had drawn before the last look, for challenges whose widget is not known yet (#170). */
  private drawn = new Map<number, string>();
  /** The frames as they were when a look found no check in them: as long as they stay so, an act does not ask them again. */
  private clear = new Map<number, string>();
  readonly frames = new Map<string, Frame>();

  constructor(readonly runtime: BrowserRuntime, readonly config: AppConfig, readonly capabilities: CapabilityRegistry) {
    runtime.setAutomationGuard((pageId, asking) => this.assertAutomationAllowed(pageId, asking));
    runtime.setSettledHook(pageId => this.onSettled(pageId));
    runtime.setRecheckHook(pageId => this.recheck(pageId), pageId => this.isOpen(this.activeForPage(pageId)));
    runtime.setChallengeCloseHook(pageId => {
      const job = this.activeForPage(pageId);
      if (job && this.isOpen(job)) this.transition(job, 'cancelled', 'Tab closed');
      if (job) this.frames.delete(job.id);
      this.byPage.delete(pageId);
      this.probes.delete(pageId);
      this.drawn.delete(pageId);
      this.clear.delete(pageId);
    });
  }

  private solverHost(): SolverHost {
    return {
      runtime: this.runtime, config: this.config, capabilities: this.capabilities, frames: this.frames,
      transition: (job, status, detail) => this.transition(job, status, detail),
      requireAi: (job, detail) => this.requireAi(job, detail),
      detectSafely: (page, opts) => this.detectSafely(page, opts)
    };
  }

  async onSettled(pageId: number, known?: PageFacts): Promise<ChallengeJob | null> {
    const existing = this.activeForPage(pageId);
    if (existing && (existing.status === 'human_takeover' || existing.status === 'ocr_running')) return existing;
    const page = await this.runtime.getPage(pageId);
    const facts = known ?? await this.facts(page.mainFrame()).catch(() => undefined);
    if (facts) this.probes.set(pageId, probeKey(page.url(), facts));
    // Taken before the look, so a widget that appears during it still counts as a change.
    if (facts && !this.cockpit(page.url()) && (this.isOpen(existing) || worthChecking(facts))) this.drawn.set(pageId, await renderState(page, facts));
    else this.drawn.delete(pageId);
    let closed: ChallengeJob | undefined;
    if (existing && this.isOpen(existing)) {
      const outcome = await this.reevaluate(existing, page, facts);
      if (outcome !== 'left') return existing;
      closed = existing;
    }
    if (this.cockpit(page.url())) return closed ?? null;
    const state = this.drawn.get(pageId), detection = await this.detectSafely(page, { facts, clear: state !== undefined && state === this.clear.get(pageId) });
    if (detection === undefined || detection?.unread) this.probes.delete(pageId);
    if (detection === null && state !== undefined && allAnswered(state)) this.clear.set(pageId, state); else this.clear.delete(pageId);
    if (!detection || page.isClosed()) return closed ?? null;
    const concurrent = this.activeForPage(pageId);
    if (concurrent && this.isOpen(concurrent)) return concurrent;
    return this.attempt(this.registerJob(pageId, page, detection), detection);
  }

  private registerJob(pageId: number, page: Page, detection: Detection): ChallengeJob {
    const now = new Date().toISOString();
    const job: ChallengeJob = {
      id: randomUUID(), pageId, origin: new URL(page.url()).origin, kind: detection.kind,
      status: 'detected', createdAt: now, updatedAt: now, ocrAttempts: 0, aiAttempts: 0,
      checkpointActionId: this.runtime.lastSuccessfulActionId(pageId), checkpointUrl: page.url(), detail: detection.detail
    };
    this.jobs.set(job.id, job);
    this.byPage.set(pageId, job.id);
    this.runtime.audit.record({ pageId, action: 'challenge.detected', status: 'info', detail: { jobId: job.id, kind: job.kind, origin: job.origin, checkpointActionId: job.checkpointActionId } });
    return job;
  }

  private async attempt(job: ChallengeJob, detection: Detection): Promise<ChallengeJob> {
    if (detection.kind === 'interstitial') return job;
    if (detection.frame) this.frames.set(job.id, detection.frame); else this.frames.delete(job.id);
    if (detection.local === false) return this.requireAi(job, detection.detail);
    if (job.ocrAttempts < this.config.challenge.maxOcrAttempts) {
      const host = this.solverHost();
      if (detection.kind === 'text_image') return runOcrAttempt(host, job);
      if (detection.kind === 'slider') return runLocalAttempt(host, job, () => solveSliderChallenge(host, job));
      if (detection.kind === 'click_sequence') return runLocalAttempt(host, job, () => solveClicksChallenge(host, job, detection));
    }
    return this.requireAi(job, detection.kind === 'interactive' ? 'Challenge type requires AI recovery' : 'Local attempt budget used up');
  }

  private async reevaluate(job: ChallengeJob, page: Page, facts?: PageFacts): Promise<'kept' | 'gone' | 'left'> {
    const url = page.url();
    if (this.cockpit(url) || originOf(url) !== job.origin) {
      this.transition(job, 'resolved_unverified', `The tab left ${job.origin} (now at ${originOf(url) || 'no address'}) before the challenge was reported solved; verify the business result`);
      return 'left';
    }
    const detection = await this.detectSafely(page, { facts, frames: true });
    if (detection === undefined || detection?.unread) this.probes.delete(job.pageId);
    if (detection === undefined) return 'kept';
    if (!detection) {
      this.transition(job, 'resolved_unverified', 'The challenge signals are no longer on the page (checked again after it changed); verify the business result');
      return 'gone';
    }
    job.updatedAt = new Date().toISOString();
    job.checkpointUrl = url;
    this.runtime.audit.record({ pageId: job.pageId, action: 'challenge.still_present', status: 'info', detail: { jobId: job.id, kind: job.kind, seen: detection.kind, state: job.status } });
    if (job.kind === 'interactive' && detection.kind !== 'interactive') {
      this.runtime.audit.record({ pageId: job.pageId, action: 'challenge.reclassified', status: 'info', detail: { jobId: job.id, from: job.kind, to: detection.kind } });
      job.kind = detection.kind;
      // What it is does not depend on whose turn it is; a local attempt does.
      if (job.status !== 'human_required' && job.ocrAttempts < this.config.challenge.maxOcrAttempts) await this.attempt(job, detection);
    }
    return 'kept';
  }

  async recheck(pageId: number): Promise<ChallengeSummary | undefined> {
    const before = this.activeForPage(pageId);
    const was = before ? `${before.status}|${before.updatedAt}` : '';
    try {
      const page = await this.runtime.getPage(pageId);
      const open = this.isOpen(before);
      if (open || !this.cockpit(page.url())) {
        // Every look at a page waits for this one, so a page that does not answer must not hold them all.
        const facts = await bounded(this.facts(page.mainFrame()), 3000);
        const key = probeKey(page.url(), facts);
        if (key !== this.probes.get(pageId) || await this.drewMore(before, pageId, page, facts)) {
          this.probes.set(pageId, key);
          if (open || worthChecking(facts)) await this.onSettled(pageId, facts);
        }
      }
    } catch { /* between documents, or the tab went away */ }
    const job = this.activeForPage(pageId);
    if (!job) return undefined;
    return this.isOpen(job) || job !== before || `${job.status}|${job.updatedAt}` !== was ? challengeSummary(job) : undefined;
  }

  /**
   * `interactive` says that no known widget was found, which holds only for what had been drawn by then. So does "no
   * challenge" where a frame stands: the page around it stays as it is when the frame fills itself (#364, #437).
   */
  private async drewMore(job: ChallengeJob | undefined, pageId: number, page: Page, facts: PageFacts): Promise<boolean> {
    const again = job && this.isOpen(job) ? job.kind === 'interactive' && job.status !== 'human_takeover' : (facts.knownFrame || facts.frames > 0) && job?.checkpointUrl !== page.url();
    return again && await renderState(page, facts) !== this.drawn.get(pageId);
  }

  private isOpen(job: ChallengeJob | undefined): boolean { return !!job && OPEN.includes(job.status); }
  private cockpit(url: string): boolean { return url.startsWith(`http://${this.config.server.host}:${this.config.server.port}/`); }
  private async facts(frame: Frame): Promise<PageFacts> { return await frame.evaluate(FACTS) as PageFacts; }

  prepare(reason: 'agent' | 'startup' = 'agent'): void {
    const policy = this.config.challenge.ocrPrewarm ?? 'agent';
    if (policy === false || policy === 'off') return;
    if (reason === 'startup' && policy !== 'startup' && policy !== true) return;
    try {
      const provider = this.capabilities.get(this.config.capabilities.challengeOcr) as unknown as { warm?: () => Promise<void> };
      void provider.warm?.();
    } catch { /* missing provider reported on use */ }
  }

  /** Challenges somebody still works on, for the process that goes on after a planned restart (#142). */
  remember(): ChallengeJob[] { return this.list().filter(job => this.isOpen(job)); }
  recall(jobs: ChallengeJob[]): void { for (const job of jobs) { this.jobs.set(job.id, job); this.byPage.set(job.pageId, job.id); } }

  list(): ChallengeJob[] { return [...this.jobs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)); }
  get(id: string): ChallengeJob { const job = this.jobs.get(id); if (!job) throw new Error(`Unknown challenge job: ${id}`); return job; }

  async waitPassed(pageId: number, timeout = 10_000, signal?: AbortSignal) {
    const start = Date.now();
    let title = '';
    return this.runtime.waitOn(pageId, async page => {
      do {
        signal?.throwIfAborted();
        const checked = await bounded((async () => {
          const facts = await this.facts(page.mainFrame());
          const detection = this.cockpit(page.url()) ? null : await this.detectSafely(page, { facts });
          return { facts, detection };
        })(), Math.max(30, timeout - (Date.now() - start))).catch(() => undefined);
        if (checked) {
          const { facts, detection } = checked;
          title = facts.title;
          const job = this.activeForPage(pageId);
          if (detection === null) {
            if (job && this.isOpen(job)) this.transition(job, 'resolved_unverified', 'Challenge signals disappeared; verify the business result');
            return { matched: true, page: pageId, waitedMs: Date.now() - start, url: page.url(), title: facts.title };
          }
          if (detection?.kind === 'interstitial' && !this.isOpen(job)) this.registerJob(pageId, page, detection);
        }
        const remaining = timeout - (Date.now() - start);
        if (remaining <= 0) break;
        await delay(Math.min(remaining, 150), undefined, { signal });
      } while (!page.isClosed());
      const job = this.activeForPage(pageId);
      if (job && this.isOpen(job) && job.kind === 'interstitial' && job.status === 'detected') this.transition(job, 'human_required', 'An interstitial is still present and may need a person.');
      return { matched: false, page: pageId, waitedMs: Date.now() - start, url: page.url(), title, note: 'A person may need to complete this challenge once.', challenge: job ? challengeSummary(job) : undefined };
    });
  }

  bindHumanHelp(): void {
    this.runtime.humanHelp?.on('change', request => {
      if (!request.challengeId || (request.status !== 'resolved' && request.status !== 'cancelled')) return;
      const job = this.jobs.get(request.challengeId);
      if (!job || !this.isOpen(job)) return;
      this.transition(job, request.status === 'resolved' ? 'resolved_unverified' : 'cancelled', request.note ?? 'Human help ended');
      // The person says it is done, and an unchanged page would not be looked at again: the next look finds out.
      if (request.status === 'resolved') this.probes.delete(job.pageId);
    });
  }

  async command(action: 'list' | 'status' | 'ai_failed' | 'ai_resolved' | 'human_start' | 'human_complete' | 'cancel', id?: string, detail?: string): Promise<unknown> {
    if (action === 'list') return this.list();
    const job = this.get(id ?? '');
    if (action === 'status') return job;
    if (action === 'ai_failed') {
      job.aiAttempts += 1;
      if (job.aiAttempts >= this.config.challenge.maxAiAttempts) this.transition(job, 'human_required', detail || 'AI recovery budget exhausted');
      else this.transition(job, 'ai_recovery_required', detail || 'AI recovery attempt failed');
      return job;
    }
    if (action === 'ai_resolved') { this.transition(job, 'resolved_unverified', detail || 'AI reported challenge resolved; business result still requires verification'); return job; }
    if (action === 'human_start') { this.transition(job, 'human_takeover', detail || 'Automation paused for human takeover'); return job; }
    if (action === 'human_complete') {
      const page = await this.runtime.getPage(job.pageId);
      if (new URL(page.url()).origin !== job.origin) { this.transition(job, 'failed', 'Origin changed during takeover; checkpoint invalidated'); throw new Error('Origin changed; checkpoint invalidated'); }
      this.transition(job, 'resolved_unverified', detail || 'Human completed challenge; verify the business result before continuing');
      return job;
    }
    this.transition(job, 'cancelled', detail || 'Cancelled');
    return job;
  }

  requireAi(job: ChallengeJob, detail: string): ChallengeJob {
    if (job.aiAttempts >= this.config.challenge.maxAiAttempts) this.transition(job, 'human_required', detail);
    else this.transition(job, 'ai_recovery_required', detail);
    return job;
  }

  transition(job: ChallengeJob, status: ChallengeJob['status'], detail: string): void {
    if (job.status === 'cancelled') return;
    job.status = status;
    job.detail = detail;
    job.updatedAt = new Date().toISOString();
    this.runtime.audit.record({ pageId: job.pageId, action: `challenge.${status}`, status: status === 'failed' ? 'failure' : 'info', detail: { jobId: job.id, reason: detail, ocrAttempts: job.ocrAttempts, aiAttempts: job.aiAttempts } });
    const help = this.runtime.humanHelp;
    if (!help) return;
    if (status === 'human_required' || status === 'human_takeover') {
      const taskId = currentActor()?.taskId ?? this.runtime.tabOwnership.get(job.pageId)?.taskId;
      const task = taskId && this.runtime.tasks?.get(taskId);
      if (task && (task.status === 'working' || task.status === 'waiting_human')) help.request(task.id, { kind: 'captcha', reason: detail, page: job.pageId }, job.id);
    } else if (!OPEN.includes(status)) {
      const item = help.byChallenge(job.id);
      if (item) help.finish(item.id, status === 'resolved_unverified' ? 'resolved' : 'cancelled', detail);
    }
  }

  private activeForPage(pageId: number): ChallengeJob | undefined {
    const id = this.byPage.get(pageId);
    return id ? this.jobs.get(id) : undefined;
  }

  private assertAutomationAllowed(pageId: number, asking = false): void {
    const job = this.activeForPage(pageId);
    if (job && ['human_required', 'human_takeover'].includes(job.status)) {
      if (!asking) this.runtime.audit.record({ pageId, action: 'challenge.automation_blocked', status: 'failure', detail: { jobId: job.id, state: job.status } });
      throw new Error(`Page is paused for human challenge recovery (job ${job.id}); automated writes are blocked`);
    }
  }

  async detectSafely(page: Page, options: { facts?: PageFacts; frames?: boolean; clear?: boolean } = {}): Promise<Detection | null | undefined> {
    try { return await this.detect(page, options); }
    catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (!/Execution context was destroyed|Target closed|navigation/i.test(detail)) throw error;
      if (page.isClosed()) return undefined;
      await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => undefined);
      try { return await this.detect(page, { frames: options.frames }); }
      catch (retryError) {
        this.runtime.audit.record({ action: 'challenge.detection_deferred', status: 'info', detail: { reason: retryError instanceof Error ? retryError.message.slice(0, 200) : String(retryError).slice(0, 200) } });
        return undefined;
      }
    }
  }

  /** `clear`: the frames are as they were when nothing was found in them. */
  private async detect(page: Page, options: { facts?: PageFacts; frames?: boolean; clear?: boolean } = {}): Promise<Detection | null | undefined> {
    const interstitial = (facts?: PageFacts): Detection | undefined => facts && waitingPage(facts)
      ? { kind: 'interstitial', hasImage: false, hasInput: false, hasSubmit: false, local: false, detail: 'Turnstile or Cloudflare interstitial detected' } : undefined;
    const knownInterstitial = interstitial(options.facts);
    if (knownInterstitial) return knownInterstitial;
    const found = await detectWidgetOnTarget(page, false);
    if (found) return found;
    const facts = options.facts ?? await this.facts(page.mainFrame());
    const discovered = interstitial(facts);
    if (discovered) return discovered;
    const isChallenge = challengePage(facts);
    // Every frame in sight is asked, whatever stands around it: a check beside the form for a code is in a frame more often than not.
    // As they were when nothing was found in them, that stands, also where the page speaks of a check and a frame has the form.
    if (options.clear && !checkStands(facts)) return null;
    const inside: PageFacts[] = [], look = async (frame: Frame) => { const said = await this.facts(frame); inside.push(said); return said; };
    const inFrames = options.frames || facts.frames > 0 ? await detectInFrames(page, look, isChallenge, facts) : null;
    if (inFrames && inFrames.kind !== 'interactive') return inFrames;
    // The page only says it, and what it speaks of is a form in one of its frames.
    if (isChallenge && inFrames === null && !checkStands(facts) && inside.some(ordinaryForm)) return null;
    if (isChallenge) return { kind: 'interactive', hasImage: false, hasInput: facts.field, hasSubmit: false, ...(inFrames === undefined || inFrames?.unread ? { unread: true } : {}), detail: 'Interactive or unrecognized challenge signal detected' };
    return inFrames;
  }
}
