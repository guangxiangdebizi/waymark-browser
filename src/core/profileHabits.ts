import type { Page } from 'playwright-core';

/**
 * How one person types and points (#180): drawn once from a seed kept with the profile (src/core/profileStore.ts), so
 * a profile stays the same person across restarts and two profiles are two people. These are the numbers a profile
 * has when nobody set any: a value set by hand, for a call, a site, the profile or all of them, always wins.
 *
 * The spread between people comes from published studies of people. No number here was fitted to a detector's output.
 */
export interface ProfileHabits {
  /** Words of five characters a minute, in running text. */
  wordsPerMinute: number;
  /** Mean time a key is held. */
  holdMs: number;
  /** Share of key pairs in which the next key goes down before the last one is up. */
  overlap: number;
  /** Bits a second when pointing (Fitts). */
  bitsPerSecond: number;
  /** How far a path bends away from the straight line, as a share of its length. */
  bend: number;
}

/**
 * Dhakal, Feit, Kristensson and Oulasvirta, "Observations on Typing from 136 Million Keystrokes", CHI 2018, table 4.
 * Population: 168,960 volunteers of an online typing test, mean age 24.5 (SD 11.2), 218 countries, 68% in the US,
 * 98% on a laptop's or a separate keyboard, copying English sentences. Each entry is the mean and the SD between
 * people; `withSpeed` is its correlation with words per minute.
 */
export const TYPING_STUDY = {
  wordsPerMinute: { mean: 51.56, sd: 20.2 },
  holdMs: { mean: 116.25, sd: 23.88, withSpeed: -0.29 },
  overlap: { mean: 0.25, sd: 0.17, withSpeed: 0.73 }
} as const;

/**
 * Soukoreff and MacKenzie, "Towards a standard for pointing device evaluation", Int. J. Human-Computer Studies 61,
 * 2004, table 4: throughput of a mouse in the studies that followed ISO 9241-9, published 1998 to 2004. Population: the
 * laboratory participants of four research groups, with five mouse models. The two numbers are the lowest and the
 * highest mean of a study. People differ by more than studies do, and the paper gives no spread between people.
 */
export const POINTING_STUDY = { bitsPerSecond: { low: 3.7, high: 4.9 } } as const;

/**
 * Engineering choices, not published numbers. A profile must not type slower than Waymark did before it had habits
 * (41 words a minute at the default tier), so the slow third of the people in the study is not drawn; nor is the fastest
 * tenth, whose keys would overlap more than half of the time. Holds stay within two SD. The bend is around the one
 * every path had before (0.35).
 */
export const HABIT_LIMITS = { wordsPerMinute: [42, 77], holdMs: [70, 165], overlap: [0.03, 0.6], bend: [0.22, 0.4] } as const;

/** What an actor uses for a page of no profile: the middle of the studies. */
export const COMMON_HABITS: ProfileHabits = {
  wordsPerMinute: TYPING_STUDY.wordsPerMinute.mean, holdMs: TYPING_STUDY.holdMs.mean, overlap: TYPING_STUDY.overlap.mean,
  bitsPerSecond: (POINTING_STUDY.bitsPerSecond.low + POINTING_STUDY.bitsPerSecond.high) / 2, bend: 0.35
};

/** mulberry32: the same draws everywhere. */
export function seededDraws(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

const normal = (random: () => number) => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
const within = (value: number, [low, high]: readonly [number, number]) => Math.min(high, Math.max(low, value));

/** The habits of a seed: the same ones each time. Order matters here: a draw added later goes last. */
export function drawHabits(seed: number): ProfileHabits {
  const random = seededDraws(seed);
  const [slowest, fastest] = HABIT_LIMITS.wordsPerMinute;
  const { mean, sd } = TYPING_STUDY.wordsPerMinute;
  let speed: number;
  // Drawn again rather than cut off, so that no speed is more common than its neighbours. About two in three stay.
  do speed = normal(random); while (mean + sd * speed < slowest || mean + sd * speed > fastest);
  const together = (study: { mean: number; sd: number; withSpeed: number }) =>
    study.mean + study.sd * (study.withSpeed * speed + Math.sqrt(1 - study.withSpeed ** 2) * normal(random));
  const holdMs = within(together(TYPING_STUDY.holdMs), HABIT_LIMITS.holdMs);
  const overlap = within(together(TYPING_STUDY.overlap), HABIT_LIMITS.overlap);
  const { low, high } = POINTING_STUDY.bitsPerSecond;
  const bitsPerSecond = low + random() * (high - low);
  const bend = HABIT_LIMITS.bend[0] + random() * (HABIT_LIMITS.bend[1] - HABIT_LIMITS.bend[0]);
  return { wordsPerMinute: mean + sd * speed, holdMs, overlap, bitsPerSecond, bend };
}

const pages = new WeakMap<Page, ProfileHabits>();
/** Notes whose tab this is, for every actor that moves or types in it: agent actions, idle behaviour and solvers. */
export function setPageHabits(page: Page, habits: ProfileHabits | undefined): void { if (habits) pages.set(page, habits); else pages.delete(page); }
export function pageHabits(page: Page): ProfileHabits | undefined { return pages.get(page); }
