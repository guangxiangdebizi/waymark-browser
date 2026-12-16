import { z } from 'zod';
import { CAPABILITY_SLOTS, type CapabilitySlot } from '../../capabilities/slots.js';
import { CircuitBreaker } from '../../ecosystem/CircuitBreaker.js';
import { PluginRuntime } from '../../ecosystem/PluginRuntime.js';
import type { ChallengeBroker } from '../../challenge/ChallengeBroker.js';
import type { BrowserRuntime } from '../../browser/BrowserRuntime.js';
import type { ToolContext } from './context.js';

const instances = new WeakMap<BrowserRuntime, { breaker: CircuitBreaker; runtime: PluginRuntime }>();

function getEcosystem(rt: BrowserRuntime, challenges: ChallengeBroker) {
  let pair = instances.get(rt);
  if (!pair) {
    const breaker = new CircuitBreaker(rt.audit);
    pair = { breaker, runtime: new PluginRuntime(rt, challenges, breaker) };
    instances.set(rt, pair);
  }
  return pair;
}

export function registerPluginsTools({ server, runtime, wrap }: ToolContext, challenges: ChallengeBroker) {
  server.registerTool('capabilities', {
    description: 'List registered local providers with versions and data-egress metadata.',
    inputSchema: {}
  }, wrap('capabilities', async () => runtime.capabilities.list()));
  server.registerTool('plugins', {
    description: 'Manage native dual-track workflow plugins, hot-swappable capability slots (including discriminator.content, discriminator.risk, policy.browser), and profile circuit breakers (#7).',
    inputSchema: {
      action: z.enum(['list', 'inspect', 'validate', 'run', 'slots', 'set_slot', 'breaker_status', 'breaker_reset']),
      name: z.string().min(1).max(300).optional(),
      dryRun: z.boolean().optional(),
      slot: z.enum(CAPABILITY_SLOTS).optional(),
      provider: z.string().min(1).max(160).optional(),
      profile: z.string().min(1).max(32).optional()
    }
  }, wrap('plugins', async args => {
    const eco = getEcosystem(runtime, challenges);
    if (args.action === 'slots') return runtime.slots();
    if (args.action === 'set_slot') {
      if (!args.slot || !args.provider) throw new Error('set_slot requires slot and provider');
      runtime.setSlot(args.slot as CapabilitySlot, args.provider);
      return { ok: true, slots: runtime.slots() };
    }
    if (args.action === 'breaker_status') return { breakers: args.profile ? [eco.breaker.statusFor(args.profile)] : eco.breaker.listStatuses() };
    if (args.action === 'breaker_reset') {
      if (!args.profile) throw new Error('breaker_reset requires profile');
      return eco.breaker.reset(args.profile);
    }
    if (args.action === 'list') return { plugins: await eco.runtime.discover() };
    if (!args.name) throw new Error(`${args.action} requires name (plugin id or file path)`);
    if (args.action === 'inspect' || args.action === 'validate') {
      const loaded = await eco.runtime.load(args.name);
      return { valid: true, manifest: loaded.manifest, hasScript: Boolean(loaded.run) };
    }
    return await eco.runtime.run(args.name, { dryRun: args.dryRun });
  }));
}
