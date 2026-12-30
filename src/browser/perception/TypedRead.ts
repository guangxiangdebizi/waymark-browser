import { redactUrl } from '../../audit/AuditLog.js';
import type { CapabilitySlot } from '../../capabilities/slots.js';
import type { SessionCadence } from '../../capabilities/providers/SessionCadence.js';
import type { ContentDiscriminator, ContentScoreResult, ReadyWhenSpec, RiskAssessResult, RiskDiscriminator, SlowResource } from '../../core/options.js';
import type { CadencePlan, ReadOutcomeKind, WholeStops } from '../../core/readTypes.js';
import { WaymarkError } from '../../errors.js';
import { checkProfile, DEFAULT_PROFILE } from '../../profiles.js';
import { navFailureOf } from '../network/navError.js';
import type { PageRef } from '../PageRef.js';
import { domRead } from '../runtimeHelpers.js';
import type { DownloadOutcome, NavOutcome } from '../session/ReadinessWaiter.js';
import type { RuntimeState } from '../session/RuntimeState.js';
import { Extraction, LayoutChanged, type Extracted, type ExtractionDeps } from './Extraction.js';
import type { ExtractRequest } from './extractSpec.js';
import { evaluateIdentity, type IdentityVerdict } from './identityRegistry.js';
import { signInOf } from '../session/siteVisits.js';
import { classifyReadOutcome, EMPTY_PROBE, insteadOf, isActiveChallengeStatus, READ_PROBE_SCRIPT, type ReadDomProbe, type ReadImage } from './readOutcome.js';
import type { RuntimePerception } from './RuntimePerception.js';
import { readListing, type Listing } from './listing.js';
import { readMetadata, type Metadata } from './videoMetadata.js';
import { readFurniture } from './pageFurniture.js';

export interface TypedReadOptions extends WholeStops {
  offset?: number;
  grep?: string;
  ifNoneMatch?: string;
  /** The whole text goes to a file in the downloads folder too, and the reply shows its beginning. */
  save?: boolean;
  url?: string;
  profile?: string;
  newTab?: boolean;
  reuseTab?: boolean;
  readyWhen?: ReadyWhenSpec;
  readinessMs?: number;
  requestedUrl?: string;
  /** With url: keep a tab this read opened when the address does not load. */
  keepOnError?: boolean;
  /** With url: the page is needed for this read only (NavigateCallOptions). */
  temporary?: boolean | number;
  /** Run the bounded, fixed video probe in the same worker as the page. */
  metadataOrigin?: string;
  /** With metadataOrigin: the lines of the text that are the page's menus and the like, for an excerpt without them. */
  furniture?: boolean;
  /** With the format markdown: only what the page says, without its menus, header, footer and frames. */
  bare?: boolean;
  /** Also the dates and the number of the entries the page lists. */
  listing?: boolean;
  /** Everything a scrolling part of the page holds, also what is only there while it is in view: true, its ref or its selector. */
  whole?: true | string;
  /** Values of the items of a list instead of the text (#186). */
  extract?: ExtractRequest;
}
export interface TypedReadFields {
  outcome: ReadOutcomeKind;
  requested: string;
  final: string;
  canonical: string | null;
  images: ReadImage[];
  challengeKind?: string;
  furniture?: string[];
  evidence: Record<string, unknown>;
  cadence?: CadencePlan;
  metadata?: Metadata;
  listing?: Listing;
}

interface TypedReadDeps extends ExtractionDeps {
  perception: RuntimePerception;
  navigate(pageRef: PageRef | undefined, url: string, options: { newTab?: boolean; profile?: string; reuseTab?: boolean; readyWhen?: ReadyWhenSpec; readinessMs?: number; keepOnError?: boolean; temporary?: boolean | number }): Promise<unknown>;
  slot<T>(slot: CapabilitySlot): T;
}

const hostOf = (url: string) => { try { return new URL(url).host || url; } catch { return url; } };

interface ReadChallenge { id: string; kind: string; status: string }
/** What navigateAction answers: the tab, and the challenge the broker saw once the navigation settled. */
interface NavigateReply { page?: number; pageId?: number; note?: string; challenge?: unknown; outcome?: NavOutcome['outcome']; slowResources?: SlowResource[] }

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
    let navNote: string | undefined;
    let navPartial: { partial?: boolean; slowResources?: SlowResource[] } | undefined;
    if (options.url) {
      try {
        const navigated = await this.deps.navigate(pageRef, options.url, {
          newTab: options.newTab,
          profile: options.profile,
          reuseTab: options.reuseTab,
          readyWhen: options.readyWhen,
          readinessMs: options.readinessMs,
          keepOnError: options.keepOnError,
          temporary: options.temporary,
        }) as NavigateReply;
        navNote = navigated.note;
        // The tab still shows its previous page: that is not what was asked for.
        if (navigated.outcome === 'download') return await this.downloadOutcome(options, navigated as NavigateReply & DownloadOutcome);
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
    // Asked for with BrowserRuntime.extract, which has the type of the answer.
    if (options.extract) return await this.extract(ref, options.extract, options.profile) as never;
    const base = await this.deps.perception.read(ref, limit, format, { offset: options.offset, grep: options.grep, ifNoneMatch: options.ifNoneMatch, save: options.save, whole: options.whole, scrolls: options.scrolls, timeoutMs: options.timeoutMs, bare: options.bare });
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
    const frameTextLength = (base.frames ?? []).reduce((sum, frame) => sum + frame.textLength, 0);
    const verdict = classifyReadOutcome({ final, httpStatus, navFailure, challenge, risk, content, identity, signInOf: signInOf(final)?.name, dom, frameTextLength });
    const evidence = {
      reason: verdict.reason, ...(httpStatus !== undefined ? { httpStatus } : {}), ...(navFailure ? { navFailure } : {}),
      ...(navPartial ? navPartial : {}),
      ...(challenge ? { challenge: { id: challenge.id, kind: challenge.kind, status: challenge.status } } : {}),
      ...(risk ? { risk: { state: risk.state, confidence: risk.confidence, signals: risk.signals } } : {}),
      ...(content ? { contentScore: content } : {}), identity,
      dom: { textLength: dom.textLength, ...(frameTextLength ? { frameTextLength } : {}), paragraphTextLength: dom.paragraphTextLength, imageCount: dom.imageCount, mediaElementCount: dom.mediaElementCount, structuralAuth: dom.structuralAuth, structuralUnavailable: dom.structuralUnavailable }
    };
    const cadence = await this.settle(profile, final, verdict.outcome, dom.textLength + frameTextLength, pageId);
    const typed: TypedReadFields = { outcome: verdict.outcome, requested, final, canonical: dom.canonical, images: dom.images, ...(verdict.challengeKind ? { challengeKind: verdict.challengeKind } : {}), evidence, ...(cadence ? { cadence } : {}) };
    if (options.metadataOrigin && verdict.outcome === 'content') {
      typed.metadata = await domRead(readMetadata(page, options.metadataOrigin, base.url), this.s.timeout());
      if (options.furniture) typed.furniture = await domRead(readFurniture(page), this.s.timeout()).catch(() => []);
      if (options.listing) typed.listing = await domRead(readListing(page), this.s.timeout());
    }
    return { ...base, ...(navNote ? { note: [navNote, base.note].filter(Boolean).join(' ') } : {}), ...typed };
  }

  /** Where nothing is found, the outcome of a plain read says whether this is the page at all: a challenge, a sign-in, one that is gone. */
  private async extract(ref: PageRef | undefined, request: ExtractRequest, asProfile: string | undefined): Promise<Extracted & { outcome: 'content'; httpStatus?: number; cadence?: CadencePlan }> {
    try {
      const found = await new Extraction(this.s, this.deps).run(ref, request);
      const profile = asProfile !== undefined ? checkProfile(this.s.config, asProfile) : await this.s.profileOf(found.pageId);
      const cadence = await this.settle(profile, found.url, 'content', JSON.stringify(found.items).length, found.pageId);
      const status = this.s.lastNavStatus.get(found.pageId);
      return { ...found, outcome: 'content' as const, ...(status !== undefined && status >= 400 ? { httpStatus: status } : {}), ...(cadence ? { cadence } : {}) };
    } catch (error) {
      if (!(error instanceof LayoutChanged) || error.data.reason === 'other_place') throw error;
      const plain = await this.read(error.data.page as number, 1000, 'text').catch(() => undefined);
      if (!plain) throw error;
      const httpStatus = plain.evidence.httpStatus as number | undefined, instead = insteadOf(plain.outcome, plain.evidence.reason, httpStatus);
      throw new WaymarkError(error.code, instead ? `${instead} ${error.finding} The selectors may well be right.` : error.message, { ...error.data, outcome: plain.outcome, ...(httpStatus !== undefined ? { httpStatus } : {}), url: plain.url, title: plain.title });
    }
  }

  private async downloadOutcome(options: TypedReadOptions, navigated: NavigateReply & DownloadOutcome) {
    const pageId = navigated.pageId!, requested = options.requestedUrl ?? options.url!;
    const { downloadId, filename, bytes, download, hint } = navigated;
    const cadence = await this.settle(await this.s.profileOf(pageId), requested, 'download', 0, pageId);
    const typed: TypedReadFields = { outcome: 'download', requested, final: requested, canonical: null, images: [], evidence: { reason: `the address is a file, not a page (${downloadId ? `download ${downloadId}` : 'not saved'})`, download }, ...(cadence ? { cadence } : {}) };
    return { pageId, page: pageId, url: this.s.page(pageId).url(), title: '', text: '', downloadId, filename, bytes, hint, ...typed };
  }

  private async networkOutcome(options: TypedReadOptions, error: WaymarkError) {
    const pageId = typeof error.data.page === 'number' ? error.data.page : undefined;
    const page = pageId !== undefined && this.s.alive(pageId) ? this.s.page(pageId) : undefined;
    const final = page && !page.isClosed() ? page.url() : '';
    // A tab closed for this failure no longer says which profile it was in; the error does.
    const profile = options.profile !== undefined ? checkProfile(this.s.config, options.profile) : typeof error.data.profile === 'string' ? error.data.profile : pageId !== undefined ? await this.s.profileOf(pageId) : DEFAULT_PROFILE;
    const requested = options.requestedUrl ?? options.url!;
    const navFailure = { code: error.code, error: error.message.split('\n')[0], ...error.data, ...(navFailureOf(error) ?? {}) };
    const cadence = await this.settle(profile, requested, 'network', 0, pageId);
    const typed: TypedReadFields = { outcome: 'network', requested, final, canonical: null, images: [], evidence: { reason: `the navigation failed (${error.code})`, navFailure }, ...(cadence ? { cadence } : {}) };
    return { ...(pageId !== undefined ? { pageId, page: pageId } : {}), ...(error.data.closed === true ? { closed: true } : {}), url: final, title: '', text: '', ...typed };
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

  /** Feed the outcome to the site's cadence and to the ledgers of the path and of the site's visits; plan the next read. */
  private async settle(profile: string, url: string, outcome: ReadOutcomeKind, textLength: number, pageId?: number): Promise<CadencePlan | undefined> {
    this.s.egress.noteRead(profile, hostOf(url), url, outcome);
    this.s.audit.record({ ...(pageId !== undefined ? { pageId } : {}), action: 'read.outcome', status: 'info', detail: { outcome, profile, site: hostOf(url), url: redactUrl(url) } });
    try {
      const cadence = this.deps.slot<SessionCadence>('session.cadence'), place = this.s.egress.placeOf(profile, url);
      await cadence.recordOutcome({ profile, outcome, at: Date.now(), ...place });
      return this.s.egress.paced(profile, url, await cadence.planCadence({ profile, textLength, outcome, ...place }));
    } catch { return undefined; }
  }
}
