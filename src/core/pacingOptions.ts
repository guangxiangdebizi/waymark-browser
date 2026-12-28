/** Settings of the human pacing capability, their defaults and the bound every delay is kept in. */
export interface PacingOptions {
  reactionMs: Record<string, number>;
  reactionSpread: number;
  readPerLineMs: number;
  readCapMs: number;
  commitMs: [number, number];
  fieldGapMs: number;
  /** Pause between the steps of a batch, and of a `wait_jitter` without `ms`: a median, kept within 110-680 ms. */
  batchGapMs: number;
  /** Given: the same place in a run always draws the same delay, so a run can be repeated. Left out: chance. */
  seed?: string | number;
}

export const DEFAULT_PACING: PacingOptions = {
  reactionMs: { click: 850, hover: 600, fill: 1000, type: 950, select: 1000, press: 450, scroll: 550, paste: 900, copy: 700, navigate: 700 },
  reactionSpread: 0.35,
  readPerLineMs: 90,
  readCapMs: 2200,
  commitMs: [300, 900],
  fieldGapMs: 520,
  batchGapMs: 240
};

export function clampDelay(ms: unknown): number {
  return Number.isFinite(ms) ? Math.max(0, Math.min(8000, Number(ms))) : 0;
}
