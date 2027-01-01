import { isDeepStrictEqual } from 'node:util';
import { hasLegacyElectronBrowsingData, readEngineMode, writeEngineMode } from '../../core/engineState.js';
import { cardCost } from '../../core/deviceOptions.js';
import { secretsOf } from '../../core/secrets/instance.js';
import { CLEARABLE_FIELDS, CONFIGURABLE_FIELDS, configuredValue, PROFILE_FIELDS, RELAUNCH_FIELDS } from '../../core/profileSchema.js';
import { saveSettings } from '../../core/secrets/settingsSecrets.js';
import { settingsWriteTarget } from '../../core/settingsProvenance.js';
import { refusal, usage, WaymarkError } from '../../errors.js';
import {
  checkProfile,
  DEFAULT_PROFILE,
  keepsNoSignIns,
  profileDataDir,
  profileSettings,
  replaceProfiles,
  resolveEnginePolicy,
  type ProfileOptions,
  type ProxyServer,
} from '../../profiles.js';
import { toPlaywright } from '../Cookies.js';
import { currentActor } from '../../audit/Actor.js';
import { givenDirectHosts } from '../network/directHosts.js';
import { exitsOf } from '../network/exits.js';
import { assertExitFree, claimExit } from '../network/sharedExits.js';
import { parkableTabs, workingTask, type LeaseOptions } from '../hygiene/leases.js';
import { personAt } from '../hygiene/PersonWindow.js';
import { isAgent } from '../hygiene/tabOwners.js';
import { parkProfile, parkUnleasedProfile, whileParking } from '../hygiene/ProfileParking.js';
import { invalidateProfileCaches, noteConfiguredEngine } from './profileCaches.js';
import { readElectronProfileCookies, resolveProfileCookieJar } from './profileCookieJar.js';
import type { RuntimeState } from './RuntimeState.js';
import { pendingSettings, syncSettings } from './SettingsSync.js';
import { forgetCookies } from '../hygiene/parkedCookies.js';
import { assertNotTrashed, newVisitor, record, trashProfile } from './ProfileLifecycle.js';
import { checkAssignable } from '../extensions/ExtensionStore.js';
import { extensionPreflight } from '../extensions/extensionStatus.js';
import { assertWritableSettings, hasActiveTabs, readSettings } from './ProfileSettingsFile.js';
import { initialBrowserMode, requireProfileKernel, syncedProfile } from '../engine/browserModes.js';
export { hasActiveTabs } from './ProfileSettingsFile.js';

/** What `profiles configure` changes, how, and what an empty value means: src/core/profileSchema.ts says (#114). */
const validValue = (key: string, value: unknown) => typeof value === 'string' || (PROFILE_FIELDS as Record<string, { stored: { safeParse(v: unknown): { success: boolean } } }>)[key].stored.safeParse(value).success;
/** A setting as the file keeps it, from the text a command line gives. */
function settingOf(key: string, value: unknown): unknown {
  const setting = configuredValue(key, value);
  if (key === 'device' && setting === undefined) throw usage('Expected device as JSON or as "gpu=RTX 5070; screen=1920x1080@1.25; cores=16; change=exit".');
  return key === 'directHosts' && Array.isArray(setting) ? givenDirectHosts(setting as string[]) : setting;
}

const selectorOf = (proxy: ProxyServer | undefined) => proxy?.kind === 'pool' ? proxy.selector : undefined;

/** Refuses a choice the pool cannot serve before anything is changed. Nodes are only known once the pool has run. */
function checkSelector(s: RuntimeState, selector: string, anonymous: boolean): void {
  const { subscriptions = [], publicLists = [], nodes = [] } = s.config.network ?? {};
  if (!s.pool) throw usage('This Waymark has no managed proxy pool.');
  if (selector === 'none') return;
  if (!subscriptions.length && !publicLists.length && !nodes.length) throw refusal('pool-empty', 'The proxy pool is empty. Add a subscription or nodes first.', { tool: 'network', action: 'add', url: 'https://provider.example/sub?token=…' });
  const forAll = !anonymous && (selector === 'public' || s.pool.has(selector, true) && !s.pool.has(selector, false));
  if (!forAll && (s.pool.status().state !== 'running' || s.pool.has(selector, anonymous))) return;
  if (forAll) throw refusal('node-anonymous-only', `The nodes for "${selector}" are from a list that anybody can read. They serve only profiles that keep no sign-ins (cookies.anonymous), because whoever runs such a node sees where the traffic goes. Choose another node, or a profile without sign-ins.`, { tool: 'network', action: 'nodes' });
  throw refusal('node-unknown', `The proxy pool has no node for "${selector}". Use auto, region:US, or a name from network nodes.`, { tool: 'network', action: 'nodes' });
}

/** Moves a profile inside the running pool. Undefined where the pool will choose when the profile is first used. */
async function moveInPool(s: RuntimeState, name: string, selector: string) {
  if (!s.pool?.serves(name)) return undefined;
  const exit = await s.pool.reroute(name, selector);
  if (!exit) throw refusal('node-dead', `No node for "${selector}" answers now, so profile ${name} stays on the one it had. Check the pool with network test.`, { tool: 'network', action: 'test' });
  return exit;
}

/** The pool gave the profile a node that others have, as no other answered: back to the one it had. */
async function refuseTaken(s: RuntimeState, name: string, putBack: (() => Promise<void>) | undefined) {
  const book = exitsOf(s.config);
  try { if (book) assertExitFree(s.config, book, name); }
  catch (error) { await putBack?.(); throw error; }
}

function candidate(s: RuntimeState, name: string, changes: unknown) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw usage('Expected profile settings.');
  const patch = Object.entries(changes).filter(([, v]) => v !== undefined);
  if (!patch.length || patch.some(([k, v]) => !(CONFIGURABLE_FIELDS as readonly string[]).includes(k) || !validValue(k, v))) {
    throw usage(`Expected one of ${CONFIGURABLE_FIELDS.join(', ')}.`);
  }
  const original = s.config.profiles ?? {};
  if (!Object.hasOwn(original, name) && patch.length === 1 && patch[0][0] === 'browserMode') {
    throw usage('This account no longer exists. Refresh the account list before changing its mode.');
  }
  const next: ProfileOptions = { ...original[name] };
  for (const [key, value] of patch) {
    if (key === 'proxy' && value.includes('@') && !value.startsWith('pool:')) throw usage('Configure proxy credentials in local settings only.');
    if (CLEARABLE_FIELDS.has(key) && (value === '' || Array.isArray(value) && !value.length)) delete (next as Record<string, unknown>)[key];
    else (next as Record<string, unknown>)[key] = settingOf(key, value);
  }
  if (!Object.hasOwn(original, name) && !patch.some(([key]) => key === 'browserMode')) initialBrowserMode(s.config, next);
  // Never convert an existing account to an anonymous one or reuse a retired layout.
  if (!Object.hasOwn(original, name) && (next.device?.form === 'phone' || next.proxy === 'pool:public')) newVisitor(s.config, name, next);
  const profiles = { ...original, [name]: next };
  const checked = profileSettings({ ...s.config, profiles });
  const old = profileSettings(s.config).profiles.get(name);
  const layout = checked.profiles.get(name)?.device?.layout;
  if (old && !isDeepStrictEqual(old.device?.layout, layout)) {
    throw usage('A phone layout needs a new, empty profile. The original account is unchanged.');
  }
  const proxy = checked.profiles.get(name)?.proxy, was = selectorOf(old?.proxy), selector = selectorOf(proxy);
  if (selector !== undefined && selector !== was) checkSelector(s, selector, keepsNoSignIns({ profiles }, name));
  // Another node behind the same local port: the browser keeps running with its tabs.
  const samePort = was !== undefined && selector !== undefined;
  const recycle = Boolean(old) && RELAUNCH_FIELDS.some(key => !(key === 'proxy' && samePort) && !isDeepStrictEqual(next[key], original[name]?.[key]));
  return { next, recycle, was, selector, proxy, rerouted: !isDeepStrictEqual(proxy, old?.proxy) };
}

/** Refuses an exit that has all the profiles it may have (#137), before anything is changed. What a profile already has stays. */
async function claimRoute(s: RuntimeState, name: string, { next, proxy, rerouted }: ReturnType<typeof candidate>): Promise<() => void> {
  const book = rerouted ? exitsOf(s.config) : undefined;
  if (!book) return () => undefined;
  return await claimExit(s.config, book, name, proxy, {
    nodes: selector => s.pool?.nodesOf(selector, keepsNoSignIns({ profiles: { [name]: next } }, name)) ?? [],
    pathOver: async server => await s.externalEngines?.pathOver?.(server)
  });
}

/**
 * Whether nobody holds this tab at this moment: not a person, not a pending call, not a challenge or a request for help.
 * A task that is under way does not count here. Parking asks for it by its lease, and only with `force` goes on; a
 * changed exit asks for it in assertNoneWorking. Realigning an identity parks, so the tab opens again when it is used.
 */
export function canClose(s: RuntimeState, id: number) {
  s.assertAllowed(id);
  s.writeGuard(id);
  const owner = s.tabOwnership.get(id);
  const opener = s.openers.get(id);
  if (owner?.touched || opener?.agent === 'human' || (!opener && !owner?.taskId)) return false;
  return !s.held(id) && !s.pendingClose.has(id) && !s.reusing.has(id) && !s.capturing.has(s.page(id)) &&
    !s.tabTakeovers.has(id) && !s.pinnedPages.has(id) && !s.waiting.has(id) &&
    !(owner?.taskId && s.takeover.has(owner.taskId)) && !s.challengeOpen(id) && !s.humanHelp?.pending(id);
}

/** Somebody holds one of these tabs, or a person is at its window. */
async function isHeld(s: RuntimeState, tabs: number[]): Promise<boolean> {
  for (const id of tabs) if (await personAt(s, id)) return true;
  return tabs.some(id => s.pages.has(id) && !canClose(s, id));
}

export interface ParkRequest extends LeaseOptions {
  /** Park although a page holds unsaved input, is on screen or belongs to another working task. Running calls and people still refuse it. */
  force?: boolean;
}

export async function parkNamedProfile(s: RuntimeState, name: string, { force = false, ...options }: ParkRequest = {}) {
  s.assertNotPaused();
  checkProfile(s.config, name);
  const defaultExternal = name === DEFAULT_PROFILE && Boolean(s.externalEngines.contextIfOpen?.(DEFAULT_PROFILE));
  if (name === DEFAULT_PROFILE && !defaultExternal) throw usage('Park requires a named profile or a default profile running in an external engine.');
  if (s.updatingProfiles.has(name) || s.openingProfiles.has(name)) throw usage('The profile is busy. Retry when idle.');
  if (await isHeld(s, parkableTabs(s, name))) throw usage('Finish active work or hand back the profile before parking.');
  const parked = force
    ? await whileParking(s, name, () => parkProfile(s, name))
    : await parkUnleasedProfile(s, name, { ownTask: currentActor()?.taskId, quiet: isAgent(currentActor()), ...options });
  s.ops.persistWorkspace();
  return { profile: name, parked: parked.map(tab => tab.id) };
}

/** A changed exit closes tabs for good. An agent between two calls would find its page gone (#229). */
function assertNoneWorking(s: RuntimeState, name: string, tabs: number[]): void {
  const ownTask = currentActor()?.taskId, quiet = isAgent(currentActor());
  const working = new Map(tabs.flatMap(id => { const task = workingTask(s, id, { ownTask, quiet }); return task ? [[task.id, task.name] as const] : []; }));
  if (!working.size) return;
  throw new WaymarkError('USAGE', `${working.size === 1 ? 'A task is' : `${working.size} tasks are`} working in profile ${name}, and this change closes ${tabs.length === 1 ? 'its tab' : `its ${tabs.length} tabs`}. Wait until the work is done, or stop it first.`,
    { reason: 'profile-working', tabs: tabs.length, tasks: [...working].map(([id, name]) => ({ id, name })) });
}

async function recycleProfile(s: RuntimeState, name: string, force: boolean) {
  if (s.driver && !s.driver.reconfigureProfile) throw usage('This driver requires a restart for route changes.');
  const tabs = [...s.pages].filter(([id]) => s.pageProfiles.get(id) === name);
  if (await isHeld(s, tabs.map(([id]) => id))) throw refusal('profile-busy', 'Finish active work or hand back the profile before switching routes.');
  if (!force) assertNoneWorking(s, name, tabs.map(([id]) => id));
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

export interface UpdateRequest {
  /** The person was told which tasks lose their tabs, and goes on. Running calls and people still refuse it. */
  force?: boolean;
}

export async function updateProfile(s: RuntimeState, name: string, changes: unknown, { force = false }: UpdateRequest = {}) {
  s.assertNotPaused();
  if (s.shards?.isEnabled()) throw usage('Reconfigure sharded profiles at restart.');
  // Start from the file as it is now, so an edit made on disk meanwhile is kept and not written over (#79).
  await syncSettings(s);
  const waiting = pendingSettings(s, name);
  if (waiting) throw usage(`The settings file changed ${waiting.changed.join(', ')} of profile ${name}, which applies ${waiting.appliesWhen === 'restart' ? 'at a restart' : 'when its tabs are closed'}. Retry then.`);
  if (s.updatingProfiles.has(name) || s.openingProfiles.has(name)) throw usage('The profile is busy. Retry when idle.');
  if (!Object.hasOwn(s.config.profiles ?? {}, name)) assertNotTrashed(s, name);
  const planned = candidate(s, name, changes), { next, recycle, was, selector } = planned;
  const modeChanged = s.config.profiles?.[name]?.browserMode !== next.browserMode;
  if (modeChanged && next.browserMode === 'kernel' && s.config.profiles?.[name] && syncedProfile(s.config, name)) throw usage('Stop profile sync before selecting a local kernel.');
  if (modeChanged && hasActiveTabs(s, name)) throw new WaymarkError('PROFILE_BUSY', 'Close or resume and close all tabs before switching browser mode.', { profile: name });
  const extensionsChanged = !isDeepStrictEqual(next.extensions, s.config.profiles?.[name]?.extensions);
  if (extensionsChanged) checkAssignable(s.config, next.extensions ?? []);
  // Single target (issue #55): the configured settingsFile, even when only the desktop fallback file exists yet.
  const path = settingsWriteTarget(s.config);
  assertWritableSettings(path);
  s.updatingProfiles.add(name);
  let release: (() => void) | undefined;
  try {
    if (modeChanged && next.browserMode === 'kernel') await requireProfileKernel(s.config);
    release = await claimRoute(s, name, planned);
    const putBack = s.pool?.capture(name);
    // Asked first: a node that does not answer must not cost the profile its tabs.
    const exit = was !== undefined && selector !== undefined && selector !== 'none' && was !== selector ? await moveInPool(s, name, selector) : undefined;
    if (exit) await refuseTaken(s, name, putBack);
    const closed = recycle ? await recycleProfile(s, name, force).catch(async error => { await putBack?.(); throw error; }) : 0;
    const previous = s.config.profiles?.[name];
    replaceProfiles(s.config, { ...s.config.profiles, [name]: next });
    let later: string | undefined | void;
    try {
      s.pool?.setRoute(name, selector);
      if (recycle) later = await s.driver?.reconfigureProfile?.(name);
      const data = readSettings(path);
      data.profiles = { ...data.profiles, [name]: next };
      saveSettings(secretsOf(s.config), path, data);
      noteConfiguredEngine(s.config, name, next);
    } catch (error) {
      const rollback = { ...s.config.profiles };
      if (previous) rollback[name] = previous;
      else delete rollback[name];
      replaceProfiles(s.config, rollback);
      await putBack?.();
      if (recycle) await s.driver?.reconfigureProfile?.(name);
      throw error;
    }
    if (modeChanged) forgetCookies(s.config, name);
    if (recycle) invalidateProfileCaches(s, name);
    // The names of the settings alone: a value can be a proxy address.
    record(s, 'configure', { profile: name, changed: Object.keys(changes as object), ...(closed ? { closedTabs: closed } : {}) });
    // The first start may have to fetch the core: the page that needs it waits for it, this answer does not. A profile that rests goes on resting.
    if (selector === 'none' && selector !== was && s.pool?.serves(name)) await s.pool.start();
    else if (selector !== undefined && selector !== was && !s.pool?.serves(name)) void s.pool?.endpoint(name).catch(() => undefined);
    const extensions = extensionsChanged ? await extensionPreflight(s.config, name) : undefined, note = Object.hasOwn(changes as object, 'device') ? cardCost(next.device) : undefined;
    return { profile: name, configured: true, recycled: recycle, closed, ...(exit ? { exit } : {}), ...(extensions ? { extensions } : {}), ...(note ? { note } : {}), ...(later ? { next: later } : {}), settingsFile: path };
  } finally { release?.(); s.updatingProfiles.delete(name); }
}

/** Deleting a profile puts it in the trash, from where it can come back (#92, #114). */
export const deleteProfile = trashProfile;

export interface MigrateEngineOptions {
  dryRun?: boolean;
  targetEngine?: 'chrome' | 'edge';
}

function persistEngineMigration(s: RuntimeState, profile: string, targetEngine: 'chrome' | 'edge', path: string): void {
  const data = readSettings(path);
  if (profile !== DEFAULT_PROFILE) {
    const next: ProfileOptions = { ...(s.config.profiles?.[profile] ?? {}), engine: targetEngine };
    replaceProfiles(s.config, { ...s.config.profiles, [profile]: next });
    data.profiles = { ...data.profiles, [profile]: next };
    saveSettings(secretsOf(s.config), path, data);
    return;
  }
  if (s.config.browser?.engine === 'electron') {
    s.config.browser.engine = targetEngine;
    replaceProfiles(s.config, { ...s.config.profiles });
    data.browser = { ...(data.browser ?? {}), engine: targetEngine };
    saveSettings(secretsOf(s.config), path, data);
  }
}

/**
 * Explicitly preview or migrate a legacy Electron profile to real Chrome/Edge (#90 dark pit 6):
 * - `dryRun: true` inspects Electron cookies & domains without mutating disk or config.
 * - Confirmed run unlocks `engine-mode.json`, writes `engine: "chrome"` to settings, and imports Electron cookies.
 */
export async function migrateProfileEngine(s: RuntimeState, name: string, options: MigrateEngineOptions = {}) {
  s.assertNotPaused();
  const profile = checkProfile(s.config, name);
  if (s.config.profiles?.[profile]?.browserMode === 'kernel') throw usage('Restore the original browser mode before migrating this profile.');
  const targetEngine: 'chrome' | 'edge' = options.targetEngine === 'edge' ? 'edge' : 'chrome';
  const fromEngine = resolveEnginePolicy(s.config, profile);
  const dir = profileDataDir(s.config, profile);
  const cookies = await readElectronProfileCookies(s, profile);
  const domains = [...new Set(cookies.map(c => c.domain.replace(/^\./, '').toLowerCase()).filter(Boolean))].sort();
  const legacyElectron = hasLegacyElectronBrowsingData(dir) || readEngineMode(dir)?.engine === 'electron' || fromEngine === 'electron';
  if (options.dryRun) {
    return { profile, dryRun: true, fromEngine, targetEngine, cookieCount: cookies.length, domains, legacyElectron };
  }
  if (s.shards?.isEnabled()) throw usage('Migrate sharded profiles at restart.');
  if (s.updatingProfiles.has(profile) || s.openingProfiles.has(profile)) throw usage('The profile is busy. Retry when idle.');
  const path = settingsWriteTarget(s.config);
  assertWritableSettings(path);
  s.updatingProfiles.add(profile);
  try {
    writeEngineMode(dir, 'auto', 'explicit-migration');
    persistEngineMigration(s, profile, targetEngine, path);
    invalidateProfileCaches(s, profile);
    await s.driver?.reconfigureProfile?.(profile).catch(() => undefined);
    let imported = 0;
    if (cookies.length > 0) {
      const payload = cookies.filter(c => c.name && c.domain).map(toPlaywright);
      if (payload.length) {
        const jar = await resolveProfileCookieJar(s, profile);
        await jar.addCookies(payload);
        imported = payload.length;
      }
    }
    s.audit?.record({
      action: 'profile.migrate_engine',
      status: 'success',
      detail: { profile, fromEngine, targetEngine, cookieCount: cookies.length, imported, domains }
    });
    return { profile, migrated: true, dryRun: false, fromEngine, targetEngine, cookieCount: cookies.length, imported, domains, settingsFile: path };
  } finally { s.updatingProfiles.delete(profile); }
}
