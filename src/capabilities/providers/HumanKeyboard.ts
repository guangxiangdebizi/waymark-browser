import { executePlan, executeTypingSteps, typeKey } from '../execution/CdpExecutor.js';
import type { Page } from 'playwright-core';
import { throwIfUserAborted } from '../../core/abortRegistry.js';
import {
  DEFAULT_TYPING,
  type CapabilityManifest, type KeyboardActor, type KeyboardContext, type KeyboardInput,
  type TypingCadenceOptions, type TypingModel, type TypingOptions, type TypingStep
} from '../../core/options.js';
import { planTypingSteps, resolveCadenceOptions } from './typingCadence.js';

export { DEFAULT_TYPING, type KeyboardActor, type KeyboardContext, type KeyboardInput, type TypingCadenceOptions, type TypingOptions };

/** Human-paced typing: selectable speed tiers, burst rhythm, uneven gaps, word/punctuation pauses and corrected typos (#14). */
export class HumanKeyboard implements KeyboardActor {
  readonly manifest: CapabilityManifest = {
    id: 'action.keyboard.human', version: '0.2.0', kind: 'action', runtime: 'node', dataEgress: 'local-only',
    description: 'Human-paced typing with selectable speed tiers (slow/normal/fast/burst-paste/instant), burst cadence and corrected typos.'
  };
  private readonly base: Partial<TypingCadenceOptions>;

  constructor(options: Partial<TypingCadenceOptions> = {}) {
    this.base = { ...options };
  }

  async invoke(input: KeyboardInput): Promise<void> {
    const { page, text, ...context } = input;
    await this.type(page, text, context);
  }

  async type(page: Page, text: string, context?: KeyboardContext): Promise<void> {
    const resolved = resolveCadenceOptions(this.base, context?.speed, context?.typing, context?.habits);
    const steps = planTypingSteps(text, resolved, Boolean(context?.isContentEditable));
    await executePlan(page, {kind: 'keys', steps}, context);
  }
}

/** Hybrid long-text human typing: commits natural clause/line chunks and keystroke-types the tail (#14). */
export class BurstPasteKeyboard implements KeyboardActor {
  readonly manifest: CapabilityManifest = {
    id: 'action.keyboard.burst', version: '0.1.0', kind: 'action', runtime: 'node', dataEgress: 'local-only',
    description: 'Hybrid human typing: natural chunk commits with cognitive pauses and keystroke tail.'
  };
  private readonly inner: HumanKeyboard;

  constructor(options: Partial<TypingCadenceOptions> = {}) {
    this.inner = new HumanKeyboard({ ...options, tier: 'burst-paste' });
  }

  async invoke(input: KeyboardInput): Promise<void> { await this.inner.invoke(input); }
  async type(page: Page, text: string, context?: KeyboardContext): Promise<void> { await this.inner.type(page, text, context); }
}

/** The pre-0.4 behaviour: every key pressed and released immediately, 8 ms apart (honours explicit call speed/typing overrides). */
export class FastKeyboard implements KeyboardActor {
  readonly manifest: CapabilityManifest = {
    id: 'action.keyboard.fast', version: '0.2.0', kind: 'action', runtime: 'node', dataEgress: 'local-only',
    description: 'Fast typing: instant key presses 8 ms apart.'
  };

  async type(page: Page, text: string, context?: KeyboardContext): Promise<void> {
    if (context?.speed || context?.typing) {
      const resolved = resolveCadenceOptions({ tier: 'fast' }, context.speed, context.typing);
      await executeTypingSteps(page, planTypingSteps(text, resolved, Boolean(context.isContentEditable)), context);
      return;
    }
    await context?.ensureFocus?.();
    // Key by key, so that a cancelled or timed-out call stops where it is.
    for (const char of text) {
      throwIfUserAborted(context?.signal);
      await typeKey(page, char, 8);
    }
  }

  async invoke(input: KeyboardInput): Promise<void> {
    const { page, text, ...context } = input;
    await this.type(page, text, context);
  }
}

/** A pluggable typing cadence model (module or external JSONL process); falls back to `HumanKeyboard` on failure (#14). */
export class PluginKeyboard implements KeyboardActor {
  readonly manifest: CapabilityManifest;
  private readonly fallback: HumanKeyboard;

  constructor(private readonly model: TypingModel, baseOptions?: Partial<TypingCadenceOptions>) {
    this.manifest = {
      id: model.manifest.id, version: model.manifest.version ?? '0.0.0', kind: 'action',
      runtime: model.manifest.runtime ?? 'node', dataEgress: 'local-only',
      description: model.manifest.description ?? 'Custom typing cadence model'
    };
    this.fallback = new HumanKeyboard(baseOptions);
  }

  async invoke(input: KeyboardInput): Promise<void> {
    const { page, text, ...context } = input;
    await this.type(page, text, context);
  }

  async type(page: Page, text: string, context?: KeyboardContext): Promise<void> {
    const speed = context?.speed ?? context?.typing?.tier ?? 'normal';
    try {
      const plan = await this.model.planTyping({
        text, textLength: [...text].length, speed,
        profile: context?.profile, url: context?.url, isContentEditable: context?.isContentEditable
      });
      if (Array.isArray(plan)) {
        await executeTypingSteps(page, sanitizeSteps(plan), context);
        return;
      }
      if (plan && typeof plan === 'object') {
        const resolved = resolveCadenceOptions(undefined, plan.tier ?? speed, { ...plan, ...context?.typing });
        await executeTypingSteps(page, planTypingSteps(text, resolved, Boolean(context?.isContentEditable)), context);
        return;
      }
    } catch (error) {
      console.warn(`[waymark] keyboard model ${this.manifest.id} failed, falling back to HumanKeyboard: ${error instanceof Error ? error.message : error}`);
    }
    await this.fallback.type(page, text, context);
  }

  async close(): Promise<void> { await this.model.close?.(); }
}

function sanitizeSteps(steps: TypingStep[]): TypingStep[] {
  return steps.slice(0, 10000).map(step => {
    if (step.kind === 'insert') return { kind: 'insert', text: String(step.text ?? ''), pauseMs: boundMs(step.pauseMs) };
    if (step.kind === 'newline') return { kind: 'newline', pauseMs: boundMs(step.pauseMs) };
    if (step.kind === 'typo') return { kind: 'typo', wrong: String(step.wrong ?? '').slice(0, 1) || 'a', char: String(step.char ?? '').slice(0, 1), dwellMs: boundMs(step.dwellMs, 2, 500), gapMs: boundMs(step.gapMs), backspaceGapMs: boundMs(step.backspaceGapMs ?? step.gapMs) };
    const dwellMs = boundMs(step.dwellMs, 2, 500);
    return { kind: 'key', char: String(step.char ?? '').slice(0, 1), dwellMs, gapMs: boundMs(step.gapMs, -(dwellMs - 1)) };
  });
}

function boundMs(value: unknown, min = 0, max = 3000): number {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(Number(value)))) : min;
}
