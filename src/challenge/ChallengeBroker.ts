import { randomUUID } from 'node:crypto';
import type { Frame, Page } from 'playwright-core';
import type { AppConfig, ChallengeJob, ChallengeStatus, ChallengeSummary } from '../types.js';
import { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { redactUrl } from '../audit/AuditLog.js';
import type { CapabilityRegistry } from '../capabilities/CapabilityRegistry.js';
import type { PointerActor } from '../browser/InputActor.js';
import { dragTo, nudge, release } from '../browser/HumanDrag.js';
import { hasVision, type ChallengeVision, type Region } from './DdddOcrWorker.js';
import { setTimeout as delay } from 'node:timers/promises';
import { currentActor } from '../audit/Actor.js';

const INTERSTITIAL_TITLE = /^\s*(?:just a moment|\u8bf7\u7a0d\u5019)[\s.!\u2026\u3002]*$/i;
const INTERSTITIAL_SELECTOR = '.cf-turnstile, #cf-turnstile, iframe[src^="https://challenges.cloudflare.com/"]';

interface Detection {
  kind: ChallengeJob['kind'];
  hasImage: boolean;
  hasInput: boolean;
  hasSubmit: boolean;
  detail: string;
  /** Click targets the page spells out as text ("click 猫 山 水 in order"), so no OCR of the prompt is needed. */
  tokens?: string[];
  /** The frame the widget was found in (its marks live in that document); left out, the page's own document. */
  frame?: Frame;
  /** A widget Waymark recognises but does not solve locally (the reason goes to the AI as the job's detail). */
  local?: false;
}

type Box = { x: number; y: number; width: number; height: number };
const MARKS = ['image', 'input', 'submit', 'handle', 'bg', 'piece', 'prompt', 'canvas', 'confirm'];
const mark = (name: string) => `[data-agent-challenge-${name}]`;
const b64 = (buffer: Buffer) => buffer.toString('base64');
/** Pixel width of a PNG, to map frame pixels back to CSS pixels on high-DPI screens. */
const pngWidth = (png: Buffer) => png.readUInt32BE(16);
const sleep = (page: Page, min: number, max: number) => page.waitForTimeout(min + Math.random() * (max - min));

/** Words of a verification page (captcha, 人机验证, 安全验证, 验证码, 完成验证, ...): the cheap look and the full detect share them. */
const SIGNAL = 'captcha|\\u4eba\\u673a\\u9a8c\\u8bc1|\\u5b89\\u5168\\u9a8c\\u8bc1|\\u9a8c\\u8bc1\\u7801|\\u5b8c\\u6210\\u9a8c\\u8bc1|verify you are human|security check';
const KNOWN_FRAME = 'iframe[src*="captcha"],iframe[src*="recaptcha"],iframe[src*="hcaptcha"],iframe[src*="turnstile"]';
/** Containers that only challenge widgets use (captcha, GeeTest, NetEase Yidun, Aliyun nc_, vcode, slide-verify ...). */
const WIDGET = '[class*="captcha" i],[id*="captcha" i],[class*="geetest" i],[id*="geetest" i],[class*="yidun" i],[class*="nc_wrapper" i],[id^="nc_" i],[class*="vcode" i],[id*="vcode" i],[class*="slide-verify" i],[class*="slider-verify" i],[class*="verify-slider" i],[class*="verify-box" i]';
/** Text of a page that is the challenge and little else (Baidu's 安全验证 page, a "Just a moment" interstitial). */
const SHORT_PAGE = 1000;
/** A page whose title is the challenge's name may carry some more text (help, footer) and still be the challenge. */
const TITLED_PAGE = 5000;
/** A document with this little text may have moved its content (and the challenge) into a frame. */
const NEARLY_EMPTY = 200;
const OPEN: ChallengeStatus[] = ['detected', 'ocr_running', 'ai_recovery_required', 'human_required', 'human_takeover'];

/** What one cheap evaluate tells about a document: title, text length, challenge words, fields, widgets and frames. */
export interface PageFacts { title: string; length: number; textSignal: boolean; field: boolean; widget: boolean; knownFrame: boolean; frames: number; interstitial?: boolean }

const FACTS = `(() => {
  const signal = /${SIGNAL}/i;
  const text = document.body ? document.body.innerText || '' : '';
  const shown = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 20 && r.height > 10 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05; };
  return {
    title: (document.title || '').slice(0, 200), length: text.length, textSignal: signal.test(text.slice(0, 50000)),
    field: !!document.querySelector('input[name*="captcha" i],input[id*="captcha" i],input[placeholder*="captcha" i],input[placeholder*="\\u9a8c\\u8bc1\\u7801"]'),
    widget: Array.from(document.querySelectorAll(${JSON.stringify(WIDGET)})).slice(0, 20).some(shown),
    knownFrame: !!document.querySelector(${JSON.stringify(KNOWN_FRAME)}),
    interstitial: !!document.querySelector(${JSON.stringify(INTERSTITIAL_SELECTOR)}),
    frames: document.querySelectorAll('iframe,frame').length
  };
})()`;

/** The title is the challenge's name ("百度安全验证", "安全验证 - 豆瓣", "Security check"), not an article about one. */
export function titleNamesChallenge(title: string): boolean {
  const hit = new RegExp(SIGNAL, 'i').exec(title);
  return !!hit && title.replace(hit[0], '').replace(/[\s\p{P}\p{S}]/gu, '').length <= 8;
}

/**
 * Tencent captcha's newer drag_ele template (captcha.gtimg.com/.../drag_ele.*.html): pieces on a generated picture, two
 * triangular cut-outs instead of one gap, so the local gap matching made for classic one-gap puzzles does not apply.
 * Recognised so it goes straight to the AI (with act drag) or a person instead of a local attempt bound to fail (#18).
 */
export function tencentDragTemplate(url: string): boolean {
  try {
    const parsed = new URL(url);
    return /(^|\.)captcha\.gtimg\.com$/i.test(parsed.hostname) && /drag_ele/i.test(parsed.pathname);
  } catch { return false; }
}

/** The address of a frame says it is a challenge provider's (reCAPTCHA, hCaptcha, Turnstile, GeeTest, any captcha path). */
export function challengeFrameUrl(url: string): boolean {
  return /captcha|recaptcha|hcaptcha|turnstile|geetest/i.test(url);
}

/**
 * Is a page with challenge words a verification page, or an ordinary page that mentions them (an article about 验证码,
 * a help page)? The words alone count on a short page only; a longer one needs a visible challenge widget, or a title
 * that is the challenge's name and a modest length. A known challenge frame (reCAPTCHA, hCaptcha, Turnstile) counts.
 */
export function challengePage(facts: PageFacts): boolean {
  if (facts.knownFrame) return true;
  const titled = titleNamesChallenge(facts.title);
  if (!facts.textSignal && !titled) return false;
  if (facts.widget || facts.length <= SHORT_PAGE) return true;
  return titled && facts.length <= TITLED_PAGE;
}

/** Worth the full detect: some sign of a challenge, or an empty document with frames (the challenge may be inside). */
export function worthChecking(facts: PageFacts): boolean {
  return facts.interstitial || INTERSTITIAL_TITLE.test(facts.title) || facts.textSignal || new RegExp(SIGNAL, 'i').test(facts.title) || facts.field || facts.widget || facts.knownFrame || (facts.length <= NEARLY_EMPTY && facts.frames > 0);
}

/** What has to change before a read or snapshot looks again: address, title, signs, frames, text length in steps of 64. */
export function probeKey(url: string, facts: PageFacts): string {
  return [url, facts.title, facts.textSignal, facts.field, facts.widget, facts.knownFrame, facts.interstitial, facts.frames, Math.floor(facts.length / 64)].join('\n');
}

/** A job as an agent is told about it with its read or snapshot: what it is and what to do next. */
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

const originOf = (url: string) => { try { return new URL(url).origin; } catch { return ''; } };
const bounded = <T>(work: Promise<T>, ms: number) => new Promise<T>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
  timer.unref?.();
  work.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
});

export class ChallengeBroker {
  private jobs = new Map<string, ChallengeJob>();
  private byPage = new Map<number, string>();
  /** Per page, what the page looked like at the last check (probeKey): an unchanged page is not checked again. */
  private probes = new Map<number, string>();
  /** Per job, the frame its widget was found in: the local attempt marks, reads and finds the widget there. */
  private frames = new Map<string, Frame>();


  constructor(private runtime: BrowserRuntime, private config: AppConfig, private capabilities: CapabilityRegistry) {
    runtime.setAutomationGuard(pageId => this.assertAutomationAllowed(pageId));
    runtime.setSettledHook(pageId => this.onSettled(pageId));
    runtime.setRecheckHook(pageId => this.recheck(pageId), pageId => this.isOpen(this.activeForPage(pageId)));
  }

  /**
   * After a navigation or an action settles (and from recheck). A job still open on the page is checked against it
   * again instead of standing in the way for good; without one, the page is looked at for a new challenge.
   */
  async onSettled(pageId: number, known?: PageFacts): Promise<ChallengeJob | null> {
    const existing = this.activeForPage(pageId);
    // Someone is on it already: a person holds the page, or a local attempt runs in another call.
    if (existing && (existing.status === 'human_takeover' || existing.status === 'ocr_running')) return existing;
    const page = await this.runtime.getPage(pageId);
    const facts = known ?? await this.facts(page.mainFrame()).catch(() => undefined);
    if (facts) this.probes.set(pageId, probeKey(page.url(), facts));
    let closed: ChallengeJob | undefined;
    if (existing && this.isOpen(existing)) {
      const outcome = await this.reevaluate(existing, page, facts);
      if (outcome !== 'left') return existing;
      closed = existing;
    }
    // The local cockpit pages talk about CAPTCHAs themselves; never treat them as a challenge.
    if (this.cockpit(page.url())) return closed ?? null;
    const detection = await this.detectSafely(page, { facts });
    if (!detection) return closed ?? null;
    const concurrent = this.activeForPage(pageId);
    if (concurrent && this.isOpen(concurrent)) return concurrent;
    return this.attempt(this.registerJob(pageId, page, detection), detection);
  }

  private registerJob(pageId: number, page: Page, detection: Detection): ChallengeJob {
    const now = new Date().toISOString();
    const job: ChallengeJob = {
      id: randomUUID(), pageId, origin: new URL(page.url()).origin, kind: detection.kind,
      status: 'detected', createdAt: now, updatedAt: now, ocrAttempts: 0, aiAttempts: 0,
      checkpointActionId: this.runtime.lastSuccessfulActionId(), checkpointUrl: page.url(), detail: detection.detail
    };
    this.jobs.set(job.id, job);
    this.byPage.set(pageId, job.id);
    this.runtime.audit.record({ pageId, action: 'challenge.detected', status: 'info', detail: { jobId: job.id, kind: job.kind, origin: job.origin, checkpointActionId: job.checkpointActionId } });
    return job;
  }

  /** Local attempt where one fits and the budget allows, else the job goes to the AI. */
  private async attempt(job: ChallengeJob, detection: Detection): Promise<ChallengeJob> {
    if (detection.kind === 'interstitial') return job;
    if (detection.frame) this.frames.set(job.id, detection.frame); else this.frames.delete(job.id);
    if (detection.local === false) return this.requireAi(job, detection.detail);
    if (job.ocrAttempts < this.config.challenge.maxOcrAttempts) {
      if (detection.kind === 'text_image') return this.runOcr(job);
      if (detection.kind === 'slider') return this.runLocal(job, () => this.solveSlider(job));
      if (detection.kind === 'click_sequence') return this.runLocal(job, () => this.solveClicks(job, detection));
    }
    return this.requireAi(job, detection.kind === 'interactive' ? 'Challenge type requires AI recovery' : 'Local attempt budget used up');
  }

  /**
   * An open job meets its page again. The page decides: the challenge signals are gone -> resolved_unverified; they
   * are still there -> the job stays, with the new time and address (and a widget that has finished rendering since
   * is tried locally once); the tab has left the challenge's origin -> the job is closed, so it never blocks the next site.
   */
  private async reevaluate(job: ChallengeJob, page: Page, facts?: PageFacts): Promise<'kept' | 'gone' | 'left'> {
    const url = page.url();
    if (this.cockpit(url) || originOf(url) !== job.origin) {
      this.transition(job, 'resolved_unverified', `The tab left ${job.origin} (now at ${originOf(url) || 'no address'}) before the challenge was reported solved; verify the business result`);
      return 'left';
    }
    const detection = await this.detectSafely(page, { facts, frames: true });
    // The page could not be looked at (between documents): change nothing.
    if (detection === undefined) return 'kept';
    if (!detection) {
      this.transition(job, 'resolved_unverified', 'The challenge signals are no longer on the page (checked again after it changed); verify the business result');
      return 'gone';
    }
    job.updatedAt = new Date().toISOString();
    job.checkpointUrl = url;
    this.runtime.audit.record({ pageId: job.pageId, action: 'challenge.still_present', status: 'info', detail: { jobId: job.id, kind: job.kind, seen: detection.kind, state: job.status } });
    if (job.kind === 'interactive' && detection.kind !== 'interactive' && job.status !== 'human_required' && job.ocrAttempts < this.config.challenge.maxOcrAttempts) {
      this.runtime.audit.record({ pageId: job.pageId, action: 'challenge.reclassified', status: 'info', detail: { jobId: job.id, from: job.kind, to: detection.kind } });
      job.kind = detection.kind;
      await this.attempt(job, detection);
    }
    return 'kept';
  }

  /**
   * Before a read, a snapshot or an action: one cheap evaluate (title, text length, challenge words, fields, frames).
   * Only when that changed since the last look, and shows a sign of a challenge (or a job is open on the page), does
   * the full check of onSettled run. So a verification that a script draws after the page settled (a slider inserted
   * later, the title turned into 安全验证 on the same address) is found at the agent's next call, and an unchanged
   * page costs one small evaluate. Returns what the agent is told: the page's job while it is open, or one this check
   * just closed. A check never fails the agent's call.
   */
  async recheck(pageId: number): Promise<ChallengeSummary | undefined> {
    const before = this.activeForPage(pageId);
    const was = before ? `${before.status}|${before.updatedAt}` : '';
    try {
      const page = await this.runtime.getPage(pageId);
      const open = this.isOpen(before);
      if (open || !this.cockpit(page.url())) {
        const facts = await this.facts(page.mainFrame());
        const key = probeKey(page.url(), facts);
        if (key !== this.probes.get(pageId)) {
          this.probes.set(pageId, key);
          if (open || worthChecking(facts)) await this.onSettled(pageId, facts);
        }
      }
    } catch { /* between documents, or the tab went away: the call goes on and the next one looks again */ }
    const job = this.activeForPage(pageId);
    if (!job) return undefined;
    return this.isOpen(job) || job !== before || `${job.status}|${job.updatedAt}` !== was ? challengeSummary(job) : undefined;
  }

  private isOpen(job: ChallengeJob | undefined): boolean { return !!job && OPEN.includes(job.status); }
  private cockpit(url: string): boolean { return url.startsWith(`http://${this.config.server.host}:${this.config.server.port}/`); }
  private async facts(frame: Frame): Promise<PageFacts> { return await frame.evaluate(FACTS) as PageFacts; }

  /** Get the local OCR model ready ahead of need (background, never blocks the caller). */
  prepare(reason: 'agent' | 'startup' = 'agent'): void {
    const policy = this.config.challenge.ocrPrewarm ?? 'agent';
    if (policy === false || policy === 'off') return;
    if (reason === 'startup' && policy !== 'startup' && policy !== true) return;
    try {
      const provider = this.capabilities.get(this.config.capabilities.challengeOcr) as unknown as { warm?: () => Promise<void> };
      void provider.warm?.();
    } catch { /* a missing provider is reported when it is used */ }
  }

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
      if (job && this.isOpen(job)) this.transition(job, request.status === 'resolved' ? 'resolved_unverified' : 'cancelled', request.note ?? 'Human help ended');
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

  private async runOcr(job: ChallengeJob): Promise<ChallengeJob> {
    job.ocrAttempts += 1;
    this.transition(job, 'ocr_running', 'Local ddddocr attempt started');
    try {
      const page = await this.runtime.getPage(job.pageId);
      const scope = this.scope(job, page);
      const image = scope.locator('[data-agent-challenge-image]').first();
      const input = scope.locator('[data-agent-challenge-input]').first();
      if (!await image.count() || !await input.count()) return this.requireAi(job, 'Challenge elements changed before OCR');
      const bytes = await image.screenshot({ type: 'png' });
      const frames = await this.sampleIfAnimated(page, image, bytes);
      const provider = this.vision();
      const result = frames.length > 1 && provider
        ? await provider.vision('classify_frames', { frames: frames.map(b64) })
        : await this.capabilities.invoke<Buffer, { text: string }>(this.config.capabilities.challengeOcr, bytes);
      if (frames.length > 1) this.observed(job, { frames: frames.length, keyframes: (result as { keyframes?: number }).keyframes, method: provider ? 'merged-frames' : 'first-frame' });
      const answer = result.text.replace(/\s+/g, '').trim();
      if (!answer) return this.requireAi(job, 'OCR returned an empty answer');
      await input.fill(answer);
      this.runtime.audit.record({ pageId: job.pageId, action: 'challenge.ocr_filled', status: 'info', detail: { jobId: job.id, answerLength: answer.length }, capabilities: [this.capabilities.get(this.config.capabilities.challengeOcr).manifest] });
      if (!this.config.challenge.autoSubmit) return this.requireAi(job, 'OCR answer filled; automatic submit disabled');
      const submit = scope.locator('[data-agent-challenge-submit]').first();
      if (await submit.count()) await submit.click();
      else await input.press('Enter');
      await page.waitForTimeout(this.config.browser.settleMs);
      const remaining = await this.detectSafely(page, { frames: scope !== page });
      if (!remaining) {
        this.transition(job, 'resolved_unverified', 'Challenge disappeared after OCR; verify the business result');
      } else {
        this.requireAi(job, 'Challenge remains after the single OCR attempt');
      }
      return job;
    } catch (error) {
      return this.requireAi(job, `OCR unavailable or failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private vision(): ChallengeVision | undefined {
    const provider = this.capabilities.get(this.config.capabilities.challengeOcr);
    return hasVision(provider) ? provider : undefined;
  }

  private pointer(): PointerActor { return this.capabilities.get(this.config.capabilities.pointer) as unknown as PointerActor; }

  /** Records what the input layer showed ddddocr (frame counts, method, regions), never the answer. */
  private observed(job: ChallengeJob, detail: Record<string, unknown>): void {
    this.runtime.audit.record({ pageId: job.pageId, action: 'challenge.input', status: 'info', detail: { jobId: job.id, kind: job.kind, ...detail } });
  }

  /** A text image that changes over time (blinking or one character at a time): frames over the sample window. */
  private async sampleIfAnimated(page: Page, image: ReturnType<Page['locator']>, first: Buffer): Promise<Buffer[]> {
    await page.waitForTimeout(150);
    const second = await image.screenshot({ type: 'png' }).catch(() => first);
    if (second.equals(first)) return [first];
    const frames = [first, second];
    const until = Date.now() + this.sampleMs() / 2;
    while (Date.now() < until && frames.length < 40) {
      await page.waitForTimeout(this.config.challenge.frameIntervalMs ?? 100);
      frames.push(await image.screenshot({ type: 'png' }));
    }
    return frames;
  }

  private sampleMs(): number { return this.config.challenge.sampleMs ?? 4000; }

  private async runLocal(job: ChallengeJob, solve: () => Promise<string | null>): Promise<ChallengeJob> {
    if (!this.config.challenge.autoSubmit) return this.requireAi(job, 'Automatic solving disabled');
    const provider = this.vision();
    if (!provider) return this.requireAi(job, `The ${this.config.capabilities.challengeOcr} provider reads text only`);
    job.ocrAttempts += 1;
    void provider.vision('prepare', { kind: job.kind }).catch(() => undefined);
    this.transition(job, 'ocr_running', `Local ddddocr ${job.kind === 'slider' ? 'slider' : 'ordered-click'} attempt started`);
    const page = await this.runtime.getPage(job.pageId);
    try {
      const failure = await solve();
      if (failure) return this.requireAi(job, failure);
      await page.waitForTimeout(Math.max(this.config.browser.settleMs, 600));
      const remaining = await this.detectSafely(page, { frames: this.frames.has(job.id) });
      if (!remaining) this.transition(job, 'resolved_unverified', `Challenge disappeared after OCR ${job.kind === 'slider' ? 'slider drag' : 'ordered clicks'}; verify the business result`);
      else this.requireAi(job, `Challenge remains after the local ${job.kind === 'slider' ? 'slider' : 'ordered-click'} attempt`);
      return job;
    } catch (error) {
      await page.mouse.up().catch(() => undefined);
      return this.requireAi(job, `Local ${job.kind} attempt failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Where a job's widget lives: the frame it was found in, or the page's own document. Locators in a frame report boxes
   * in the page's viewport, so screenshots (clip) and the mouse stay on the page; only finding and marking move.
   */
  private scope(job: ChallengeJob, page: Page): Page | Frame {
    const frame = this.frames.get(job.id);
    if (!frame) return page;
    if (frame.isDetached()) throw new Error('The challenge frame went away');
    return frame;
  }

  /**
   * A box a script measured with getBoundingClientRect, in the page's viewport: inside a frame the script measures from
   * the frame's own top left corner, so the frame's content box (where it sits on the page, plus border and padding) is
   * added. Locators need none of this: Playwright reports their boxes in the page's viewport already.
   */
  private async viewportBox(scope: Page | Frame, script: string): Promise<Box | null> {
    const box = await scope.evaluate(script) as Box | null;
    if (!box || !('parentFrame' in scope) || !scope.parentFrame()) return box;
    const element = await scope.frameElement();
    try {
      const outer = await element.boundingBox();
      if (!outer) return null;
      const inset = await element.evaluate(el => { const style = getComputedStyle(el as Element); return { x: parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft), y: parseFloat(style.borderTopWidth) + parseFloat(style.paddingTop) }; });
      return { ...box, x: box.x + outer.x + inset.x, y: box.y + outer.y + inset.y };
    } finally { await element.dispose().catch(() => undefined); }
  }

  private async box(page: Page | Frame, name: string): Promise<Box | null> {
    const locator = page.locator(mark(name)).first();
    if (!await locator.count()) return null;
    const box = await locator.boundingBox();
    return box && box.width > 2 && box.height > 2 ? box : null;
  }

  private async shot(page: Page, clip: Box): Promise<Buffer> { return await page.screenshot({ type: 'png', clip }); }

  /**
   * Slider puzzles. Many show the gap (and often the piece) only while the pointer is on the handle or holding it,
   * so one screenshot of the idle widget has nothing to match. The handle is approached and held the way a person
   * does it, frames are taken before and while holding, and what the press revealed locates the piece and the gap.
   */
  private async solveSlider(job: ChallengeJob): Promise<string | null> {
    const page = await this.runtime.getPage(job.pageId);
    const scope = this.scope(job, page);
    const vision = this.vision()!;
    const pointer = this.pointer();
    await scope.locator(mark('handle')).first().scrollIntoViewIfNeeded().catch(() => undefined);
    const handle = await this.box(scope, 'handle');
    if (!handle) return 'Slider handle disappeared';
    const idleBg = await this.box(scope, 'bg');
    const idleFrame = idleBg ? await this.shot(page, idleBg) : null;
    const grip = { x: handle.x + handle.width * (0.35 + Math.random() * 0.3), y: handle.y + handle.height * (0.35 + Math.random() * 0.3) };
    await pointer.move({ page, x: grip.x, y: grip.y }, 'click');
    await sleep(page, 220, 420);
    await this.markSlider(scope);
    const bg = await this.box(scope, 'bg');
    if (!bg) return 'No slider image appeared on hover';
    const hoverFrame = await this.shot(page, bg);
    await page.mouse.down();
    await sleep(page, 260, 420);
    const scale = bg.width / pngWidth(hoverFrame);
    const plausible = (r: Region) => r.h > bg.height / scale * 0.12 && r.h < bg.height / scale * 0.9 && r.w > bg.width / scale * 0.06 && r.w < bg.width / scale * 0.45;
    // Keep holding and looking for up to three rounds: some widgets draw the gap a moment after the press.
    let held: Buffer[] = [], found: Array<Region & { area: number }> = [], regions: Region[] = [], rounds = 0;
    while (rounds < 3 && !regions.length) {
      if (rounds++) await page.waitForTimeout(250);
      held = [];
      for (let i = 0; i < 3; i++) { held.push(await this.shot(page, bg)); await page.waitForTimeout(90); }
      found = (await vision.vision('reveal', { before: b64(hoverFrame), frames: held.map(b64) })).regions;
      regions = found.filter(plausible);
    }
    let revealedBy = 'press';
    if (!regions.length && idleFrame && idleBg && idleBg.width === bg.width && idleBg.height === bg.height) {
      found = (await vision.vision('reveal', { before: b64(idleFrame), frames: held.map(b64) })).regions;
      regions = found.filter(plausible);
      revealedBy = 'hover';
    }
    const pieceBox = await this.box(scope, 'piece');
    let pieceX: number | undefined, gapX: number | undefined;
    if (regions.length >= 2) {
      const sorted = [...regions].sort((a, b) => a.x - b.x);
      const piece = sorted[0];
      const gap = sorted.slice(1).sort((a, b) => Math.abs(a.w - piece.w) + Math.abs(a.h - piece.h) - (Math.abs(b.w - piece.w) + Math.abs(b.h - piece.h)))[0];
      pieceX = piece.x * scale; gapX = gap.x * scale;
    } else if (regions.length === 1) {
      gapX = regions[0].x * scale;
      pieceX = pieceBox ? pieceBox.x - bg.x : Math.max(0, handle.x - bg.x);
    } else if (pieceBox) {
      revealedBy = 'none';
      const piece = await scope.locator(mark('piece')).first().screenshot({ type: 'png' });
      const background = await this.shot(page, bg);
      const target = (await vision.vision('slide_match', { piece: b64(piece), background: b64(background) })).target;
      if (target?.length) { gapX = target[0] * scale; pieceX = pieceBox.x - bg.x; }
    }
    this.observed(job, { frames: rounds * held.length + 1 + (idleFrame ? 1 : 0), rounds, revealedBy, regions: regions.length, changed: found.map(r => `${r.w}x${r.h}`), piece: pieceBox ? 'element' : 'drawn' });
    if (pieceX === undefined || gapX === undefined) { await release(page); return 'Could not locate the slider gap, before or while holding the handle'; }
    let at = await dragTo(page, grip, { x: grip.x + (gapX - pieceX), y: grip.y });
    if (pieceBox) {
      // The piece is an element: read where it actually went and correct, in case handle and piece move at different rates.
      const now = await this.box(scope, 'piece');
      const off = now ? gapX - (now.x - bg.x) : 0;
      if (Math.abs(off) > 1.5 && Math.abs(off) < bg.width / 3) at = await nudge(page, at, off);
    }
    await release(page);
    pointer.place?.(page, at);
    return null;
  }

  /** After hover or press the widget may have rendered its image; mark it again. */
  private async markSlider(page: Page | Frame): Promise<void> {
    await page.evaluate(`(() => {
      const handle = document.querySelector('[data-agent-challenge-handle]');
      if (!handle) return;
      const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 2 && r.height > 2 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05; };
      let box = handle.parentElement;
      for (let i = 0; box && i < 6; i++, box = box.parentElement) {
        const pics = [...box.querySelectorAll('img,canvas')].filter(visible).map(el => ({ el, r: el.getBoundingClientRect() })).filter(p => p.r.width >= 120 && p.r.height >= 50);
        if (!pics.length) continue;
        pics.sort((a, b) => b.r.width * b.r.height - a.r.width * a.r.height);
        document.querySelectorAll('[data-agent-challenge-bg],[data-agent-challenge-piece]').forEach(el => { el.removeAttribute('data-agent-challenge-bg'); el.removeAttribute('data-agent-challenge-piece'); });
        const bg = pics[0];
        bg.el.setAttribute('data-agent-challenge-bg', '1');
        const piece = [...box.querySelectorAll('img,canvas')].filter(el => el !== bg.el && visible(el)).map(el => ({ el, r: el.getBoundingClientRect() }))
          .find(p => p.r.width < bg.r.width * 0.45 && p.r.height < bg.r.height && p.r.top < bg.r.bottom && p.r.bottom > bg.r.top && p.r.left >= bg.r.left - 4);
        if (piece) piece.el.setAttribute('data-agent-challenge-piece', '1');
        return;
      }
    })()`);
  }

  /**
   * "Click these in order" challenges. The prompt may be DOM text, a still image, or play its items one after
   * another; frames over the sample window keep that order. ddddocr's detector finds the candidates in the image,
   * each is read (or compared by shape for icons) and the matches are clicked in prompt order.
   */
  private async solveClicks(job: ChallengeJob, detection: Detection): Promise<string | null> {
    const page = await this.runtime.getPage(job.pageId);
    const scope = this.scope(job, page);
    const vision = this.vision()!;
    await scope.locator(mark('canvas')).first().scrollIntoViewIfNeeded().catch(() => undefined);
    const canvas = await this.box(scope, 'canvas');
    if (!canvas) return 'Click challenge image disappeared';
    const prompt = await this.box(scope, 'prompt');
    const area = [canvas, ...(prompt ? [prompt] : [])];
    const left = Math.max(0, Math.min(...area.map(b => b.x))), top = Math.max(0, Math.min(...area.map(b => b.y)));
    const clip = { x: left, y: top, width: Math.max(...area.map(b => b.x + b.width)) - left, height: Math.max(...area.map(b => b.y + b.height)) - top };
    const frames: Buffer[] = [], times: number[] = [];
    const start = Date.now();
    const interval = this.config.challenge.frameIntervalMs ?? 100;
    // Sample until the window ends. A widget unchanged for 1.5 s (longer than the pause most prompts take between
    // rounds) is treated as still.
    while (Date.now() - start < this.sampleMs() && frames.length < 60) {
      frames.push(await this.shot(page, clip)); times.push(Date.now() - start);
      if (Date.now() - start > 1500 && frames.every(f => f.equals(frames[0]))) break;
      await page.waitForTimeout(interval);
    }
    const scale = clip.width / pngWidth(frames[0]);
    const rel = (b: Box): Region => ({ x: Math.round((b.x - clip.x) / scale), y: Math.round((b.y - clip.y) / scale), w: Math.round(b.width / scale), h: Math.round(b.height / scale) });
    const unique = frames.filter((f, i) => !i || !f.equals(frames[i - 1]));
    const kept = frames.map((f, i) => ({ f, t: times[i] })).filter((_, i) => !i || !frames[i].equals(frames[i - 1]) || i === frames.length - 1);
    // The instruction itself ("please click in order:") sits in the prompt area; its characters are not targets.
    const said = await this.viewportBox(scope, `(() => {
      const prompt = document.querySelector('[data-agent-challenge-prompt]');
      if (!prompt) return null;
      const walker = document.createTreeWalker(prompt, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) if ((walker.currentNode.textContent || '').trim()) {
        const range = document.createRange(); range.selectNodeContents(walker.currentNode);
        const r = range.getBoundingClientRect(); if (r.width > 2) return { x: r.x, y: r.y, width: r.width, height: r.height };
      }
      return null;
    })()`);
    const plan = await vision.vision('click_plan', { frames: kept.map(k => b64(k.f)), times: kept.map(k => k.t), canvas: rel(canvas), prompt: prompt ? rel(prompt) : undefined, exclude: said ? rel(said) : undefined, tokens: detection.tokens });
    this.observed(job, { frames: frames.length, keyframes: unique.length, method: plan.method, items: plan.items, textMatched: plan.textMatched, candidates: plan.candidates, cycled: plan.cycled });
    if (!plan.points.length) return `Ordered-click plan failed: ${plan.reason ?? 'no targets'}`;
    const pointer = this.pointer();
    for (const point of plan.points) {
      await sleep(page, 280, 720);
      await pointer.invoke({ page, x: clip.x + point.x * scale + (Math.random() - 0.5) * 4, y: clip.y + point.y * scale + (Math.random() - 0.5) * 4 });
    }
    const confirm = await this.box(scope, 'confirm');
    if (confirm) {
      await sleep(page, 350, 700);
      await pointer.invoke({ page, x: confirm.x + confirm.width * (0.3 + Math.random() * 0.4), y: confirm.y + confirm.height * (0.3 + Math.random() * 0.4) });
    }
    return null;
  }

  private requireAi(job: ChallengeJob, detail: string): ChallengeJob {
    if (job.aiAttempts >= this.config.challenge.maxAiAttempts) this.transition(job, 'human_required', detail);
    else this.transition(job, 'ai_recovery_required', detail);
    return job;
  }

  private transition(job: ChallengeJob, status: ChallengeJob['status'], detail: string): void {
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

  private assertAutomationAllowed(pageId: number): void {
    const job = this.activeForPage(pageId);
    if (job && ['human_required', 'human_takeover'].includes(job.status)) {
      this.runtime.audit.record({ pageId, action: 'challenge.automation_blocked', status: 'failure', detail: { jobId: job.id, state: job.status } });
      throw new Error(`Page is paused for human challenge recovery (job ${job.id}); automated writes are blocked`);
    }
  }

  /** null: no challenge; undefined: the page could not be looked at (closed, or still between documents). */
  private async detectSafely(page: Page, options: { facts?: PageFacts; frames?: boolean } = {}): Promise<Detection | null | undefined> {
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

  /**
   * Widgets Waymark can work locally (text image, slider, ordered clicks) are found by the page script below; anything
   * else counts as a challenge when the page is one (challengePage), not merely when it mentions one. When the
   * document is (nearly) empty, or a job is being checked again, the frames are looked into as well.
   */
  private async detect(page: Page, options: { facts?: PageFacts; frames?: boolean } = {}): Promise<Detection | null> {
    const interstitial = (facts?: PageFacts): Detection | undefined => facts && (facts.interstitial || INTERSTITIAL_TITLE.test(facts.title))
      ? { kind: 'interstitial', hasImage: false, hasInput: false, hasSubmit: false, local: false, detail: 'Turnstile or Cloudflare interstitial detected' } : undefined;
    const knownInterstitial = interstitial(options.facts);
    if (knownInterstitial) return knownInterstitial;
    const found = await this.detectWidget(page);
    if (found) return found;
    const facts = options.facts ?? await this.facts(page.mainFrame());
    const discovered = interstitial(facts);
    if (discovered) return discovered;
    const isChallenge = challengePage(facts);
    // The page is a challenge with frames (an overlay whose slider sits in a provider's frame), its document is (nearly)
    // empty, or a job is being checked again: look into the frames. A widget found there is more precise than
    // "interactive", so it wins; otherwise the page's own verdict stands.
    const inFrames = options.frames || facts.length <= NEARLY_EMPTY || (isChallenge && facts.frames > 0) ? await this.frameChallenge(page) : null;
    if (inFrames && inFrames.kind !== 'interactive') return inFrames;
    if (isChallenge) return { kind: 'interactive', hasImage: false, hasInput: facts.field, hasSubmit: false, detail: 'Interactive or unrecognized challenge signal detected' };
    return inFrames;
  }

  /**
   * A challenge drawn in a frame, same-origin or not: each frame is read in its own context (at most 8, 1.5 s each).
   * The challenge frame is then searched for the widgets Waymark works locally (slider, text image, ordered clicks) the
   * same way as a page's own document, so a slider inside a provider's frame is a slider, not "interactive" (#18).
   * Tencent's drag_ele template is named as such and goes to the AI: its two-cut-out puzzle is not the gap local
   * matching finds.
   */
  private async frameChallenge(page: Page): Promise<Detection | null> {
    const frames = page.frames().filter(frame => frame !== page.mainFrame() && !frame.isDetached()).slice(0, 8);
    const seen = await Promise.all(frames.map(async frame => ({ frame, facts: await bounded(this.facts(frame), 1500).catch(() => undefined) })));
    const hit = seen.find(({ frame, facts }) => challengeFrameUrl(frame.url()) || (facts && challengePage(facts)));
    if (!hit) return null;
    const where = redactUrl(hit.frame.url()).slice(0, 200);
    if (tencentDragTemplate(hit.frame.url())) {
      // Its grip is still found and marked, so a snapshot lists it as a ref the agent can drag.
      await bounded(this.detectWidget(hit.frame, true), 1500).catch(() => null);
      return { kind: 'slider', hasImage: true, hasInput: false, hasSubmit: false, local: false, frame: hit.frame,
        detail: `Tencent captcha drag_ele puzzle inside a frame (${where}): two cut-outs on a generated picture, which local gap matching does not solve. Look at it with a screenshot, then drag the piece with act {"kind": "drag", "ref": "<handle ref>", "dx": <pixels>} or {"kind": "drag", "from": {"x": ..., "y": ...}, "to": {"x": ..., "y": ...}}; or hand it to a person with human_start` };
    }
    // A provider's frame is all challenge, so its widgets count without the challenge words around them.
    const widget = await bounded(this.detectWidget(hit.frame, challengeFrameUrl(hit.frame.url())), 1500).catch(() => null);
    if (widget) return { ...widget, frame: hit.frame, detail: `${widget.detail} inside a frame (${where})` };
    return { kind: 'interactive', hasImage: false, hasInput: !!hit.facts?.field, hasSubmit: false, detail: `Challenge inside a frame (${where})` };
  }

  /**
   * The widgets Waymark works locally, found and marked in one document: the page's own, or a frame's. `inside`: the
   * document is a challenge provider's frame, where a grip or a prompt needs no challenge words or class names around it.
   */
  private async detectWidget(target: Page | Frame, inside = false): Promise<Detection | null> {
    return (await target.evaluate(`(() => {
      const inside = ${inside ? 'true' : 'false'};
      const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 2 && r.height > 2 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05; };
      const area = el => { const r = el.getBoundingClientRect(); return r.width * r.height; };
      const marks = ${JSON.stringify(MARKS.map(m => 'data-agent-challenge-' + m))};
      document.querySelectorAll(marks.map(m => '[' + m + ']').join(',')).forEach(el => marks.forEach(m => el.removeAttribute(m)));
      const text = (document.body?.innerText || '').slice(0, 50000);
      const signal = /${SIGNAL}/i.test(text);
      // Dragging and clicking are only done inside something that is plainly a challenge widget.
      const widget = el => { if (inside) return true; for (let n = el, i = 0; n && i < 10; n = n.parentElement, i++) if (/captcha|verif|geetest|yidun|tcaptcha|nc[-_]|puzzle|\\u9a8c\\u8bc1/i.test((n.id || '') + ' ' + (typeof n.className === 'string' ? n.className : '') + ' ' + (n.getAttribute('aria-label') || ''))) return true; return false; };
      const inputs = Array.from(document.querySelectorAll('input:not([type="hidden"]),textarea')).filter(el => {
        const formText = el.closest('form')?.textContent || '';
        return /captcha|\\u9a8c\\u8bc1\\u7801/i.test([el.getAttribute('name'), el.getAttribute('id'), el.getAttribute('placeholder'), formText].join(' '));
      });
      const images = Array.from(document.images).filter(img => {
        const formText = img.closest('form')?.textContent || '';
        return /captcha|\\u9a8c\\u8bc1\\u7801|verify/i.test([img.src, img.alt, img.id, img.className, formText].join(' '));
      });
      if (inputs[0]) inputs[0].setAttribute('data-agent-challenge-input', '1');
      if (images[0]) images[0].setAttribute('data-agent-challenge-image', '1');
      const container = inputs[0]?.closest('form') || images[0]?.closest('form') || inputs[0]?.parentElement;
      const submit = container?.querySelector('button[type="submit"],input[type="submit"],button:not([type])');
      if (submit) submit.setAttribute('data-agent-challenge-submit', '1');
      if (inputs.length && images.length) return { kind: 'text_image', hasImage: true, hasInput: true, hasSubmit: !!submit, detail: 'Generic text/image challenge detected' };
      // Slider: a small grip inside a widget that says to drag; its image may only render on hover or press.
      if (/\u62d6\u52a8|\u6ed1\u52a8|\u5411\u53f3\u6ed1|\u62fc\u56fe|slide to|drag the|slide the|slide right/i.test(text)) {
        const grips = Array.from(document.querySelectorAll('[class*="slid" i],[class*="drag" i],[class*="handle" i],[class*="knob" i],[class*="thumb" i],[id*="slid" i],[id*="drag" i],[role="slider"]'))
          .filter(el => { const r = el.getBoundingClientRect(); return (signal || widget(el)) && visible(el) && r.width >= 16 && r.width <= 100 && r.height >= 16 && r.height <= 100; })
          .sort((a, b) => (/grab|move|pointer/.test(getComputedStyle(b).cursor) - /grab|move|pointer/.test(getComputedStyle(a).cursor)) || area(a) - area(b));
        if (grips[0]) {
          grips[0].setAttribute('data-agent-challenge-handle', '1');
          let box = grips[0].parentElement;
          for (let i = 0; box && i < 6; i++, box = box.parentElement) {
            const pics = Array.from(box.querySelectorAll('img,canvas')).filter(el => visible(el) && el.getBoundingClientRect().width >= 120 && el.getBoundingClientRect().height >= 50).sort((a, b) => area(b) - area(a));
            if (pics[0]) { pics[0].setAttribute('data-agent-challenge-bg', '1'); break; }
          }
          return { kind: 'slider', hasImage: !!document.querySelector('[data-agent-challenge-bg]'), hasInput: false, hasSubmit: false, detail: 'Slider challenge detected' };
        }
      }
      // Ordered clicks: an instruction such as "please click in order" next to a large image.
      const order = /\u4f9d\u6b21\u70b9\u51fb|\u6309\u987a\u5e8f\u70b9\u51fb|\u987a\u5e8f\u70b9\u51fb|click (on )?(the )?.{0,40}in (this |the following )?order|in the order shown/i;
      if (order.test(text)) {
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let hint = null;
        while (walker.nextNode()) if (order.test(walker.currentNode.textContent || '') && walker.currentNode.parentElement && visible(walker.currentNode.parentElement)) { hint = walker.currentNode.parentElement; break; }
        let box = hint, canvas = null;
        for (let i = 0; box && i < 6; i++, box = box.parentElement) {
          canvas = Array.from(box.querySelectorAll('img,canvas')).filter(el => visible(el) && el.getBoundingClientRect().width >= 150 && el.getBoundingClientRect().height >= 100).sort((a, b) => area(b) - area(a))[0] || null;
          if (canvas) break;
        }
        if (hint && canvas && (signal || widget(hint))) {
          canvas.setAttribute('data-agent-challenge-canvas', '1');
          let prompt = hint;
          while (prompt.parentElement && !prompt.parentElement.contains(canvas) && prompt.parentElement.getBoundingClientRect().height <= 90) prompt = prompt.parentElement;
          prompt.setAttribute('data-agent-challenge-prompt', '1');
          const full = prompt.innerText || '', hit = full.match(order);
          const said = hit ? full.slice((hit.index || 0) + hit[0].length) : '';
          const quoted = [...said.matchAll(/[\u3010\u300c\u201c"'\u300e]([^\u3011\u300d\u201d"'\u300f]{1,4})[\u3011\u300d\u201d"'\u300f]/g)].map(m => m[1]);
          const words = said.replace(/^[\\s:\uff1a,\uff0c]+/, '').split(/[\\s,\uff0c\u3001]+/).filter(Boolean);
          let tokens = quoted.length ? quoted : words.length > 1 ? words : words[0] && /^[\u4e00-\u9fff]{2,6}$/.test(words[0]) ? [...words[0]] : [];
          if (tokens.length > 6 || tokens.some(t => t.length > 4)) tokens = [];
          const confirm = Array.from(box ? box.querySelectorAll('button,[role="button"],a,div,span') : []).find(el => visible(el) && el.children.length === 0 && /^\\s*(\u786e\u5b9a|\u786e\u8ba4|\u63d0\u4ea4|\u9a8c\u8bc1|submit|confirm|verify|done|ok)\\s*$/i.test(el.textContent || ''));
          if (confirm) confirm.setAttribute('data-agent-challenge-confirm', '1');
          return { kind: 'click_sequence', hasImage: true, hasInput: false, hasSubmit: !!confirm, detail: 'Ordered-click challenge detected', tokens };
        }
      }
      // Anything else is judged from the page as a whole (challengePage): mentioning a CAPTCHA is not being one.
      return null;
    })()`)) as Detection | null;
  }
}


