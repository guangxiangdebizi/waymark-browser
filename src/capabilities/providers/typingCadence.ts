import {
  DEFAULT_TYPING, TYPING_SPEED_TIERS,
  type TypingCadenceOptions, type TypingSpeedTier, type TypingStep
} from '../../core/options.js';
import { COMMON_HABITS, seededDraws, type ProfileHabits } from '../../core/profileHabits.js';

export type ResolvedTypingCadence = Required<Omit<TypingCadenceOptions, 'siteRules'>>;

export const TYPING_TIER_PRESETS: Record<TypingSpeedTier, ResolvedTypingCadence> = {
  slow: {
    ...DEFAULT_TYPING, tier: 'slow',
    burstLength: [3, 7], burstFactor: 0.9, overlap: COMMON_HABITS.overlap,
    punctuationPauseMultiplier: 1.7, newlinePauseMultiplier: 2.1,
    chunkSize: [48, 110], chunkPauseMs: [90, 240], tailChars: [6, 14],
    allowRichTextTypos: false
  },
  normal: {
    tier: 'normal', dwellMedianMs: 46, dwellSpread: 0.28, gapMedianMs: 50, gapSpread: 0.38,
    burstLength: [5, 14], burstFactor: 0.74, overlap: COMMON_HABITS.overlap, wordPauseMs: [24, 95],
    punctuationPauseMultiplier: 1.55, newlinePauseMultiplier: 1.9,
    thinkPauseChance: 0.015, thinkPauseMs: [160, 480], typoChance: 0.008,
    chunkSize: [48, 110], chunkPauseMs: [80, 220], tailChars: [6, 14],
    allowRichTextTypos: false
  },
  fast: {
    tier: 'fast', dwellMedianMs: 10, dwellSpread: 0.28, gapMedianMs: 14, gapSpread: 0.38,
    burstLength: [8, 22], burstFactor: 0.6, overlap: 0, wordPauseMs: [6, 24],
    punctuationPauseMultiplier: 1.35, newlinePauseMultiplier: 1.65,
    thinkPauseChance: 0.005, thinkPauseMs: [55, 150], typoChance: 0,
    chunkSize: [48, 110], chunkPauseMs: [65, 175], tailChars: [6, 14],
    allowRichTextTypos: false
  },
  'burst-paste': {
    tier: 'burst-paste', dwellMedianMs: 10, dwellSpread: 0.28, gapMedianMs: 14, gapSpread: 0.38,
    burstLength: [8, 22], burstFactor: 0.6, overlap: 0, wordPauseMs: [6, 24],
    punctuationPauseMultiplier: 1.35, newlinePauseMultiplier: 1.65,
    thinkPauseChance: 0.004, thinkPauseMs: [50, 130], typoChance: 0,
    chunkSize: [48, 110], chunkPauseMs: [65, 175], tailChars: [6, 14],
    allowRichTextTypos: false
  },
  instant: {
    tier: 'instant', dwellMedianMs: 4, dwellSpread: 0.15, gapMedianMs: 4, gapSpread: 0.2,
    burstLength: [16, 32], burstFactor: 0.8, overlap: 0, wordPauseMs: [0, 4],
    punctuationPauseMultiplier: 1, newlinePauseMultiplier: 1.2,
    thinkPauseChance: 0, thinkPauseMs: [0, 0], typoChance: 0,
    chunkSize: [120, 260], chunkPauseMs: [2, 8], tailChars: [0, 0],
    allowRichTextTypos: false
  }
};

const ROWS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm'];
const PUNCTUATION = new Set([',', '.', ';', ':', '!', '?', '，', '。', '；', '：', '！', '？']);

export function isTypingSpeedTier(value: unknown): value is TypingSpeedTier {
  return typeof value === 'string' && (TYPING_SPEED_TIERS as readonly string[]).includes(value);
}

function cleanPartial(opts?: Partial<TypingCadenceOptions>): Partial<Omit<TypingCadenceOptions, 'siteRules'>> {
  if (!opts) return {};
  const { siteRules: _ignored, ...rest } = opts;
  return Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)) as Partial<Omit<TypingCadenceOptions, 'siteRules'>>;
}

/**
 * Resolve effective cadence parameters: an explicit tier reset starts from that tier's preset before applying overrides.
 * `habits` are how the profile's person types. They shape the `slow` tier, which is a person's own pace; the other
 * tiers are a hurry someone asked for and keep their numbers. Whatever a setting or a call names wins over them.
 */
export function resolveCadenceOptions(
  base?: Partial<TypingCadenceOptions>,
  overrideTier?: TypingSpeedTier,
  overrideOpts?: Partial<TypingCadenceOptions>,
  habits?: ProfileHabits
): ResolvedTypingCadence {
  const presetOf = (tier: TypingSpeedTier) => tier === 'slow' && habits ? { ...TYPING_TIER_PRESETS.slow, ...cadenceOfHabits(habits) } : TYPING_TIER_PRESETS[tier];
  const explicitTier = overrideTier ?? overrideOpts?.tier;
  if (explicitTier && explicitTier !== base?.tier) {
    return { ...presetOf(explicitTier), ...cleanPartial(overrideOpts), tier: explicitTier };
  }
  const tier = explicitTier ?? base?.tier ?? 'slow';
  return { ...presetOf(tier), ...cleanPartial(base), ...cleanPartial(overrideOpts), tier };
}

/** Plan a full sequence of typing steps for `text` under `cadence` (#14). */
export function planTypingSteps(text: string, cadence: ResolvedTypingCadence, isContentEditable = false, random = Math.random): TypingStep[] {
  const normalized = text.replace(/\r\n/g, '\n');
  if (!normalized) return [];
  if (cadence.tier === 'instant') return planInstantSteps(normalized, cadence, random);
  if (cadence.tier === 'burst-paste') return planBurstPasteSteps(normalized, cadence, isContentEditable, random);
  return planKeystrokeSteps(normalized, cadence, isContentEditable, random);
}

function planInstantSteps(text: string, cadence: ResolvedTypingCadence, random: () => number): TypingStep[] {
  const lines = text.split('\n');
  const steps: TypingStep[] = [];
  const pause = () => Math.round(between(...cadence.chunkPauseMs, random));
  for (let i = 0; i < lines.length; i++) {
    const last = i === lines.length - 1; // the pauses separate steps, and nothing follows the last line
    if (lines[i]) steps.push({ kind: 'insert', text: lines[i], pauseMs: last ? 0 : pause() });
    if (!last) steps.push({ kind: 'newline', pauseMs: pause() });
  }
  return steps;
}

function planBurstPasteSteps(text: string, cadence: ResolvedTypingCadence, isContentEditable: boolean, random: () => number): TypingStep[] {
  const chars = [...text];
  if (chars.length <= 24) return planKeystrokeSteps(text, { ...cadence, tier: 'fast' }, isContentEditable, random);
  const rawTail = Math.round(between(...cadence.tailChars, random));
  const tailCount = clamp(rawTail, 4, Math.min(16, Math.floor(chars.length / 3)));
  const splitAt = chars.length - tailCount;
  const body = chars.slice(0, splitAt).join('');
  const tail = chars.slice(splitAt).join('');
  const steps: TypingStep[] = [];
  const lines = body.split('\n');
  for (let i = 0; i < lines.length; i++) {
    for (const chunk of splitNaturalChunks(lines[i], cadence.chunkSize, random)) {
      steps.push({ kind: 'insert', text: chunk, pauseMs: Math.round(between(...cadence.chunkPauseMs, random)) });
    }
    if (i < lines.length - 1) steps.push({ kind: 'newline', pauseMs: Math.round(between(...cadence.chunkPauseMs, random)) });
  }
  steps.push(...planKeystrokeSteps(tail, { ...cadence, tier: 'fast' }, isContentEditable, random));
  return steps;
}

function splitNaturalChunks(line: string, range: [number, number], random: () => number): string[] {
  if (!line) return [];
  const chars = [...line];
  const chunks: string[] = [];
  let cursor = 0;
  while (cursor < chars.length) {
    const target = Math.round(between(range[0], range[1], random));
    if (cursor + target >= chars.length) { chunks.push(chars.slice(cursor).join('')); break; }
    let end = cursor + target;
    const lookahead = Math.min(chars.length, end + 18);
    for (let j = end; j < lookahead; j++) {
      if (chars[j] === ' ' || PUNCTUATION.has(chars[j])) { end = j + 1; break; }
    }
    chunks.push(chars.slice(cursor, end).join(''));
    cursor = end;
  }
  return chunks;
}

function planKeystrokeSteps(text: string, cadence: ResolvedTypingCadence, isContentEditable: boolean, random: () => number): TypingStep[] {
  const steps: TypingStep[] = [];
  const allowTypos = !isContentEditable || cadence.allowRichTextTypos;
  const minDwell = cadence.dwellMedianMs >= 80 ? 35 : Math.max(4, Math.round(cadence.dwellMedianMs * 0.35));
  const maxDwell = Math.max(minDwell + 15, Math.round(cadence.dwellMedianMs * 3.1));
  const minGap = cadence.gapMedianMs >= 80 ? 25 : Math.max(3, Math.round(cadence.gapMedianMs * 0.3));
  const maxGap = Math.max(minGap + 40, Math.round(cadence.gapMedianMs * 7.5));
  let burstLeft = Math.round(between(...cadence.burstLength, random));
  let inBurst = false;
  const chars = [...text];
  const overlapChance = chanceOfOverlap(chars, cadence.overlap);

  for (const [index, ch] of chars.entries()) {
    const dwellMs = Math.round(clamp(lognormal(cadence.dwellMedianMs, cadence.dwellSpread, random), minDwell, maxDwell));
    const scale = inBurst ? cadence.burstFactor : 1;
    let gap = clamp(lognormal(cadence.gapMedianMs * scale, cadence.gapSpread, random), minGap, maxGap);
    if (ch === ' ') gap += between(...cadence.wordPauseMs, random);
    else if (PUNCTUATION.has(ch)) gap *= cadence.punctuationPauseMultiplier;
    else if (ch === '\n') gap *= cadence.newlinePauseMultiplier;
    const thinks = random() < cadence.thinkPauseChance;
    if (thinks) gap += between(...cadence.thinkPauseMs, random);
    // The next key is on its way down while this one is still held.
    else if (canOverlap(ch, chars[index + 1]) && random() < overlapChance) gap = -dwellMs * between(...OVERLAP_PART, random);
    const gapMs = Math.round(gap);

    if (--burstLeft <= 0) { burstLeft = Math.round(between(...cadence.burstLength, random)); inBurst = false; }
    else inBurst = ch !== ' ' && ch !== '\n';

    if (ch === '\n') { steps.push({ kind: 'newline', pauseMs: gapMs }); continue; }
    if (!/^[\x20-\x7e]$/.test(ch)) { steps.push({ kind: 'insert', text: ch, pauseMs: gapMs }); continue; }
    if (allowTypos && /^[a-z]$/i.test(ch) && random() < cadence.typoChance) {
      const backspaceGapMs = Math.round(clamp(lognormal(cadence.gapMedianMs, cadence.gapSpread, random), minGap, maxGap));
      steps.push({ kind: 'typo', wrong: neighborKey(ch, random), char: ch, dwellMs, gapMs: Math.max(minGap, gapMs), backspaceGapMs });
      continue;
    }
    steps.push({ kind: 'key', char: ch, dwellMs, gapMs });
  }
  return steps;
}

/** Part of the hold that two overlapping keys share. An engineering choice: the study counts overlaps and does not time them. */
const OVERLAP_PART: [number, number] = [0.1, 0.6];

/** Letters into the next letter or a space. The same key twice has to come up first, and a held Shift is not modelled. */
function canOverlap(ch: string, next: string | undefined): boolean {
  return next !== undefined && /^[a-z]$/i.test(ch) && /^[a-z ]$/i.test(next) && ch.toLowerCase() !== next.toLowerCase();
}

/** `overlap` counts all key pairs, as the study does; only some can overlap here, so those do it more often. */
function chanceOfOverlap(chars: string[], overlap: number): number {
  if (!(overlap > 0) || chars.length < 2) return 0;
  const able = chars.reduce((count, ch, index) => count + Number(canOverlap(ch, chars[index + 1])), 0);
  return able ? Math.min(1, overlap * (chars.length - 1) / able) : 0;
}

/** Ordinary running text, for asking what a cadence comes to. */
const SAMPLE = 'The quick review of our spring catalogue is ready, and the team would like your notes before Friday. Please check the prices, the photos and the delivery times for each item. If something looks wrong, write a short comment next to it.';

const stepMs = (step: TypingStep): number => step.kind === 'key' ? step.dwellMs + step.gapMs
  : step.kind === 'typo' ? step.dwellMs * 3 + (step.backspaceGapMs ?? step.gapMs) * 2 + step.gapMs : step.pauseMs;

/** Mean time a character takes under `cadence`, over the same few plans of the sample each time. */
function msPerCharacter(cadence: ResolvedTypingCadence): number {
  let total = 0;
  for (let seed = 1; seed <= SAMPLE_PLANS; seed++) for (const step of planTypingSteps(SAMPLE, cadence, false, seededDraws(seed))) total += stepMs(step);
  return total / SAMPLE_PLANS / SAMPLE.length;
}
const SAMPLE_PLANS = 4;

/** Words of five characters a minute that `cadence` comes to in running text, corrected mistakes and pauses included. */
export function wordsPerMinute(cadence: ResolvedTypingCadence): number {
  const key = JSON.stringify(cadence), known = speeds.get(key);
  if (known) return known;
  const speed = 12_000 / msPerCharacter(cadence);
  if (speeds.size > 500) speeds.clear();
  speeds.set(key, speed);
  return speed;
}
const speeds = new Map<string, number>();

/** What someone in a hurry does, one after the other: types faster, then puts the text in by parts, then at once. */
const HURRY: TypingSpeedTier[] = ['normal', 'fast', 'burst-paste', 'instant'];

/** The first pace, from `own` on, at which `characters` take no longer than `ms`. Nothing when `own` will do. */
export function paceInTime(own: ResolvedTypingCadence, characters: number, ms: number, base?: Partial<TypingCadenceOptions>): TypingSpeedTier | undefined {
  const takes = (cadence: ResolvedTypingCadence) => characters * 12_000 / wordsPerMinute(cadence), usual = takes(own);
  if (usual <= ms) return undefined;
  return HURRY.find(tier => { const time = takes(resolveCadenceOptions(base, tier)); return time <= ms && time < usual; }) ?? 'instant';
}

const solved = new Map<string, Partial<ResolvedTypingCadence>>();

/**
 * The cadence of a person: their hold and overlap as they are, the pauses between words and thoughts shorter for a
 * faster typist in proportion, and the gap between keys whatever makes the whole come to their words per minute.
 */
export function cadenceOfHabits(habits: ProfileHabits): Partial<ResolvedTypingCadence> {
  const key = `${habits.wordsPerMinute}|${habits.holdMs}|${habits.overlap}`;
  const known = solved.get(key);
  if (known) return known;
  const base = TYPING_TIER_PRESETS.slow;
  const pace = Math.min(1, SLOW_WPM / habits.wordsPerMinute);
  const scaled = ([low, high]: [number, number]): [number, number] => [Math.round(low * pace), Math.round(high * pace)];
  const fixed = {
    // The study gives the mean hold; the plan draws a lognormal around its median.
    dwellMedianMs: Math.round(habits.holdMs / Math.exp(base.dwellSpread ** 2 / 2)), overlap: habits.overlap,
    wordPauseMs: scaled(base.wordPauseMs), thinkPauseMs: scaled(base.thinkPauseMs)
  };
  // The time per character grows almost in a straight line with the gap: two points give the line, a third corrects it.
  const wanted = 12_000 / habits.wordsPerMinute, timeAt = (gapMedianMs: number) => msPerCharacter({ ...base, ...fixed, gapMedianMs });
  let low = 20, high = 200, below = timeAt(low), above = timeAt(high);
  const meet = () => Math.min(400, Math.max(5, low + (wanted - below) * (high - low) / (above - below)));
  const guess = meet(), found = timeAt(guess);
  if (found < wanted) { low = guess; below = found; } else { high = guess; above = found; }
  const cadence = { ...fixed, gapMedianMs: Math.round(low === high ? low : meet()) };
  if (solved.size > 500) solved.clear();
  solved.set(key, cadence);
  return cadence;
}
/** What the slow tier's own pauses belong to: its speed before profiles had habits. */
const SLOW_WPM = 41;

export function neighborKey(ch: string, random = Math.random): string {
  const lower = ch.toLowerCase();
  for (const row of ROWS) {
    const i = row.indexOf(lower);
    if (i < 0) continue;
    const j = i === 0 ? 1 : i === row.length - 1 ? i - 1 : i + (random() < 0.5 ? -1 : 1);
    return ch === lower ? row[j] : row[j].toUpperCase();
  }
  return ch;
}

export function lognormal(median: number, spread: number, random = Math.random): number {
  const u = 1 - random(), v = random();
  return median * Math.exp(spread * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v));
}
export function between(min: number, max: number, random = Math.random): number { return min + random() * (max - min); }
export function clamp(value: number, min: number, max: number): number { return Math.min(max, Math.max(min, value)); }
