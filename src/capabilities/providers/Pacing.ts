import { clampDelay, DEFAULT_PACING, type CapabilityManifest, type PacingContext, type PacingModel, type PacingOptions } from '../../core/options.js';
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
  constructor(options: Partial<PacingOptions> = {}) { this.options = { ...DEFAULT_PACING, ...options, reactionMs: { ...DEFAULT_PACING.reactionMs, ...options.reactionMs } }; }

  delay(context: PacingContext): number {
    const o = this.options;
    if (context.kind === 'field') return lognormal(o.fieldGapMs, o.reactionSpread);
    const reaction = lognormal(o.reactionMs[context.kind] ?? 800, o.reactionSpread);
    const reading = Math.min(o.readCapMs, context.shownLines * o.readPerLineMs);
    const commit = context.commit ? between(...o.commitMs) : 0;
    return Math.max(0, reaction + reading + commit - context.sinceObservedMs);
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
  return Boolean(name) && /button|submit|link|a$/i.test(role ?? '') && COMMIT.test(name!);
}

export function lognormal(median: number, spread: number): number {
  const u = 1 - Math.random(), v = Math.random();
  return median * Math.exp(spread * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v));
}
function between(min: number, max: number): number { return min + Math.random() * (max - min); }
