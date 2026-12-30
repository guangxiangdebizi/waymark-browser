import { z } from 'zod';
import { CAPABILITY_SLOTS, type CapabilitySlot } from '../../capabilities/slots.js';
import { channelsOf } from '../../channels/Channels.js';
import { onNetwork } from '../../core/paths.js';
import { WaymarkError } from '../../errors.js';

const USER_OWNED_SLOTS = new Set<string>(['policy.safety', 'discriminator.risk', 'notifier']);
/** Where a person's sign-ins are kept is not a choice an agent is offered at all (#123). */
const AGENT_SLOTS = CAPABILITY_SLOTS.filter(slot => slot !== 'sync.storage');
import { pluginsOf } from '../../ecosystem/PluginRuntime.js';
import { plazaOf } from '../../ecosystem/plaza/service.js';
import { agentRunHint, recipesOf } from '../../ecosystem/recipes/service.js';
import type { ChallengeBroker } from '../../challenge/ChallengeBroker.js';
import type { ToolContext } from './context.js';

export function registerPluginsTools({ server, runtime, wrap }: ToolContext, challenges: ChallengeBroker) {
  server.registerTool('capabilities', {
    description: 'List registered local providers with versions and data-egress metadata.',
    inputSchema: {}
  }, wrap('capabilities', async () => [...runtime.capabilities.list(), ...channelsOf(runtime).registry.list().map(({ id, version, kind, dataEgress, description }) => ({ id, version, kind, dataEgress, description }))]));
  server.registerTool('plugins', {
    description: 'Workflow plugins, the capability slots with their providers, and the circuit breakers of profiles. plaza_search finds packages by name; plaza_propose asks a person to install one.',
    inputSchema: {
      action: z.enum(['list', 'inspect', 'validate', 'run', 'slots', 'set_slot', 'breaker_status', 'breaker_reset', 'plaza_search', 'plaza_propose']),
      name: z.string().min(1).max(300).optional(),
      dryRun: z.boolean().optional(),
      slot: z.enum(AGENT_SLOTS).optional(),
      provider: z.string().min(1).max(160).optional(),
      profile: z.string().min(1).max(32).optional()
    }
  }, wrap('plugins', async args => {
    const eco = pluginsOf(runtime, challenges);
    if (args.action === 'slots') return runtime.slots();
    if (args.action === 'set_slot') {
      if (!args.slot || !args.provider) throw new Error('set_slot requires slot and provider');
      if (USER_OWNED_SLOTS.has(args.slot)) {
        throw new WaymarkError('ACTION_DENIED', `Slot "${args.slot}" is user-owned and cannot be modified via MCP; change it in local settings.`);
      }
      runtime.setSlot(args.slot as CapabilitySlot, args.provider);
      return { ok: true, slots: runtime.slots() };
    }
    if (args.action === 'breaker_status') return { breakers: args.profile ? [eco.breaker.statusFor(args.profile)] : eco.breaker.listStatuses() };
    if (args.action === 'breaker_reset') {
      throw new WaymarkError('ACTION_DENIED', 'Circuit breaker resets are user-owned and cannot be self-cleared via MCP. The user clears it in Settings, under profiles.');
    }
    if (args.action === 'plaza_search') return { packages: plazaOf(runtime, challenges).registry.search(args.name ?? '').map(({ manifest, ...rest }) => ({ id: manifest.id, kind: manifest.kind, version: manifest.version, description: manifest.description, ...rest,
      // A recipe (#94) runs with its inputs through the schedules tool, once or on a schedule; inspect shows its form.
      ...(manifest.automation?.recipe ? { recipe: { effects: manifest.automation.effects, inputs: manifest.automation.recipe.inputs.required, run: agentRunHint(manifest.id, Object.keys(manifest.automation.recipe.inputs.properties)) } } : {}) })) };
    if (args.action === 'plaza_propose') {
      if (!args.name) throw new Error('plaza_propose requires name (the package id)');
      // An agent proposes; installing, trusting code and granting permissions stay with the person (#125).
      const request = plazaOf(runtime, challenges).registry.propose(args.name, { person: false, label: 'mcp' });
      return { pending: true, request, next: 'The person approves or declines it in the Waymark console, under Capabilities. Nothing is installed until then.' };
    }
    if (args.action === 'list') {
      const { plugins, skipped } = eco.runtime.scan();
      return skipped.length ? { plugins, skipped } : { plugins };
    }
    if (!args.name) throw new Error(`${args.action} requires name (plugin id or file path)`);
    if (onNetwork(args.name)) throw new WaymarkError('ACTION_DENIED', `${args.name} is on another computer. Nothing was looked at. Name the id of a plugin, or a file of this computer.`, { reason: 'NOT_THIS_COMPUTER' });
    const recipes = recipesOf(runtime, challenges);
    if (recipes.list().some(item => item.id === args.name)) {
      // A recipe: its form and phases, or a run without inputs; with inputs it runs through schedules (agentRunHint).
      if (args.action !== 'run') { const recipe = await recipes.show(args.name); return { recipe, run: agentRunHint(args.name, Object.keys(recipe.inputs.properties)) }; }
      return await recipes.run(args.name, { profile: args.profile }, { person: false, label: 'mcp', via: 'agent' });
    }
    if (args.action === 'inspect' || args.action === 'validate') {
      const loaded = await eco.runtime.load(args.name);
      return { valid: true, manifest: loaded.manifest, hasScript: Boolean(loaded.module), ...(loaded.module ? { sha256: loaded.module.sha256, trusted: eco.runtime.isTrusted(loaded) } : {}) };
    }
    // An automation a person installed from the plaza runs here, through the same runner and its guardrails (#125).
    const plaza = plazaOf(runtime, challenges);
    if (plaza.registry.installed().some(entry => entry.id === args.name && entry.kind === 'automation')) return await plaza.runAutomation(args.name, { dryRun: args.dryRun });
    return await eco.runtime.run(args.name, { dryRun: args.dryRun });
  }));
}
