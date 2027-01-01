import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { SYSTEM_ACTOR } from '../../audit/Actor.js';
import type { ProfileOptions } from '../../core/options.js';
import { LIVE_FIELDS, RESTART_FIELDS } from '../../core/profileSchema.js';
import { secretsOf } from '../../core/secrets/instance.js';
import { revealSettings } from '../../core/secrets/settingsSecrets.js';
import { checkSettings, noteSettingProblems } from '../../core/settingsCheck.js';
import { declaredProfiles, settingsCandidates, settingsWriteTarget } from '../../core/settingsProvenance.js';
import { DEFAULT_PROFILE, profileSettings, replaceProfiles } from '../../profiles.js';
import { invalidateProfileCaches, noteConfiguredEngine } from './profileCaches.js';
import { hasActiveTabs } from './ProfileSettingsFile.js';
import { forgetCookies } from '../hygiene/parkedCookies.js';
import { requireProfileKernel, syncedProfile } from '../engine/browserModes.js';
import type { RuntimeState } from './RuntimeState.js';

/**
 * Profiles edited in the settings files while Waymark runs (#79). The files are the desired state and `config.profiles`
 * is what runs; every tab opening, listing and live change first brings the second to the first. A profile with open
 * tabs keeps running as it is and is reported as pending: an edit of a file never closes a tab. A managed-pool route or
 * another data folder needs a restart, as it does through `profiles configure`. Of the rest, src/core/liveSettings.ts names
 * what is read again; every other setting is read at the start.
 */
export interface SettingsPending { changed: string[]; appliesWhen: 'tabs-closed' | 'restart' }
interface SyncState {
  signature?: string;
  desired: Record<string, ProfileOptions>;
  /** Profiles no settings file declares: the configuration files' own. */
  base: Record<string, ProfileOptions>;
  pending: Map<string, SettingsPending>;
  error?: string;
  running: Promise<void>;
}

const states = new WeakMap<RuntimeState, SyncState>();
/** Which edits reach a profile with open tabs, and which wait for a restart: src/core/profileSchema.ts says (#114). */
const LIVE = LIVE_FIELDS;

function files(s: RuntimeState): string[] {
  const listed = settingsCandidates(s.config);
  return listed.length ? [...listed.slice(0, -1).map(file => resolve(file)), settingsWriteTarget(s.config)] : [];
}

function signatureOf(paths: string[]): string {
  return paths.map(path => { try { const { mtimeMs, size, ino } = statSync(path); return `${mtimeMs}:${size}:${ino}`; } catch { return '-'; } }).join('|');
}

/** The profiles the settings files declare now, a later file's entry replacing an earlier one whole. */
function readProfiles(paths: string[], config: RuntimeState['config']): Record<string, ProfileOptions> {
  const merged: Record<string, ProfileOptions> = {};
  for (const path of paths) {
    if (!existsSync(path)) continue;
    const raw = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) as { profiles?: unknown } | null;
    noteSettingProblems(config, path, checkSettings(path, raw, 'settings'));
    // The file keeps a proxy login as a reference ({secret:login-…}); what runs needs the login itself (#113, #117).
    const data = raw && typeof raw === 'object' ? revealSettings(() => secretsOf(config), raw, path) : raw;
    const profiles = data?.profiles;
    if (profiles === undefined) continue;
    if (!profiles || typeof profiles !== 'object' || Array.isArray(profiles)) throw new Error('profiles: expected an object of name → options');
    Object.assign(merged, profiles);
  }
  return merged;
}

function stateOf(s: RuntimeState): SyncState {
  let state = states.get(s);
  if (!state) {
    state = { desired: {}, base: declaredProfiles(s.config) ?? { ...s.config.profiles }, pending: new Map(), running: Promise.resolve() };
    states.set(s, state);
  }
  return state;
}

function reread(s: RuntimeState, state: SyncState): void {
  const paths = files(s), signature = signatureOf(paths);
  if (signature === state.signature) return;
  state.signature = signature;
  try {
    const desired = { ...state.base, ...readProfiles(paths, s.config) };
    profileSettings({ ...s.config, profiles: desired });
    state.desired = desired;
    state.error = undefined;
  } catch (error) {
    // Half-written or mistaken: what runs stays, the mistake is named, and the next edit is read again.
    state.desired = { ...s.config.profiles };
    state.error = error instanceof Error ? error.message : String(error);
    s.audit?.record({ action: 'settings.reload_failed', status: 'warning', actor: SYSTEM_ACTOR, detail: { error: state.error } });
  }
}

const changedKeys = (a: ProfileOptions = {}, b: ProfileOptions = {}) =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(key => !isDeepStrictEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));

function hasOpenTabs(s: RuntimeState, name: string): boolean {
  if (s.updatingProfiles.has(name) || s.openingProfiles.has(name)) return true;
  return [...s.pages].some(([id, page]) => !page.isClosed() && (s.pageProfiles?.get(id) ?? DEFAULT_PROFILE) === name);
}

const poolSelector = (options?: ProfileOptions) => typeof options?.proxy === 'string' && options.proxy.startsWith('pool:') ? options.proxy.slice(5).trim() : undefined;

/** Bring one profile to `next` (undefined: no longer declared). Its browser, idle, is closed so the next tab starts anew. */
async function applyProfile(s: RuntimeState, name: string, next: ProfileOptions | undefined, changed: string[]): Promise<void> {
  const previous = s.config.profiles?.[name];
  const put = (value?: ProfileOptions) => {
    const profiles = { ...s.config.profiles };
    if (value) profiles[name] = value; else delete profiles[name];
    replaceProfiles(s.config, profiles);
    s.pool?.setRoute(name, poolSelector(value));
  };
  const relaunch = Boolean(previous) && changed.some(key => !LIVE.has(key));
  s.updatingProfiles.add(name);
  try {
    if (changed.includes('browserMode') && next?.browserMode === 'kernel') {
      if (previous && syncedProfile(s.config, name)) throw new Error('Stop sync before selecting a local kernel.');
      await requireProfileKernel(s.config);
    }
    if (relaunch) {
      await (await s.profileContexts?.get(name))?.close();
      await s.externalEngines?.closeProfile(name);
    }
    put(next);
    try { if (relaunch && next) await s.driver?.reconfigureProfile?.(name); }
    catch (error) { put(previous); await s.driver?.reconfigureProfile?.(name).catch(() => undefined); throw error; }
    if (changed.includes('browserMode')) forgetCookies(s.config, name);
    if (next) noteConfiguredEngine(s.config, name, next);
    if (relaunch || !next) invalidateProfileCaches(s, name);
    s.audit?.record({ action: 'settings.reloaded', status: 'info', actor: SYSTEM_ACTOR, detail: { profile: name, ...(next ? { changed: changed.join(',') } : { removed: true }) } });
  } finally { s.updatingProfiles.delete(name); }
}

async function pass(s: RuntimeState, state: SyncState): Promise<void> {
  reread(s, state);
  state.pending.clear();
  const live = s.config.profiles ?? {};
  for (const name of new Set([...Object.keys(live), ...Object.keys(state.desired)])) {
    const now = live[name], next = state.desired[name], changed = changedKeys(now, next);
    if (!changed.length && Boolean(now) === Boolean(next)) continue;
    if (now && next && changed.some(key => RESTART_FIELDS.has(key))) { state.pending.set(name, { changed, appliesWhen: 'restart' }); continue; }
    if (now && !changed.every(key => LIVE.has(key)) && (hasOpenTabs(s, name) || (changed.includes('browserMode') && hasActiveTabs(s, name)))) { state.pending.set(name, { changed, appliesWhen: 'tabs-closed' }); continue; }
    try { await applyProfile(s, name, next, changed); }
    catch (error) {
      state.pending.set(name, { changed, appliesWhen: 'tabs-closed' });
      s.audit?.record({ action: 'settings.reload_failed', status: 'warning', actor: SYSTEM_ACTOR, detail: { profile: name, error: error instanceof Error ? error.message : String(error) } });
    }
  }
}

/** Apply what changed in the settings files since the last call. Two stat calls when nothing did; never throws. */
export function syncSettings(s: RuntimeState): Promise<void> {
  // Shard workers hold their own copy of the settings: sharded profiles change at a restart, as with configure.
  if (s.shards?.isEnabled()) return Promise.resolve();
  const state = stateOf(s);
  return state.running = state.running.then(() => pass(s, state)).catch(() => undefined);
}

/** A profile's edits that wait, with the entry they lead to, and the last reading error. */
export function pendingSettings(s: RuntimeState, name: string): (SettingsPending & { next?: ProfileOptions }) | undefined {
  const state = states.get(s), pending = state?.pending.get(name);
  return pending ? { ...pending, ...(state!.desired[name] ? { next: state!.desired[name] } : {}) } : undefined;
}
export function settingsError(s: RuntimeState): string | undefined { return states.get(s)?.error; }
