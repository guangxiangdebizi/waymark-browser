import type { BrowserRuntime } from '../../browser/BrowserRuntime.js';
import { runtimeStateOf } from '../../browser/session/profileCookieJar.js';
import { createProfile, duplicateProfile, profileStoreOf, purgeProfile, restoreProfile, trashed } from '../../browser/session/ProfileLifecycle.js';
import { changeGroup, exportProfiles, groupsOf, importProfiles, removeTemplate, saveTemplate, setGroup, templatesOf } from '../../browser/session/ProfileTransfer.js';
import type { RuntimeState } from '../../browser/session/RuntimeState.js';
import { ExtensionStore } from '../../browser/extensions/ExtensionStore.js';
import { extensionsStatus } from '../../browser/extensions/extensionStatus.js';
import { usage } from '../../errors.js';
import { syncServiceOf } from '../../sync/service.js';
import type { ProfileSyncStatus } from '../../sync/status.js';

/** What the profiles tool does with a profile's life beyond its settings (#114; src/browser/session/ProfileLifecycle.ts). */
export const LIFECYCLE_ACTIONS = ['create', 'duplicate', 'trash', 'restore', 'purge', 'groups', 'templates', 'export', 'import', 'extensions'] as const;
export type LifecycleAction = typeof LIFECYCLE_ACTIONS[number];

interface LifecycleArgs { profile?: string; to?: string; group?: string; template?: string; data?: unknown; extension?: string; anonymous?: boolean }

const need = (value: string | undefined, action: string, what = 'profile'): string => {
  if (!value) throw usage(`profiles ${action} needs ${what}.`, { action, [what]: what === 'profile' ? 'shop-a' : 'name' });
  return value;
};

export async function profileLifecycle(runtime: BrowserRuntime, action: LifecycleAction, args: LifecycleArgs): Promise<object> {
  const s = runtimeStateOf<RuntimeState>(runtime);
  if (!s) throw new Error('Runtime state is unavailable');
  switch (action) {
    case 'create': return createProfile(s, need(args.profile, action), { anonymous: args.anonymous, ...(args.template ? { template: args.template } : {}), ...(args.group ? { group: args.group } : {}) });
    case 'duplicate': return duplicateProfile(s, need(args.profile, action), need(args.to, action, 'to'));
    case 'trash': return trashed(s);
    case 'restore': return restoreProfile(s, need(args.profile, action));
    case 'purge':
      // Whatever is named goes for good: a template, a group, or a profile in the trash.
      if (args.template) return removeTemplate(s, args.template);
      if (args.extension) return { extension: args.extension, removed: new ExtensionStore(s.config).remove(args.extension) };
      if (args.group !== undefined && !args.profile) return changeGroup(s, args.group, '');
      return purgeProfile(s, need(args.profile, action));
    case 'groups':
      if (args.profile && args.group !== undefined) return setGroup(s, args.profile, args.group);
      if (args.group && args.to !== undefined) return changeGroup(s, args.group, args.to);
      return groupsOf(s);
    case 'templates': return args.template && args.profile ? saveTemplate(s, args.template, args.profile) : templatesOf(s);
    case 'export': return exportProfiles(s);
    case 'import': return importProfiles(s, args.data);
    // Installing needs the person's leave (ExtensionStore.ts); listing does not.
    case 'extensions': return args.extension ? new ExtensionStore(s.config).install(args.extension) : extensionsStatus(s.config);
  }
}

/** The listing with each profile's group; a store that cannot be read leaves the listing as it is. */
/** How a profile that is kept in sync between computers stands (#123); turning sync on and deciding are a person's. */
export function withSync<T extends { name: string }>(runtime: BrowserRuntime, profiles: T[]): Array<T & { sync?: Pick<ProfileSyncStatus, 'state' | 'text' | 'needsPerson'> }> {
  const s = runtimeStateOf<RuntimeState>(runtime), service = s && syncServiceOf(s.config);
  return profiles.map(profile => { const status = service?.statusOf(profile.name); return status ? { ...profile, sync: { state: status.state, text: status.text, ...(status.needsPerson ? { needsPerson: true as const } : {}) } } : profile; });
}

export function withGroups<T extends { name: string }>(runtime: BrowserRuntime, profiles: T[]): Array<T & { group?: string }> {
  const s = runtimeStateOf<RuntimeState>(runtime);
  try {
    const store = s && profileStoreOf(s.config);
    return profiles.map(profile => { const group = store?.get(profile.name)?.group; return group ? { ...profile, group } : profile; });
  } catch { return profiles; }
}
