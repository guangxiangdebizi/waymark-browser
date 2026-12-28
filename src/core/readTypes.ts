/**
 * Shared vocabulary of the typed `read` primitive and the SessionCadence slot (issue #13). Kept in core so the
 * capability layer (providers) and the browser layer (the classifier) agree without importing each other.
 */

/** What a read found, decided from protocol codes, DOM structure and capability slots, never from site names. */
export type ReadOutcomeKind = 'content' | 'challenge' | 'unavailable' | 'login_wall' | 'identity_mismatch' | 'media_only' | 'empty' | 'network' | 'download';
export const READ_OUTCOMES: readonly ReadOutcomeKind[] = ['content', 'challenge', 'unavailable', 'login_wall', 'identity_mismatch', 'media_only', 'empty', 'network', 'download'];

/** What ends `read {whole}` before the end of the page: so many scrolls, or a time. A feed without an end needs one. */
export interface WholeStops { scrolls?: number; timeoutMs?: number }
/** How long `read {whole}` goes on when nobody says how long: well within the two minutes that a tool call has by default. */
const WHOLE_MS = 90_000;
/** One scroll of a list with the look for what it brought, at its slowest. */
export const SCROLL_MS = 4_000;
/** The time for going through a page: what the caller gives it, or enough for the scrolls the caller asks for. */
export const wholeMs = ({ timeoutMs, scrolls = 0 }: WholeStops): number => timeoutMs ?? Math.max(WHOLE_MS, scrolls * SCROLL_MS);

/** Whether a `read` does more than look: it moves what is on the page, or keeps something for the next time. */
export const doesMoreThanLook = (args: Record<string, unknown> | undefined): boolean => Number(args?.scrolls) > 0 || Boolean(args?.whole) || Boolean(args?.as && args.fields);

/**
 * How one site names an item in its URLs (browser.identityRules). A rule applies to hosts matching `hostPattern`
 * ("example.com", "*.example.com", or a glob). The item key is the listed `queryParams` (in order) and/or the
 * `pathGroup`-th capture group (default 1) of `pathPattern`; `ignoreParams` are dropped from the fallback key.
 * `caseInsensitive` declares that the site treats the identifier as case-insensitive (a community name, not a post
 * id): it is compared, and reported, in lower case. Paths outside the rule stay case-sensitive.
 */
export interface IdentityRule {
  id: string;
  hostPattern: string;
  queryParams?: string[];
  pathPattern?: string;
  pathGroup?: number;
  ignoreParams?: string[];
  caseInsensitive?: boolean;
}

/** browser.cadence: the reading tempo of the default SessionCadence provider. Ranges are [min, max]. */
export interface SessionCadenceOptions {
  tempo?: number;
  pagesPerHourBudget?: number;
  dwellBaseMs?: number;
  dwellPer100CharsMs?: number;
  dwellMinMs?: number;
  dwellMaxMs?: number;
  pickMs?: [number, number];
  restEveryPages?: [number, number];
  restMs?: [number, number];
  awayEveryPages?: [number, number];
  awayMs?: [number, number];
  challengePenalty?: number;
  minSpeedFactor?: number;
  recoveryStep?: number;
  windowSize?: number;
  /** What an agent gets that goes to a site which has had enough: `advise` (the plan says when to come back) or `refuse` (SITE_PACED). Schedules are always refused. */
  enforce?: 'advise' | 'refuse';
}

export type CadencePhase = 'dwell' | 'pick' | 'rest' | 'away';

/**
 * `site` is the registrable domain, `exit` an opaque name for where the traffic leaves (#135). Pace belongs to the two
 * together: profiles behind one exit share it, and a site that pushes back slows no other. A provider may ignore both.
 */
export interface CadenceOutcomeInput { profile: string; outcome: ReadOutcomeKind; at?: number; site?: string; exit?: string }
export interface CadencePlanInput { profile: string; textLength: number; outcome: ReadOutcomeKind; site?: string; exit?: string }

/** When to read next: dwell on this page, then wait nextDelayMs (phase says why) before the next page. */
export interface CadencePlan {
  profile: string;
  phase: CadencePhase;
  dwellMs: number;
  nextDelayMs: number;
  effectivePagesPerHour: number;
  speedFactor: number;
  pagesRead: number;
  site?: string;
  /** Why the site should be left alone for longer than the plan alone says: a limit it reached, or its own refusal. */
  resting?: string;
  /** While this site rests: others this profile has been to, and when each may be visited next, the longest waiting first. */
  otherSites?: Array<{ site: string; readyAt: string }>;
}

export interface CadenceProfileState {
  profile: string;
  speedFactor: number;
  cleanStreak: number;
  pagesRead: number;
  recent: Partial<Record<ReadOutcomeKind, number>>;
  effectivePagesPerHour: number;
}
