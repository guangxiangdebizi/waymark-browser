import type { Page } from 'playwright-core';
import {
  DEFAULT_TYPING, TYPING_SPEED_TIERS,
  type KeyboardContext, type TypingCadenceOptions, type TypingSpeedTier, type TypingStep
} from '../../core/options.js';

export type ResolvedTypingCadence = Required<Omit<TypingCadenceOptions, 'siteRules'>>;

export const TYPING_TIER_PRESETS: Record<TypingSpeedTier, ResolvedTypingCadence> = {
  slow: {
    ...DEFAULT_TYPING, tier: 'slow',
    burstLength: [3, 7], burstFactor: 0.9,
    punctuationPauseMultiplier: 1.7, newlinePauseMultiplier: 2.1,
    chunkSize: [48, 110], chunkPauseMs: [90, 240], tailChars: [6, 14],
    allowRichTextTypos: false
  },
  normal: {
    tier: 'normal', dwellMedianMs: 46, dwellSpread: 0.28, gapMedianMs: 50, gapSpread: 0.38,
    burstLength: [5, 14], burstFactor: 0.74, wordPauseMs: [24, 95],
    punctuationPauseMultiplier: 1.55, newlinePauseMultiplier: 1.9,
    thinkPauseChance: 0.015, thinkPauseMs: [160, 480], typoChance: 0.008,
    chunkSize: [48, 110], chunkPauseMs: [80, 220], tailChars: [6, 14],
    allowRichTextTypos: false
  },
  fast: {
    tier: 'fast', dwellMedianMs: 10, dwellSpread: 0.28, gapMedianMs: 14, gapSpread: 0.38,
    burstLength: [8, 22], burstFactor: 0.6, wordPauseMs: [6, 24],
    punctuationPauseMultiplier: 1.35, newlinePauseMultiplier: 1.65,
    thinkPauseChance: 0.005, thinkPauseMs: [55, 150], typoChance: 0,
    chunkSize: [48, 110], chunkPauseMs: [65, 175], tailChars: [6, 14],
    allowRichTextTypos: false
  },
  'burst-paste': {
    tier: 'burst-paste', dwellMedianMs: 10, dwellSpread: 0.28, gapMedianMs: 14, gapSpread: 0.38,
    burstLength: [8, 22], burstFactor: 0.6, wordPauseMs: [6, 24],
    punctuationPauseMultiplier: 1.35, newlinePauseMultiplier: 1.65,
    thinkPauseChance: 0.004, thinkPauseMs: [50, 130], typoChance: 0,
    chunkSize: [48, 110], chunkPauseMs: [65, 175], tailChars: [6, 14],
    allowRichTextTypos: false
  },
  instant: {
    tier: 'instant', dwellMedianMs: 4, dwellSpread: 0.15, gapMedianMs: 4, gapSpread: 0.2,
    burstLength: [16, 32], burstFactor: 0.8, wordPauseMs: [0, 4],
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

/** Resolve effective cadence parameters: an explicit tier reset starts from that tier's preset before applying overrides. */
export function resolveCadenceOptions(
  base?: Partial<TypingCadenceOptions>,
  overrideTier?: TypingSpeedTier,
  overrideOpts?: Partial<TypingCadenceOptions>
): ResolvedTypingCadence {
  const explicitTier = overrideTier ?? overrideOpts?.tier;
  if (explicitTier && explicitTier !== base?.tier) {
    return { ...TYPING_TIER_PRESETS[explicitTier], ...cleanPartial(overrideOpts), tier: explicitTier };
  }
  const tier = explicitTier ?? base?.tier ?? 'slow';
  return { ...TYPING_TIER_PRESETS[tier], ...cleanPartial(base), ...cleanPartial(overrideOpts), tier };
}

/** Plan a full sequence of typing steps for `text` under `cadence` (#14). */
export function planTypingSteps(text: string, cadence: ResolvedTypingCadence, isContentEditable = false): TypingStep[] {
  const normalized = text.replace(/\r\n/g, '\n');
  if (!normalized) return [];
  if (cadence.tier === 'instant') return planInstantSteps(normalized, cadence);
  if (cadence.tier === 'burst-paste') return planBurstPasteSteps(normalized, cadence, isContentEditable);
  return planKeystrokeSteps(normalized, cadence, isContentEditable);
}

function planInstantSteps(text: string, cadence: ResolvedTypingCadence): TypingStep[] {
  const lines = text.split('\n');
  const steps: TypingStep[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]) steps.push({ kind: 'insert', text: lines[i], pauseMs: Math.round(between(...cadence.chunkPauseMs)) });
    if (i < lines.length - 1) steps.push({ kind: 'newline', pauseMs: Math.round(between(...cadence.chunkPauseMs)) });
  }
  return steps;
}

function planBurstPasteSteps(text: string, cadence: ResolvedTypingCadence, isContentEditable: boolean): TypingStep[] {
  const chars = [...text];
  if (chars.length <= 24) return planKeystrokeSteps(text, { ...cadence, tier: 'fast' }, isContentEditable);
  const rawTail = Math.round(between(...cadence.tailChars));
  const tailCount = clamp(rawTail, 4, Math.min(16, Math.floor(chars.length / 3)));
  const splitAt = chars.length - tailCount;
  const body = chars.slice(0, splitAt).join('');
  const tail = chars.slice(splitAt).join('');
  const steps: TypingStep[] = [];
  const lines = body.split('\n');
  for (let i = 0; i < lines.length; i++) {
    for (const chunk of splitNaturalChunks(lines[i], cadence.chunkSize)) {
      steps.push({ kind: 'insert', text: chunk, pauseMs: Math.round(between(...cadence.chunkPauseMs)) });
    }
    if (i < lines.length - 1) steps.push({ kind: 'newline', pauseMs: Math.round(between(...cadence.chunkPauseMs)) });
  }
  steps.push(...planKeystrokeSteps(tail, { ...cadence, tier: 'fast' }, isContentEditable));
  return steps;
}

function splitNaturalChunks(line: string, range: [number, number]): string[] {
  if (!line) return [];
  const chars = [...line];
  const chunks: string[] = [];
  let cursor = 0;
  while (cursor < chars.length) {
    const target = Math.round(between(range[0], range[1]));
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

function planKeystrokeSteps(text: string, cadence: ResolvedTypingCadence, isContentEditable: boolean): TypingStep[] {
  const steps: TypingStep[] = [];
  const allowTypos = !isContentEditable || cadence.allowRichTextTypos;
  const minDwell = cadence.dwellMedianMs >= 80 ? 35 : Math.max(4, Math.round(cadence.dwellMedianMs * 0.35));
  const maxDwell = Math.max(minDwell + 15, Math.round(cadence.dwellMedianMs * 3.1));
  const minGap = cadence.gapMedianMs >= 80 ? 25 : Math.max(3, Math.round(cadence.gapMedianMs * 0.3));
  const maxGap = Math.max(minGap + 40, Math.round(cadence.gapMedianMs * 7.5));
  let burstLeft = Math.round(between(...cadence.burstLength));
  let inBurst = false;

  for (const ch of text) {
    const dwellMs = Math.round(clamp(lognormal(cadence.dwellMedianMs, cadence.dwellSpread), minDwell, maxDwell));
    const scale = inBurst ? cadence.burstFactor : 1;
    let gap = clamp(lognormal(cadence.gapMedianMs * scale, cadence.gapSpread), minGap, maxGap);
    if (ch === ' ') gap += between(...cadence.wordPauseMs);
    else if (PUNCTUATION.has(ch)) gap *= cadence.punctuationPauseMultiplier;
    else if (ch === '\n') gap *= cadence.newlinePauseMultiplier;
    if (Math.random() < cadence.thinkPauseChance) gap += between(...cadence.thinkPauseMs);
    const gapMs = Math.round(gap);

    if (--burstLeft <= 0) { burstLeft = Math.round(between(...cadence.burstLength)); inBurst = false; }
    else inBurst = ch !== ' ' && ch !== '\n';

    if (ch === '\n') { steps.push({ kind: 'newline', pauseMs: gapMs }); continue; }
    if (!/^[\x20-\x7e]$/.test(ch)) { steps.push({ kind: 'insert', text: ch, pauseMs: gapMs }); continue; }
    if (allowTypos && /^[a-z]$/i.test(ch) && Math.random() < cadence.typoChance) {
      const backspaceGapMs = Math.round(clamp(lognormal(cadence.gapMedianMs, cadence.gapSpread), minGap, maxGap));
      steps.push({ kind: 'typo', wrong: neighborKey(ch), char: ch, dwellMs, gapMs, backspaceGapMs });
      continue;
    }
    steps.push({ kind: 'key', char: ch, dwellMs, gapMs });
  }
  return steps;
}

/** Execute planned `TypingStep[]` against a Playwright `Page`, guarding focus across async editor re-renders. */
export async function executeTypingSteps(page: Page, steps: TypingStep[], context?: KeyboardContext): Promise<void> {
  if (!steps.length) return;
  await context?.ensureFocus?.();
  let sinceCheck = 0;
  for (const step of steps) {
    if (sinceCheck >= 20) { await context?.ensureFocus?.(); sinceCheck = 0; }
    sinceCheck++;
    let waited = 0;
    if (step.kind === 'insert') {
      await page.keyboard.insertText(step.text);
      waited = step.pauseMs;
      await sleep(waited);
    } else if (step.kind === 'newline') {
      const key = await context?.newlineKey?.() ?? 'Enter';
      await pressKey(page, key, 22);
      waited = step.pauseMs;
      await sleep(waited);
    } else if (step.kind === 'typo') {
      const fixGap = step.backspaceGapMs ?? step.gapMs;
      await pressKey(page, step.wrong, step.dwellMs);
      await sleep(fixGap);
      await pressKey(page, 'Backspace', step.dwellMs);
      await sleep(fixGap);
      await pressKey(page, step.char, step.dwellMs);
      waited = step.gapMs;
      await sleep(waited);
    } else {
      await pressKey(page, step.char, step.dwellMs);
      waited = step.gapMs;
      await sleep(waited);
    }
    if (waited >= 80) { await context?.ensureFocus?.(); sinceCheck = 0; }
  }
}

async function pressKey(page: Page, key: string, dwellMs: number): Promise<void> {
  if (key.includes('+') && typeof page.keyboard.press === 'function') {
    await page.keyboard.press(key, { delay: Math.max(4, Math.round(dwellMs)) });
    return;
  }
  await page.keyboard.down(key);
  // Touch-typing rollover: sub-12ms holds yield once without paying a full 15.6ms Windows timer tick before keyUp.
  if (dwellMs <= 12) await new Promise<void>(resolve => setImmediate(resolve));
  else await sleep(dwellMs);
  await page.keyboard.up(key);
}

export function neighborKey(ch: string): string {
  const lower = ch.toLowerCase();
  for (const row of ROWS) {
    const i = row.indexOf(lower);
    if (i < 0) continue;
    const j = i === 0 ? 1 : i === row.length - 1 ? i - 1 : i + (Math.random() < 0.5 ? -1 : 1);
    return ch === lower ? row[j] : row[j].toUpperCase();
  }
  return ch;
}

export function lognormal(median: number, spread: number): number {
  const u = 1 - Math.random(), v = Math.random();
  return median * Math.exp(spread * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v));
}
export function between(min: number, max: number): number { return min + Math.random() * (max - min); }
export function clamp(value: number, min: number, max: number): number { return Math.min(max, Math.max(min, value)); }
function sleep(ms: number): Promise<void> { return ms > 0 ? new Promise(resolve => setTimeout(resolve, Math.round(ms))) : Promise.resolve(); }
