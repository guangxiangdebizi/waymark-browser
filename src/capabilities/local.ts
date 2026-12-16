import type { AppConfig } from '../core/options.js';
import { CapabilityRegistry } from './CapabilityRegistry.js';
import { InputActor } from './providers/InputActor.js';
import { BurstPasteKeyboard, FastKeyboard, HumanKeyboard } from './providers/HumanKeyboard.js';
import { HumanPacing, NoPacing } from './providers/Pacing.js';
import { AdaptivePlanner, DriftPlanner } from './providers/IdlePlanners.js';
import { DdddOcrWorker } from './providers/DdddOcrWorker.js';
import { ClipboardProvider } from './ClipboardProvider.js';
import { SystemClipboardProvider } from './SystemClipboardProvider.js';
import { ContentDiscriminatorHeuristic, DeclarativePolicyBaseline, RiskDiscriminatorHeuristic } from './providers/discriminators.js';
import { AdaptiveSessionCadence } from './providers/SessionCadence.js';
import { loadPlugins } from './plugins.js';

export function createLocalCapabilities(config: AppConfig): CapabilityRegistry {
  const registry = new CapabilityRegistry();
  registry.register(new InputActor(config.browser.mouse));
  registry.register(new HumanKeyboard(config.browser.typing));
  registry.register(new BurstPasteKeyboard(config.browser.typing));
  registry.register(new FastKeyboard());
  registry.register(new HumanPacing(config.browser.pacing));
  registry.register(new NoPacing());
  registry.register(new AdaptivePlanner());
  registry.register(new DriftPlanner());
  registry.register(new DdddOcrWorker(config.challenge));
  registry.register(new ClipboardProvider());
  registry.register(new SystemClipboardProvider(config.browser.systemPasteSettleMs));
  registry.register(new ContentDiscriminatorHeuristic());
  registry.register(new RiskDiscriminatorHeuristic());
  registry.register(new DeclarativePolicyBaseline());
  registry.register(new AdaptiveSessionCadence(config.browser.cadence));
  return registry;
}

/** Built-in capabilities plus the plugins listed in `capabilities.plugins`. */
export async function createCapabilities(config: AppConfig): Promise<CapabilityRegistry> {
  const registry = createLocalCapabilities(config);
  const builtin = registry.get('action.pointer.bezier') as unknown as InputActor;
  await loadPlugins(config, registry, builtin);
  const defaults = { pointer: 'action.pointer.bezier', keyboard: 'action.keyboard.human', pacing: 'action.pacing.human', idle: 'idle.adaptive', challengeOcr: 'challenge.ocr.ddddocr', clipboard: 'action.clipboard.virtual', discriminatorContent: 'discriminator.content.heuristic', discriminatorRisk: 'discriminator.risk.heuristic', policyBrowser: 'policy.browser.declarative', sessionCadence: 'session.cadence.adaptive' } as const;
  for (const key of Object.keys(defaults) as Array<keyof typeof defaults>) {
    if (config.capabilities[key] === undefined) { config.capabilities[key] = defaults[key]; continue; }
    if (!registry.list().some(item => item.id === config.capabilities[key])) {
      console.warn(`[waymark] ${key} provider ${config.capabilities[key]} is not registered; using ${defaults[key]}`);
      config.capabilities[key] = defaults[key];
    }
  }
  return registry;
}
