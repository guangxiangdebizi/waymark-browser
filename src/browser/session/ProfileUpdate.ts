import { accessSync, constants, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { atomicWriteFileSync } from '../../core/atomicWrite.js';
import { settingsWriteTarget } from '../../core/settingsProvenance.js';
import { usage } from '../../errors.js';
import { checkProfile, DEFAULT_PROFILE, profileSettings, replaceProfiles, type ProfileOptions } from '../../profiles.js';
import { parkProfile } from '../hygiene/ProfileParking.js';
import type { RuntimeState } from './RuntimeState.js';

const fields = new Set(['proxy', 'label', 'color', 'typing']);

function candidate(s: RuntimeState, name: string, changes: unknown) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw usage('Expected profile settings.');
  const patch = Object.entries(changes).filter(([, v]) => v !== undefined);
  if (!patch.length || patch.some(([k, v]) => !fields.has(k) || typeof v !== 'string')) throw usage('Expected proxy, label, color or typing tier.');
  const original = s.config.profiles ?? {};
  const next: ProfileOptions = { ...original[name], ...Object.fromEntries(patch) };
  const profiles = { ...original, [name]: next };
  if (patch.some(([k, v]) => k === 'proxy' && v.includes('@'))) throw usage('Configure proxy credentials in local settings only.');
  profileSettings({ ...s.config, profiles });
  const old = profileSettings(s.config).profiles.get(name);
  return { next, recycle: !!old && next.proxy !== original[name]?.proxy };
}

function readSettings(file: string) {
  const data = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  if (!data || typeof data !== 'object' || Array.isArray(data) || (data.profiles !== undefined &&
    (!data.profiles || typeof data.profiles !== 'object' || Array.isArray(data.profiles)))) throw usage('Invalid local profile settings.');
  return data;
}

function canClose(s: RuntimeState, id: number) {
  s.assertAllowed(id);
  s.writeGuard(id);
  const owner = s.tabOwnership.get(id);
  const opener = s.openers.get(id);
  if (owner?.touched || opener?.agent === 'human' || (!opener && !owner?.taskId)) return false;
  return !s.held(id) && !s.pendingClose.has(id) && !s.reusing.has(id) && !s.capturing.has(s.page(id)) &&
    !s.tabTakeovers.has(id) && !s.pinnedPages.has(id) && !s.waiting.has(id) &&
    !(owner?.taskId && s.takeover.has(owner.taskId)) && !s.challengeOpen(id) && !s.humanHelp?.pending(id);
}

export async function parkNamedProfile(s: RuntimeState, name: string) {
  s.assertNotPaused();
  checkProfile(s.config, name);
  if (name === DEFAULT_PROFILE || s.shards?.isEnabled()) throw usage('Park requires a named profile on an unsharded instance.');
  if (s.updatingProfiles.has(name) || s.openingProfiles.has(name)) throw usage('The profile is busy. Retry when idle.');
  s.updatingProfiles.add(name);
  try {
    for (const [id, page] of s.pages) {
      if (s.pageProfiles.get(id) !== name || (s.driver && !s.externalEngines.has(page))) continue;
      if (!canClose(s, id)) throw usage('Finish active work or hand back the profile before parking.');
    }
    const parked = await parkProfile(s, name);
    s.ops.persistWorkspace();
    return { profile: name, parked: parked.map(tab => tab.id) };
  } finally { s.updatingProfiles.delete(name); }
}

async function recycleProfile(s: RuntimeState, name: string) {
  if (s.driver && !s.driver.reconfigureProfile) throw usage('This driver requires a restart for route changes.');
  const tabs = [...s.pages].filter(([id]) => s.pageProfiles.get(id) === name);
  if (tabs.some(([id]) => !canClose(s, id))) throw usage('Finish active work or hand back the profile before switching routes.');
  for (const [id, page] of tabs) {
    if (s.pages.get(id) !== page) continue;
    const closed = await s.ops.closeTab(id, () => s.pages.get(id) === page && canClose(s, id));
    if (!closed.closed) throw usage('The profile became busy. Retry when idle.');
  }
  const context = await s.profileContexts.get(name);
  if (context) await context.close();
  await s.externalEngines.closeProfile(name);
  return tabs.length;
}

export async function updateProfile(s: RuntimeState, name: string, changes: unknown) {
  s.assertNotPaused();
  if (s.shards?.isEnabled()) throw usage('Reconfigure sharded profiles at restart.');
  if (s.updatingProfiles.has(name) || s.openingProfiles.has(name)) throw usage('The profile is busy. Retry when idle.');
  const { next, recycle } = candidate(s, name, changes);
  // Single target (issue #55): the configured settingsFile, even when only the desktop fallback file exists yet.
  const path = settingsWriteTarget(s.config);
  mkdirSync(dirname(path), { recursive: true });
  readSettings(path);
  accessSync(dirname(path), constants.W_OK);
  if (existsSync(path)) accessSync(path, constants.W_OK);
  s.updatingProfiles.add(name);
  try {
    const closed = recycle ? await recycleProfile(s, name) : 0;
    const previous = s.config.profiles?.[name];
    replaceProfiles(s.config, { ...s.config.profiles, [name]: next });
    try {
      if (recycle) await s.driver?.reconfigureProfile?.(name);
      const data = readSettings(path);
      data.profiles = { ...data.profiles, [name]: next };
      atomicWriteFileSync(path, JSON.stringify(data, null, 2));
    } catch (error) {
      const rollback = { ...s.config.profiles };
      if (previous) rollback[name] = previous;
      else delete rollback[name];
      replaceProfiles(s.config, rollback);
      if (recycle) await s.driver?.reconfigureProfile?.(name);
      throw error;
    }
    return { profile: name, configured: true, recycled: recycle, closed, settingsFile: path };
  } finally { s.updatingProfiles.delete(name); }
}
