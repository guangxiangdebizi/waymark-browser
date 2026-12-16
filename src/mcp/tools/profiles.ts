import { z } from 'zod';
import type { ToolContext } from './context.js';

export function registerProfiles({ server, runtime, wrap }: ToolContext) {
  server.registerTool('profiles', {
    description: 'List browser profiles with their proxy route, engine and open tab counts, configure a named profile (proxy, label, color, typing; route changes close its tabs), or park an idle named profile browser while keeping tabs for lazy restoration.',
    inputSchema: {
      action: z.enum(['list', 'configure', 'park']).optional(),
      profile: z.string().min(1).max(32).optional(),
      proxy: z.string().max(512).optional(),
      label: z.string().max(64).optional(),
      color: z.string().max(7).optional(),
      typing: z.string().max(32).optional()
    }
  }, wrap('profiles', async args => {
    const action = args.action ?? 'list';
    if (action === 'park') {
      if (!args.profile) throw new Error('profiles park requires profile name');
      return runtime.parkProfile(args.profile);
    }
    if (action === 'configure') {
      const { profile, proxy, label, color, typing } = args;
      if (!profile) throw new Error('profiles configure requires profile name');
      return runtime.reconfigureProfile(profile, { proxy, label, color, typing });
    }
    return { profiles: await runtime.profiles(args.profile), settings: runtime.settingsProvenance() };
  }));
}
