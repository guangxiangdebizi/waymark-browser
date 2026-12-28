import { DEFAULT_CADENCE } from '../capabilities/providers/SessionCadence.js';
import type { SessionCadenceOptions } from '../core/readTypes.js';

/** What one site gets through one exit at most, and how long it is left alone after it refused (#135). */
export interface Pace {
  /** Shortest time from the end of one visit to a site to the start of the next through the same exit. */
  gapMs: number;
  /** Random extra, as a share of the gap. */
  jitter: number;
  /** How long a site rests after it answered with a challenge, a sign-in page, 403 or 429. Doubles with each refusal that follows a rest. */
  cooldownMs: number;
  maxCooldownMs: number;
  /** Visits to one site through one exit, whoever makes them. */
  perHour: number;
  perDay: number;
  /** Visits to all sites through one exit, as a multiple of what one site gets. */
  exitShare: number;
  /** After this many visits without a pause in between, the site is left alone for a while. */
  sessionVisits: [number, number];
  breakMs: [number, number];
  /** What is left of the pace of an exit for each further site that refuses it within an hour, and the least of it. */
  slowdown: number;
  slowest: number;
  random: () => number;
}
const HOUR = 3600_000;

/**
 * The limits come from browser.cadence, which says the same things for reading by agents, so that there is one place to
 * change them. A day has twelve full hours of it: with the default of 120 pages an hour that is one visit a minute around
 * the clock, which is what a group may be registered for (freeOffsets), so no group loses a visit to it.
 */
export function paceOf(cadence: Pick<Required<SessionCadenceOptions>, 'pagesPerHourBudget' | 'tempo' | 'awayEveryPages' | 'awayMs' | 'challengePenalty' | 'minSpeedFactor'>): Pace {
  const perHour = Math.max(1, Math.round(cadence.pagesPerHourBudget * cadence.tempo));
  return { gapMs: 45_000, jitter: 0.2, cooldownMs: 3 * HOUR, maxCooldownMs: 48 * HOUR, perHour, perDay: 12 * perHour, exitShare: 4,
    sessionVisits: cadence.awayEveryPages, breakMs: cadence.awayMs, slowdown: 1 - cadence.challengePenalty, slowest: cadence.minSpeedFactor, random: Math.random };
}
export const DEFAULT_PACE: Readonly<Pace> = paceOf(DEFAULT_CADENCE);
