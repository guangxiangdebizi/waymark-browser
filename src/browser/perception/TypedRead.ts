import { redactUrl } from '../../audit/AuditLog.js';
import type { CapabilitySlot } from '../../capabilities/slots.js';
import type { SessionCadence } from '../../capabilities/providers/SessionCadence.js';
import type { ContentDiscriminator, ContentScoreResult, ReadyWhenSpec, RiskAssessResult, RiskDiscriminator, SlowResource } from '../../core/options.js';
import type { CadencePlan, ReadOutcomeKind } from '../../core/readTypes.js';
import { WaymarkError } from '../../errors.js';
import { checkProfile, DEFAULT_PROFILE } from '../../profiles.js';
import { navFailureOf } from '../network/navError.js';
import type { PageRef } from '../PageRef.js';
import { domRead } from '../runtimeHelpers.js';
import type { RuntimeState } from '../session/RuntimeState.js';
import { evaluateIdentity, type IdentityVerdict } from './identityRegistry.js';
import { classifyReadOutcome, EMPTY_PROBE, isActiveChallengeStatus, READ_PROBE_SCRIPT, type ReadDomProbe, type ReadImage } from './readOutcome.js';
import type { RuntimePerception } from './RuntimePerception.js';

export interface TypedReadOptions {
  offset?: number;
  grep?: string;
  ifNoneMatch?: string;
  url?: string;
  profile?: string;
  newTab?: boolean;
  reuseTab?: boolean;
  readyWhen?: ReadyWhenSpec;
  readinessMs?: number;
  requestedUrl?: string;
}
export interface TypedReadFields {
  outcome: ReadOutcomeKind;
  requested: string;
  final: string;
  canonical: string | null;
  images: ReadImage[];
  challengeKind?: string;
  evidence: Record<string, unknown>;
  cadence?: CadencePlan;
}

interface TypedReadDeps {
  perception: RuntimePerception;
  navigate(pageRef: PageRef | undefined, url: string, options: { newTab?: boolean; profile?: string; reuseTab?: boolean; readyWhen?: ReadyWhenSpec; readinessMs?: number }): Promise<unknown>;
  slot<T>(slot: CapabilitySlot): T;
}

const hostOf = (url: string) => { try { return new URL(url).host || url; } catch { return url; } };

interface ReadChallenge { id: string; kind: string; status: string }
/** What navigateAction answers: the tab, and the challenge the broker saw once the navigation settled. */
interface NavigateReply { page?: number; pageId?: number; challenge?: unknown; outcome?: 'complete' | 'partial'; slowResources?: SlowResource[] }

function challengeOf(value: unknown): ReadChallenge | undefined {
  const c = value as Partial<ReadChallenge> | null | undefined;
  return c && typeof c.id === 'string' && typeof c.kind === 'string' && typeof c.status === 'string' ? { id: c.id, kind: c.kind, status: c.status } : undefined;
}

/**
 * `read` with a typed outcome (issue #13): the existing read result, unchanged, plus what the page is (content,
 * challenge, unavailable, login_wall, identity_mismatch, media_only, empty, network), the evidence for it, and the
 * session.cadence plan for the next read. With `url`, the address is opened first; a navigation failure becomes
 * outcome "network" instead of an error.
 */
export class TypedReader {
  constructor(private readonly s: RuntimeState, private readonly deps: TypedReadDeps) {}

  async read(pageRef: PageRef | undefined, limit: number | undefined, format: 'text' | 'markdown' | 'html', options: TypedReadOptions = {}) {
    let ref = pageRef;
    let navChallenge: ReadChallenge | undefined;
    let navPartial: { partial?: boolean; slowResources?: SlowResource[] } | undefined;
    if (options.url) {
      try {
        const navigated = await this.deps.navigate(pageRef, options.url, {
          newTab: options.newTab,
          profile: options.profile,
          reuseTab: options.reuseTab,
          readyWhen: options.readyWhen,
          readinessMs: options.readinessMs,
        }) as NavigateReply;
        ref = navigated.page ?? navigated.pageId;
        navChallenge = challengeOf(navigated.challenge);
        if (navigated.outcome === 'partial') navPartial = { partial: true, slowResources: navigated.slowResources };
      }
      catch (error) {
        const navigation = error instanceof WaymarkError && (error.code === 'NAVIGATION_FAILED' || error.code === 'TIMEOUT') ? error : undefined;
        if (!navigation) throw error;
        return await this.networkOutcome(options, navigation);
      }
    }
    const base = await this.deps.perception.read(ref, limit, format, { offset: options.offset, grep: options.grep, ifNoneMatch: options.ifNoneMatch });
    const pageId = base.pageId, page = this.s.page(pageId);
    // The challenge seen while navigating stands unless the read saw a newer state, or the broker has since closed it.
    const fromNav = navChallenge && (!isActiveChallengeStatus(navChallenge.status) || this.s.challengeOpen(pageId)) ? navChallenge : undefined;
    const challenge: ReadChallenge | undefined = base.challenge ?? fromNav;
    const profile = options.profile !== undefined ? checkProfile(this.s.config, options.profile) : await this.s.profileOf(pageId);
    const probe = page.evaluate(READ_PROBE_SCRIPT).catch(() => EMPTY_PROBE);
    const dom = { ...EMPTY_PROBE, ...await domRead(probe, this.s.timeout()) as ReadDomProbe };
    const final = page.url();
    const requested = options.requestedUrl ?? this.s.lastRequestedUrl.get(pageId) ?? options.url ?? final;
    const httpStatus = this.s.lastNavStatus.get(pageId), navFailure = this.s.lastNavFailure.get(pageId);
    let identity: IdentityVerdict;
    try { identity = evaluateIdentity(requested, final, dom.canonical, this.s.config.browser.identityRules ?? []); }
    catch (error) { identity = { match: true, reason: `browser.identityRules could not be applied (${error instanceof Error ? error.message : String(error)})` }; }
    const [risk, content] = await Promise.all([this.risk(final, base.title, dom, httpStatus, challenge?.kind), this.content(final, base.title, dom)]);
    const verdict = classifyReadOutcome({ final, httpStatus, navFailure, challenge, risk, content, identity, dom });
    const evidence = {
      reason: verdict.reason, ...(httpStatus !== undefined ? { httpStatus } : {}), ...(navFailure ? { navFailure } : {}),
      ...(navPartial ? navPartial : {}),
      ...(challenge ? { challenge: { id: challenge.id, kind: challenge.kind, status: challenge.status } } : {}),
      ...(risk ? { risk: { state: risk.state, confidence: risk.confidence, signals: risk.signals } } : {}),
      ...(content ? { contentScore: content } : {}), identity,
      dom: { textLength: dom.textLength, paragraphTextLength: dom.paragraphTextLength, imageCount: dom.imageCount, mediaElementCount: dom.mediaElementCount, structuralAuth: dom.structuralAuth, structuralUnavailable: dom.structuralUnavailable }
    };
    const cadence = await this.settle(profile, final, verdict.outcome, dom.textLength, pageId);
    const typed: TypedReadFields = { outcome: verdict.outcome, requested, final, canonical: dom.canonical, images: dom.images, ...(verdict.challengeKind ? { challengeKind: verdict.challengeKind } : {}), evidence, ...(cadence ? { cadence } : {}) };
    return { ...base, ...typed };
  }

  private async networkOutcome(options: TypedReadOptions, error: WaymarkError) {
    const pageId = typeof error.data.page === 'number' ? error.data.page : undefined;
    const page = pageId !== undefined && this.s.alive(pageId) ? this.s.page(pageId) : undefined;
    const final = page && !page.isClosed() ? page.url() : '';
    const profile = options.profile !== undefined ? checkProfile(this.s.config, options.profile) : pageId !== undefined ? await this.s.profileOf(pageId) : DEFAULT_PROFILE;
    const requested = options.requestedUrl ?? options.url!;
    const navFailure = { code: error.code, error: error.message.split('\n')[0], ...error.data, ...(navFailureOf(error) ?? {}) };
    const cadence = await this.settle(profile, requested, 'network', 0, pageId);
    const typed: TypedReadFields = { outcome: 'network', requested, final, canonical: null, images: [], evidence: { reason: `the navigation failed (${error.code})`, navFailure }, ...(cadence ? { cadence } : {}) };
    return { ...(pageId !== undefined ? { pageId, page: pageId } : {}), url: final, title: '', text: '', ...typed };
  }

  private async risk(url: string, title: string, dom: ReadDomProbe, httpStatus: number | undefined, challengeKind?: string): Promise<RiskAssessResult | undefined> {
    try {
      // 401/403 are judged structurally (login_wall); the risk slot hears only the status that means "slow down".
      return await this.deps.slot<RiskDiscriminator>('discriminator.risk').assessRisk({ url, title, text: dom.sample, ...(httpStatus === 429 ? { httpStatus } : {}), ...(challengeKind ? { challengeKind } : {}) });
    } catch { return undefined; }
  }

  private async content(url: string, title: string, dom: ReadDomProbe): Promise<ContentScoreResult | undefined> {
    try { return await this.deps.slot<ContentDiscriminator>('discriminator.content').scoreContent({ url, title, text: dom.sample }); }
    catch { return undefined; }
  }

  /** Feed the outcome to the profile's cadence and audit ledger; plan the next read. */
  private async settle(profile: string, url: string, outcome: ReadOutcomeKind, textLength: number, pageId?: number): Promise<CadencePlan | undefined> {
    this.s.audit.record({ ...(pageId !== undefined ? { pageId } : {}), action: 'read.outcome', status: 'info', detail: { outcome, profile, site: hostOf(url), url: redactUrl(url) } });
    try {
      const cadence = this.deps.slot<SessionCadence>('session.cadence');
      await cadence.recordOutcome({ profile, outcome, at: Date.now() });
      return await cadence.planCadence({ profile, textLength, outcome });
    } catch { return undefined; }
  }
}
