import type { Express, Request, Response } from 'express';
import { LOCAL_UI_ACTOR, runAs } from '../audit/Actor.js';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { hasOwnKey } from '../browser/cookies/engineCookies.js';
import { savedSignIns } from '../browser/cookies/savedSignIns.js';
import { autoExternalEngine, findEngineExecutable } from '../browser/engine/ExternalEngines.js';
import { runtimeStateOf } from '../browser/session/profileCookieJar.js';
import { ExtensionStore } from '../browser/extensions/ExtensionStore.js';
import { extensionsStatus } from '../browser/extensions/extensionStatus.js';
import { createProfile, duplicateProfile, purgeProfile, readProfileStore, restoreProfile, trashed } from '../browser/session/ProfileLifecycle.js';
import { personOf, type ProfilePerson } from '../browser/session/profileHabits.js';
import { changeGroup, exportProfiles, groupsOf, importProfiles, removeTemplate, saveTemplate, setGroup, templatesOf } from '../browser/session/ProfileTransfer.js';
import { deleteProfile, migrateProfileEngine } from '../browser/session/ProfileUpdate.js';
import { hasActiveTabs } from '../browser/session/ProfileSettingsFile.js';
import { syncedProfile } from '../browser/engine/browserModes.js';
import type { RuntimeState } from '../browser/session/RuntimeState.js';
import { withCallSignal } from '../core/callSignal.js';
import { SitePermissions } from '../core/sitePermissions.js';
import { hasLegacyElectronBrowsingData, readEngineMode } from '../core/engineState.js';
import { breakerFor } from '../ecosystem/CircuitBreaker.js';
import {
  DEFAULT_PROFILE,
  ENGINE_KINDS,
  describeServer,
  isAnonymousProfile,
  keepsNoSignIns,
  profileDataDir,
  profileSettings,
  resolveEnginePolicy,
  type ConcreteEngine,
  type EngineKind,
} from '../profiles.js';
import { errorPayload, WaymarkError } from '../errors.js';
import type { ProfileRecord } from '../core/profileStore.js';
import type { AppConfig, ChallengeJob } from '../types.js';

function refuseCrossOrigin(req: Request, res: Response): boolean {
  const origin = req.get('origin');
  if (origin && origin !== 'http://' + req.get('host')) {
    res.status(403).json({ error: 'Cross-origin profile update refused' });
    return true;
  }
  return false;
}

/** A profile that is in use, or whose folder is not the one noted, is a conflict (#114): the same call works later. So is one that another computer has, or that a person has to decide about (#123). */
export const CONFLICTS = new Set(['PROFILE_BUSY', 'PROFILE_DIR_CHANGED', 'PROFILE_SYNC_LOCKED', 'SYNC_CONFLICT', 'SYNC_NEEDS_PERSON', 'SYNC_OFFLINE']);

function sendProfileError(res: Response, error: unknown, fallback: string): void {
  const known = error instanceof Error && ['ProfileConfigError', 'WaymarkError'].includes(error.name);
  const conflict = error instanceof WaymarkError && CONFLICTS.has(error.code);
  res.status(conflict ? 409 : known ? 400 : 500).json(known ? errorPayload(error) : { error: fallback });
}

/** What waits for its turn leaves the line when the request is dropped. */
function whileConnected<T>(res: Response, work: () => T): T {
  const gone = new AbortController();
  res.once('close', () => { if (!res.writableEnded) gone.abort(); });
  return withCallSignal(gone.signal, work);
}

function stateOf(runtime: BrowserRuntime): RuntimeState {
  const state = runtimeStateOf<RuntimeState>(runtime);
  if (!state) throw new Error('Runtime state is unavailable');
  return state;
}

/** Making, copying, trashing, grouping and moving profiles (#114); every change is the person's, from the console or a script. */
function attachProfileLifecycleApi(app: Express, runtime: BrowserRuntime): void {
  const change = (work: (req: Request) => unknown, fallback: string) => async (req: Request, res: Response) => {
    if (req.method !== 'GET' && refuseCrossOrigin(req, res)) return;
    try { res.json(await runAs(LOCAL_UI_ACTOR, () => work(req))); } catch (error) { sendProfileError(res, error, fallback); }
  };
  const body = (req: Request) => (req.body ?? {}) as Record<string, unknown>;
  const text = (value: unknown) => typeof value === 'string' ? value : undefined;
  app.post('/api/profiles', change(req => {
    const data = body(req), engine = ENGINE_KINDS.find(value => value === data.engine);
    if (data.engine !== undefined && !engine) throw new WaymarkError('USAGE', 'Unknown browser engine.');
    return createProfile(stateOf(runtime), data.name, {
      anonymous: data.anonymous === true, template: text(data.template), group: text(data.group) || undefined,
      ...(engine ? { options: { engine } } : {})
    });
  }, 'Could not create the profile.'));
  app.get('/api/profiles/trash', change(() => trashed(stateOf(runtime)), 'Could not read the trash.'));
  app.post('/api/profiles/trash/:name/restore', change(req => restoreProfile(stateOf(runtime), String(req.params.name)), 'Could not restore the profile.'));
  app.delete('/api/profiles/trash/:name', change(req => purgeProfile(stateOf(runtime), String(req.params.name)), 'Could not remove the profile.'));
  app.get('/api/profiles/groups', change(() => groupsOf(stateOf(runtime)), 'Could not read the groups.'));
  app.post('/api/profiles/groups', change(req => changeGroup(stateOf(runtime), String(body(req).group ?? ''), body(req).to), 'Could not change the group.'));
  app.get('/api/profiles/templates', change(() => templatesOf(stateOf(runtime)), 'Could not read the templates.'));
  app.post('/api/profiles/templates', change(req => saveTemplate(stateOf(runtime), body(req).template, String(body(req).profile ?? '')), 'Could not save the template.'));
  app.delete('/api/profiles/templates/:name', change(req => removeTemplate(stateOf(runtime), String(req.params.name)), 'Could not remove the template.'));
  app.get('/api/profiles/export', change(req => exportProfiles(stateOf(runtime), text(req.query.profiles)?.split(',').filter(Boolean)), 'Could not export the profiles.'));
  app.post('/api/profiles/import', change(req => importProfiles(stateOf(runtime), req.body), 'Could not import the profiles.'));
  // Extensions of the profiles (#120): installed by a person here; an agent only where the settings allow it.
  app.get('/api/extensions', change(() => extensionsStatus(stateOf(runtime).config), 'Could not list the extensions.'));
  app.post('/api/extensions', change(req => new ExtensionStore(stateOf(runtime).config).install(String(body(req).file ?? ''), { keySeed: text(body(req).keySeed) }), 'Could not install the extension.'));
  app.delete('/api/extensions/:id', change(req => ({ id: req.params.id, removed: new ExtensionStore(stateOf(runtime).config).remove(String(req.params.id)) }), 'Could not remove the extension.'));
  app.post('/api/profiles/:name/duplicate', change(req => duplicateProfile(stateOf(runtime), String(req.params.name), body(req).to), 'Could not copy the profile.'));
}

export function attachProfileApi(app: Express, runtime: BrowserRuntime): void {
  attachProfileLifecycleApi(app, runtime);
  app.post('/api/profiles/:name/park', async (req, res) => {
    if (refuseCrossOrigin(req, res)) return;
    try { res.json(await runtime.parkProfile(req.params.name, { force: req.body?.force === true })); }
    catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : 'Profile is unavailable' }); }
  });
  app.post('/api/profiles/:name/reset-breaker', (req, res) => {
    if (refuseCrossOrigin(req, res)) return;
    runAs(LOCAL_UI_ACTOR, () => res.json({ ok: true, breaker: breakerFor(runtime.audit).reset(req.params.name) }));
  });
  app.post('/api/profiles/:name/migrate-engine', async (req, res) => {
    if (refuseCrossOrigin(req, res)) return;
    try {
      await runtime.launch();
      const state = runtimeStateOf<RuntimeState>(runtime);
      if (!state) throw new Error('Runtime state is unavailable');
      const body = (req.body ?? {}) as { dryRun?: boolean; targetEngine?: 'chrome' | 'edge' };
      res.json(await runAs(LOCAL_UI_ACTOR, () => migrateProfileEngine(state, req.params.name, {
        dryRun: Boolean(body.dryRun),
        targetEngine: body.targetEngine === 'edge' ? 'edge' : 'chrome',
      })));
    } catch (error) {
      sendProfileError(res, error, 'Could not migrate profile engine.');
    }
  });
  app.post('/api/profiles/:name/open-tab', async (req, res) => {
    if (refuseCrossOrigin(req, res)) return;
    try {
      const rawUrl = typeof req.body?.url === 'string' && req.body.url.trim() ? req.body.url.trim() : 'about:blank';
      const created = await whileConnected(res, () => runAs(LOCAL_UI_ACTOR, () => runtime.tabs('new', undefined, rawUrl, { profile: req.params.name }))) as { id?: number };
      if (typeof created?.id === 'number') {
        await runAs(LOCAL_UI_ACTOR, () => runtime.tabs('active', created.id)).catch(() => undefined);
      }
      res.json({ ok: true, ...(created ?? {}) });
    } catch (error) {
      sendProfileError(res, error, 'Could not open profile tab.');
    }
  });
  app.patch('/api/profiles/:name', async (req, res) => {
    if (refuseCrossOrigin(req, res)) return;
    try {
      // The group is the profile store's (#114); the rest are settings.
      const { group, ...settings } = (req.body ?? {}) as Record<string, unknown>;
      const grouped = group === undefined ? undefined : runAs(LOCAL_UI_ACTOR, () => setGroup(stateOf(runtime), req.params.name, group));
      res.json(grouped && !Object.keys(settings).length ? grouped : { ...(await runAs(LOCAL_UI_ACTOR, () => runtime.reconfigureProfile(req.params.name, settings, { force: req.query.force === '1' }))), ...grouped });
    } catch (error) { sendProfileError(res, error, 'Could not apply profile settings.'); }
  });
  app.delete('/api/profiles/:name', async (req, res) => {
    if (refuseCrossOrigin(req, res)) return;
    // To the trash (#114): nothing to open for that.
    try { res.json(await runAs(LOCAL_UI_ACTOR, () => deleteProfile(stateOf(runtime), req.params.name))); }
    catch (error) {
      sendProfileError(res, error, 'Could not delete profile.');
    }
  });
  // Registered before /api/profiles?profile=… so the health view needs no profile; ?profile= narrows it (#9).
  app.get('/api/profiles/health', async (req, res) => {
    const profile = typeof req.query.profile === 'string' && req.query.profile ? req.query.profile : undefined;
    try { res.json({ profiles: await runtime.profilesHealth(profile) }); }
    catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : 'Profile is unavailable' }); }
  });
  app.get('/api/profiles', async (req, res) => {
    const profile = req.query.profile;
    if (typeof profile !== 'string' || !profile) { res.status(400).json({ error: 'profile is required' }); return; }
    try { res.json((await runtime.profiles(profile))[0]); }
    catch { res.status(400).json({ error: 'Profile is unavailable' }); }
  });
}

export function consoleChallenges(jobs: ChallengeJob[], tabOfPage: (pageId: number) => number | undefined) {
  return jobs.filter((job, i) => i < 30 || job.status === 'human_required' || job.status === 'human_takeover')
    .map(job => ({ ...job, tabId: tabOfPage(job.pageId) }));
}

function resolveEffectiveEngine(config: AppConfig, policy: EngineKind): ConcreteEngine {
  if (policy !== 'auto') return policy;
  return autoExternalEngine(findEngineExecutable, config.browser?.executablePath) ?? (config.mode === 'desktop' ? 'electron' : 'chromium');
}

function openTabCountOf(runtime: BrowserRuntime | undefined, profile: string): number {
  const state = runtimeStateOf<RuntimeState>(runtime);
  if (!state) return 0;
  let count = 0;
  for (const [id, page] of state.pages) {
    if (!page.isClosed() && (state.pageProfiles.get(id) ?? DEFAULT_PROFILE) === profile) count++;
  }
  return count;
}

/** The listing works without it, for example when a folder cannot be read. */
function personOrNone(config: AppConfig, name: string): { person?: ProfilePerson } {
  try { return { person: personOf(config, name) }; } catch { return {}; }
}

export function publicProfileSettings(config: AppConfig, runtime?: BrowserRuntime) {
  const profiles = profileSettings(config);
  const state = runtimeStateOf<RuntimeState>(runtime);
  const hasChromeOrEdge = Boolean(findEngineExecutable('chrome') || findEngineExecutable('edge'));
  // The last verdict; the settings page asked for one when it was attached (#143).
  const signInsLost = savedSignIns().last === 'fails' && !hasOwnKey(config);
  const breaker = runtime?.audit ? breakerFor(runtime.audit) : undefined;
  let records: Map<string, ProfileRecord> = new Map();
  try { records = new Map((readProfileStore(config, store => store.list()) ?? []).map(record => [record.name, record])); }
  catch { runtime?.audit?.record({ action: 'profiles.groups', status: 'warning', error: 'Profile groups could not be read. Check profiles.sqlite; profiles are shown without groups.' }); }
  return [...profiles.profiles.values()].map(entry => {
    const stopped = breaker?.statusFor(entry.name);
    const route = entry.proxy ?? profiles.fallback;
    const engine = resolveEnginePolicy(config, entry.name);
    const effectiveEngine = resolveEffectiveEngine(config, engine);
    const activeEngine = state?.externalEngines?.activeState?.(entry.name)?.engine ??
      (state?.profileContexts?.has(entry.name) ? 'chromium' : state?.driver && openTabCountOf(runtime, entry.name) > 0 ? 'electron' : undefined);
    const dir = config.browser?.userDataDir ? profileDataDir(config, entry.name) : '';
    const answers = dir ? new SitePermissions(dir).list() : [];
    const legacyElectron = Boolean(
      effectiveEngine === 'electron' && (
        entry.engine === 'electron' ||
        config.browser?.engine === 'electron' ||
        (dir && (hasLegacyElectronBrowsingData(dir) || readEngineMode(dir)?.engine === 'electron'))
      )
    );
    return {
      name: entry.name,
      label: entry.label,
      ...(entry.device?.layout ? { layout: entry.device.layout } : {}),
      ...personOrNone(config, entry.name),
      color: entry.color,
      proxy: describeServer(route),
      ...(entry.directHosts.length ? { directHosts: entry.directHosts } : {}),
      engine,
      browserMode: config.profiles?.[entry.name]?.browserMode ?? 'original',
      kernelBlockedBySync: syncedProfile(config, entry.name),
      ...(activeEngine ? { activeEngine } : {}),
      modeLocked: entry.name === DEFAULT_PROFILE || Boolean(state && (state.shards?.isEnabled() || state.openingProfiles?.has(entry.name) || state.updatingProfiles?.has(entry.name) || hasActiveTabs(state, entry.name))),
      ...(entry.engine ? { configuredEngine: entry.engine } : {}),
      effectiveEngine,
      legacyElectron,
      canMigrateToChrome: legacyElectron && hasChromeOrEdge,
      isDefault: entry.name === DEFAULT_PROFILE,
      // Only these may leave through a node of a list that anybody can read (#321).
      ...(keepsNoSignIns(config, entry.name) ? { anonymous: true } : {}),
      ...(records.get(entry.name)?.group ? { group: records.get(entry.name)!.group } : {}),
      openTabs: openTabCountOf(runtime, entry.name),
      ...(answers.length ? { siteAnswers: answers } : {}),
      ...(signInsLost && ['chrome', 'edge', 'chromium'].includes(effectiveEngine) && !isAnonymousProfile(config, entry.name) ? { signInsKept: false } : {}),
      ...(stopped?.state === 'open' ? { workflowStopped: { reason: stopped.reason, since: stopped.trippedAt } } : {}),
    };
  });
}
