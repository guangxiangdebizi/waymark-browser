import { z } from 'zod';
import { restrictedPrincipal } from '../../core/auth/access.js';
import { breakerFor } from '../../ecosystem/CircuitBreaker.js';
import { usage } from '../../errors.js';
import type { ToolContext } from './context.js';
import { LIFECYCLE_ACTIONS, profileLifecycle, withGroups, withSync } from './profileLifecycle.js';

export function registerProfiles({ server, runtime, wrap, memory }: ToolContext) {
  const memories = () => { if (!memory) throw usage('This Waymark keeps no memory of profiles.'); return memory; };
  server.registerTool('profiles', {
    description: 'List profiles (default): proxy, engine, group, Persona. health: rates, timings, failures, circuits, reads. configure: "" resets; route/engine/device/extension changes close idle browser. create by name; duplicate to; delete idle to trash; restore/purge; groups; templates (template+profile saves); export excludes secrets; import by externalId; extensions list/install zip/crx; retire rotates Persona; benchmark tests it; migrate Electron to Chrome/Edge; pool status; memory notes; remember adds, forget clears.',
    inputSchema: {
      action: z.enum(['list', 'health', 'retire', 'benchmark', 'pool', 'configure', 'park', 'delete', 'migrate', 'reset_breaker', 'memory', 'remember', 'forget', ...LIFECYCLE_ACTIONS]).optional(),
      targetEngine: z.enum(['chrome', 'edge']).optional(),
      dryRun: z.boolean().optional().describe('migrate: only say what would move.'),
      profile: z.string().min(1).max(32).optional(),
      to: z.string().max(64).optional().describe('duplicate: new name; groups: new group name, "" removes it.'),
      group: z.string().max(64).optional(),
      template: z.string().max(32).optional(),
      anonymous: z.boolean().optional().describe('create only: make a visitor that keeps no sign-ins and may use public nodes.'),
      data: z.unknown().optional().describe('import: an export, or rows of {name, externalId, group, options}.'),
      extension: z.string().max(1024).optional(),
      region: z.string().max(32).optional(),
      proxy: z.string().max(512).optional(),
      directHosts: z.array(z.string().max(253)).optional().describe('configure: hosts that go around its proxy.'),
      geo: z.string().max(32).optional(),
      engine: z.string().max(16).optional(),
      browserMode: z.enum(['compat', 'kernel', '']).optional().describe('configure: compatibility, locally approved kernel or "" for the original behavior. Close tabs first.'),
      persona: z.string().max(8).optional(),
      languages: z.union([z.array(z.string().max(35)).max(10), z.string().max(400)]).optional(),
      extensions: z.string().max(1100).optional(),
      device: z.union([z.string().max(2000), z.record(z.string(), z.unknown())]).optional().describe('configure: {gpu, screen, cores, memory, change, seed, keepSiteData, unchecked, apply} or "gpu=RTX 5070; change=exit" (docs/profiles.md).'),
      label: z.string().max(64).optional(),
      color: z.string().max(7).optional(),
      typing: z.string().max(32).optional(),
      memory: z.record(z.string(), z.unknown()).optional().describe('remember: {notes, sopPlaybook, lastUrl, facts: {name: text or null}, expectedRevision}.')
    }
  }, wrap('profiles', async args => {
    const action = args.action ?? 'list';
    if ((LIFECYCLE_ACTIONS as readonly string[]).includes(action)) return profileLifecycle(runtime, action as typeof LIFECYCLE_ACTIONS[number], args);
    if (action === 'memory') return memories().read(args.profile);
    if (action === 'remember') return memories().remember(args.profile, args.memory);
    if (action === 'forget') return memories().forget(args.profile);
    if (action === 'park') {
      if (!args.profile) throw new Error('profiles park requires profile name');
      return runtime.parkProfile(args.profile);
    }
    if (action === 'configure') {
      const { profile, proxy, directHosts, geo, engine, browserMode, persona, languages, extensions, device, label, color, typing, group } = args;
      if (!profile) throw new Error('profiles configure requires profile name');
      const changes = { proxy, directHosts, geo, engine, browserMode, persona, languages, extensions, device, label, color, typing };
      // The group is the profile store's, not a setting: it changes on its own and needs no relaunch.
      const grouped = group === undefined ? undefined : await profileLifecycle(runtime, 'groups', { profile, group }) as { group: string | null };
      if (grouped && Object.values(changes).every(value => value === undefined)) return { profile, ...grouped };
      return { ...(await runtime.reconfigureProfile(profile, changes)), ...(grouped ? { group: grouped.group } : {}) };
    }
    if (action === 'retire') {
      if (!args.profile) throw new Error('profiles retire requires profile name');
      return runtime.retireProfile(args.profile, args.region);
    }
    if (action === 'pool') return runtime.network({ action: 'status' });
    if (action === 'delete' || action === 'migrate' || action === 'reset_breaker') {
      if (!args.profile) throw usage(`profiles ${action} needs profile.`);
      if (action === 'delete') return runtime.deleteProfile(args.profile);
      if (action === 'migrate') return runtime.migrateProfile(args.profile, { targetEngine: args.targetEngine, dryRun: args.dryRun === true });
      return { ok: true, breaker: breakerFor(runtime.audit).reset(args.profile) };
    }
    if (action === 'benchmark') return await runtime.benchmarkPersonas();
    if (action === 'health') return { profiles: await runtime.profilesHealth(args.profile) };
    // Where the settings come from names every profile.
    const profiles = withSync(runtime, withGroups(runtime, await runtime.profiles(args.profile))).map(profile => ({ ...profile, ...(memory?.summary(profile.name) ? { memory: memory.summary(profile.name) } : {}) }));
    return { profiles, ...(restrictedPrincipal() ? {} : { settings: runtime.settingsProvenance() }) };
  }));
}
