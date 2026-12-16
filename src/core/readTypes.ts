/**
 * Shared vocabulary of the typed `read` primitive and the SessionCadence slot (issue #13). Kept in core so the
 * capability layer (providers) and the browser layer (the classifier) agree without importing each other.
 */

/** What a read found, decided from protocol codes, DOM structure and capability slots, never from site names. */
export type ReadOutcomeKind = 'content' | 'challenge' | 'unavailable' | 'login_wall' | 'identity_mismatch' | 'media_only' | 'empty' | 'network';
export const READ_OUTCOMES: readonly ReadOutcomeKind[] = ['content', 'challenge', 'unavailable', 'login_wall', 'identity_mismatch', 'media_only', 'empty', 'network'];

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
}

export type CadencePhase = 'dwell' | 'pick' | 'rest' | 'away';

export interface CadenceOutcomeInput { profile: string; outcome: ReadOutcomeKind; at?: number }
export interface CadencePlanInput { profile: string; textLength: number; outcome: ReadOutcomeKind }

/** When to read next: dwell on this page, then wait nextDelayMs (phase says why) before the next page. */
export interface CadencePlan {
  profile: string;
  phase: CadencePhase;
  dwellMs: number;
  nextDelayMs: number;
  effectivePagesPerHour: number;
  speedFactor: number;
  pagesRead: number;
}

export interface CadenceProfileState {
  profile: string;
  speedFactor: number;
  cleanStreak: number;
  pagesRead: number;
  recent: Partial<Record<ReadOutcomeKind, number>>;
  effectivePagesPerHour: number;
}
