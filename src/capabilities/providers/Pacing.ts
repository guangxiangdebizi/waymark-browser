import { clampDelay, DEFAULT_PACING, type CapabilityManifest, type PacingContext, type PacingModel, type PacingOptions, type RandomSource } from '../../core/options.js';
export { clampDelay, DEFAULT_PACING, type PacingContext, type PacingModel, type PacingOptions };

/**
 * What a pacing model sees before Waymark carries out an agent's step. It never receives the page:
 * only timing and a coarse description of the step and of what the agent was last shown.
 */
/**
 * Human reaction pacing. A person needs time to read what appeared and decide; an agent that answers faster than that
 * waits for the difference, and an agent that already took longer (an LLM round trip) waits for nothing.
 */
export class HumanPacing implements PacingModel {
  readonly manifest: CapabilityManifest = { id: 'action.pacing.human', version: '0.1.0', kind: 'action', runtime: 'node', dataEgress: 'local-only', description: 'Waits out a human reaction time when the agent answers faster than a person could.' };
  private options: PacingOptions;
  private readonly random: RandomSource;
  /** How often each kind was drawn, which places a draw that is not in a batch. */
  private readonly drawn = new Map<string, number>();
  constructor(options: Partial<PacingOptions> = {}, random?: RandomSource) {
    this.random = random ?? (options.seed === undefined ? CHANCE : seededRandom(options.seed));
    this.options = { ...DEFAULT_PACING, ...options, reactionMs: { ...DEFAULT_PACING.reactionMs, ...options.reactionMs } };
  }

  delay(context: PacingContext): number {
    const o = this.options;
    const random = this.random.at(this.positionOf(context));
    // Between the steps of a batch nothing new is read: a short pause, whatever the agent's own time was.
    if (context.kind === 'batch-step' || context.kind === 'requested-wait') return Math.max(110, Math.min(680, lognormal(o.batchGapMs, 0.38, random)));
    if (context.kind === 'field') return lognormal(o.fieldGapMs, o.reactionSpread, random);
    const reaction = lognormal(o.reactionMs[context.kind] ?? 800, o.reactionSpread, random);
    const reading = Math.min(o.readCapMs, context.shownLines * o.readPerLineMs);
    const commit = context.commit ? between(...o.commitMs, random) : 0;
    return Math.max(0, reaction + reading + commit - context.sinceObservedMs);
  }

  /** A place in the run, never a time: block, step and kind for a batch pause, else its number among those of its kind. */
  private positionOf({ kind, block, index }: PacingContext): string {
    if (block !== undefined) return `${block}/${index ?? 0}/${kind}`;
    const nth = (this.drawn.get(kind) ?? 0) + 1;
    this.drawn.set(kind, nth);
    return `${kind}#${nth}`;
  }

  async invoke(context: PacingContext): Promise<number> { return this.delay(context); }
}

/** No pacing: every step starts as soon as it arrives (the pre-0.5 behaviour). */
export class NoPacing implements PacingModel {
  readonly manifest: CapabilityManifest = { id: 'action.pacing.off', version: '0.1.0', kind: 'action', runtime: 'node', dataEgress: 'local-only', description: 'Steps start immediately.' };
  delay(): number { return 0; }
  async invoke(): Promise<number> { return 0; }
}

const COMMIT = /submit|send|next|continue|confirm|pay|place order|checkout|sign in|log in|register|apply|book|提交|发送|下一步|继续|确认|支付|付款|下单|登录|注册|申请|预约/i;
export function looksLikeCommit(role: string | undefined, name: string | undefined): boolean {
  return Boolean(name) && /button|submit|link|clickable|a$/i.test(role ?? '') && COMMIT.test(name!);
}

const CHANCE: RandomSource = { at: () => Math.random };

/** Numbers that depend on the seed and the position alone (FNV-1a into mulberry32), so order and timing do not matter. */
export function seededRandom(seed: string | number): RandomSource {
  return {
    at: position => {
      let state = 0x811c9dc5;
      for (const char of `${seed}\0${position}`) state = Math.imul(state ^ char.codePointAt(0)!, 0x01000193);
      return () => {
        state = (state + 0x6d2b79f5) | 0;
        let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
        mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
        return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
      };
    }
  };
}

export function lognormal(median: number, spread: number, random: () => number = Math.random): number {
  const u = 1 - random(), v = random();
  return median * Math.exp(spread * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v));
}
function between(min: number, max: number, random: () => number): number { return min + random() * (max - min); }
