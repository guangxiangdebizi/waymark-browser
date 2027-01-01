import type express from 'express';
import { checkedZone, readerSettings } from '../core/readerClock.js';
import { chooseZone } from './readerClock.js';
import type { AppConfig, TaskSettings } from '../types.js';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { providerFor, settingOf } from '../browser/session/activeSlots.js';
import type { ChallengeBroker } from '../challenge/ChallengeBroker.js';
import { controlsForTakeover } from '../browser/declaredControls.js';
import { agentInactiveMinutes, DEFAULT_AGENT_INACTIVE_MINUTES, protectedSiteList, type IdleGating } from '../core/idleSettings.js';
import { MODULES_AT_ONCE, modulesAtOnceOf, modulesAtOnceProblem } from '../core/modulesAtOnce.js';
import { hygieneSettings, taskDefaults } from '../core/options.js';
import { COLLECT_SETTINGS, collectSettings } from '../core/collectOptions.js';
import { ASSISTANT_SETTINGS, AUDIT_SETTINGS } from '../core/keepOptions.js';
import { UPDATE_SETTINGS } from '../core/updateOptions.js';
import { updateSettings } from '../core/updates.js';
import { SCHEDULE_SETTINGS, scheduleSettings } from '../core/scheduleOptions.js';
import { changeSettings, type StoredSettings } from '../core/settingsFile.js';
import { settingsProvenance } from '../core/settingsProvenance.js';
import { languageCodes } from '../i18n.js';
import { CAPABILITY_SLOTS, type CapabilitySlot } from '../capabilities/slots.js';
import { isTypingSpeedTier } from '../capabilities/providers/typingCadence.js';
import { LOCAL_UI_ACTOR, runAs } from '../audit/Actor.js';
import { publicProfileSettings } from './profileApi.js';
import { phoneModels } from '../core/phoneLayout.js';
import { forgetSessions } from '../browser/cookies/engineCookies.js';
import { savedSignIns } from '../browser/cookies/savedSignIns.js';
import { taskSettings } from '../tasks/settings.js';
import type { SseHub } from '../tasks/sseHub.js';
import { attachClaimsApi } from './claimsApi.js';
import { attachSafetyApi, type SafetyApiHooks } from './safetyApi.js';
import { attachSignInsApi } from './signInsApi.js';
import { SETTING_DEFAULTS } from './settingDefaults.js';
import { checkedNewProfileMode, kernelStatus, requireProfileKernel } from '../browser/engine/browserModes.js';

export type SettingsHooks = SafetyApiHooks;
/** What the console posts: the settings somebody has changed. */
type Body = Record<string, any>;

/** What a settings request changes about idle behaviour; throws on a bad value before anything is applied. */
function idleGatingPatch(body: { protectedSites?: unknown; agentInactiveMinutes?: unknown } | undefined): IdleGating | undefined {
  const next: IdleGating = {};
  if (body?.protectedSites !== undefined) next.ownerProtectedSites = protectedSiteList(body.protectedSites, true);
  if (body?.agentInactiveMinutes !== undefined) next.agentInactiveMinutes = agentInactiveMinutes(body.agentInactiveMinutes, true);
  return Object.keys(next).length ? next : undefined;
}

/** Whether sign-ins that sites keep only for the session outlive the browser (#304). */
function sessionsPatch(raw: unknown): boolean | undefined {
  if (raw !== undefined && typeof raw !== 'boolean') throw new Error('persistSessionCookies must be true or false');
  return raw;
}

function keepSessions(config: AppConfig, on: boolean): void {
  config.browser.persistSessionCookies = on;
  if (!on) forgetSessions(config);
}

/** The pace of typing: a tier alone, or more of it. */
function typingPatch({ typingTier, typing }: Body): AppConfig['browser']['typing'] {
  if (typingTier !== undefined && !isTypingSpeedTier(typingTier)) throw new Error(`Unsupported typingTier ${String(typingTier)}`);
  if (typing !== undefined && (!typing || typeof typing !== 'object' || Array.isArray(typing))) throw new Error('typing must be an object');
  const { tier } = (typing ?? {}) as { tier?: unknown };
  if (tier !== undefined && !isTypingSpeedTier(tier)) throw new Error(`Unsupported typing.tier ${String(tier)}`);
  return typingTier === undefined && typing === undefined ? undefined : { ...(typingTier === undefined ? {} : { tier: typingTier }), ...typing };
}

/** The providers a request puts into slots: each is there and fits. */
function slotsPatch(runtime: BrowserRuntime, { clipboardProvider, pointerProvider, slots }: Body): Array<[CapabilitySlot, string]> {
  const asked = [...(clipboardProvider === undefined ? [] : [['clipboard', String(clipboardProvider)]]), ...(typeof pointerProvider === 'string' ? [['pointer', pointerProvider]] : []), ...Object.entries(slots ?? {})];
  for (const [slot, id] of asked) {
    if (!(CAPABILITY_SLOTS as readonly string[]).includes(slot) || typeof id !== 'string') throw new Error(`Unknown slot ${slot}`);
    providerFor(runtime, slot as CapabilitySlot, id);
  }
  return asked as Array<[CapabilitySlot, string]>;
}

/** The settings of tasks that a request names. */
function tasksPatch(config: AppConfig, body: Body): Partial<TaskSettings> {
  const next = taskSettings(body, config.taskSettings, true);
  const named = ([key]: [string, unknown]) => body[key] !== undefined || key === 'tidyOnFinish' && body.closeTabsOnEnd !== undefined;
  return Object.fromEntries(Object.entries(next).filter(named));
}

/** Everything a request asks for, checked before any of it is saved or applied. */
function changeOf(config: AppConfig, runtime: BrowserRuntime, body: Body) {
  const { uiLanguage, modulesAtOnce, suspendIdleTabsMinutes: suspendAfter, ambientMouseEnabled } = body;
  if (suspendAfter !== undefined && !(Number.isInteger(suspendAfter) && suspendAfter >= 0)) throw new Error('suspendIdleTabsMinutes must be a whole number of minutes; 0 means never');
  if (uiLanguage !== undefined && !languageCodes.includes(uiLanguage)) throw new Error('Unsupported UI language');
  const wrong = modulesAtOnce === undefined ? undefined : modulesAtOnceProblem(modulesAtOnce);
  if (wrong) throw new Error(`${wrong}.`);
  return {
    tasks: tasksPatch(config, body), idleGating: idleGatingPatch(body), typing: typingPatch(body), slots: slotsPatch(runtime, body),
    newProfileMode: checkedNewProfileMode(body.newProfileMode),
    ambientMouse: typeof ambientMouseEnabled === 'boolean' ? ambientMouseEnabled : undefined, modulesAtOnce: modulesAtOnce as number | undefined,
    schedules: SCHEDULE_SETTINGS.patch(body.schedules), collecting: COLLECT_SETTINGS.patch(body.collecting), audit: AUDIT_SETTINGS.patch(body.audit), assistant: ASSISTANT_SETTINGS.patch(body.assistant), updates: UPDATE_SETTINGS.patch(body.updates), sessions: sessionsPatch(body.persistSessionCookies),
    hygiene: suspendAfter === undefined ? undefined : { idleAgentTabTtlMs: suspendAfter * 60_000 },
    uiLanguage: uiLanguage as string | undefined, uiTimezone: body.uiTimezone === undefined ? undefined : checkedZone(body.uiTimezone)
  };
}
type Change = ReturnType<typeof changeOf>;

/** The settings as they are, and one way to change them, for the page and for an AI that was asked to (src/mcp/tools/instance.ts). */
export interface SettingsDesk { current(): Record<string, unknown>; change(body: Record<string, unknown>): void; confirms?: ReturnType<typeof attachSafetyApi> }

export function attachSettingsApi(
  app: express.Express,
  services: { config: AppConfig; runtime: BrowserRuntime; challenges: ChallengeBroker; sse?: SseHub; hooks?: SettingsHooks }
): SettingsDesk {
  const { config, runtime, challenges, sse, hooks } = services;
  attachSignInsApi(app, runtime);
  void savedSignIns().check();
  const confirms = attachSafetyApi(app, { config, runtime, sse, hooks });
  attachClaimsApi(app, runtime, sse);
  const currentSettings = () => {
    const ambientMouse = runtime.getAmbientMouseState();
    const provenance = typeof runtime.settingsProvenance === 'function' ? runtime.settingsProvenance() : settingsProvenance(config);
    return {
      uiLanguage: config.uiLanguage, ...readerSettings(config), clipboardProvider: runtime.getClipboardProviderId(),
      ambientMouse, ambientMouseEnabled: ambientMouse.enabled,
      protectedSites: config.browser.ambientMouse.ownerProtectedSites ?? [],
      configProtectedSites: config.browser.ambientMouse.protectedSites ?? [],
      agentInactiveMinutes: config.browser.ambientMouse.agentInactiveMinutes ?? DEFAULT_AGENT_INACTIVE_MINUTES,
      typingTier: config.browser.typing?.tier ?? 'slow', typing: config.browser.typing,
      slots: runtime.slots(),
      persistSessionCookies: config.browser.persistSessionCookies !== false, modulesAtOnce: modulesAtOnceOf(config), defaultModulesAtOnce: MODULES_AT_ONCE, schedules: scheduleSettings(config), collecting: collectSettings(config),
      audit: AUDIT_SETTINGS.of(config.audit), assistant: ASSISTANT_SETTINGS.of(config.assistant), updates: updateSettings(config),
      suspendIdleTabsMinutes: Math.round(hygieneSettings(config).idleAgentTabTtlMs / 60_000),
      ...config.taskSettings,
      profiles: publicProfileSettings(config, runtime),
      newProfileMode: config.browser.newProfileMode ?? 'original',
      phoneModels,
      settingsProvenance: provenance,
      settingsFile: config.settingsFile,
      mode: config.mode ?? 'server',
      defaults: SETTING_DEFAULTS,
    };
  };

  app.post('/api/control', (req, res) => {
    if (typeof req.body?.paused !== 'boolean') { res.status(400).json({ error: 'paused must be boolean' }); return; }
    runAs(LOCAL_UI_ACTOR, () => runtime.setPaused(req.body.paused));
    res.json({ ok: true, paused: runtime.isPaused() });
  });
  const consoleSettings = async () => ({ kernelStatus: await kernelStatus(config), ...currentSettings() });
  app.get('/api/settings', async (_req, res) => res.json(await consoleSettings()));
  const changeTo = (body: Body) => {
    const change = changeOf(config, runtime, body);
    changeSettings(config, settings => write(settings, change));
    apply(config, runtime, change);
    hooks?.settingsChanged?.();
  };
  app.post('/api/settings', (req, res) => runAs(LOCAL_UI_ACTOR, async () => {
    try {
      // One is of the person at this browser alone, and in no file. The other windows of theirs are told like of any change.
      const { readerTimezone, ...shared } = req.body ?? {}, own = readerTimezone === undefined ? undefined : checkedZone(readerTimezone, 'readerTimezone');
      if (shared.newProfileMode === 'kernel') await requireProfileKernel(config);
      if (own === undefined || Object.keys(shared).length) changeTo(shared);
      if (own !== undefined) { chooseZone(res, own); hooks?.settingsChanged?.(); }
      res.json({ ok: true, ...await consoleSettings() });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    }
  }));
  attachChallengeRoutes(app, runtime, challenges);
  return { current: currentSettings, change: changeTo, confirms };
}

/** What the running Waymark does from now on. */
function apply(config: AppConfig, runtime: BrowserRuntime, { tasks, idleGating, typing, slots, ambientMouse, modulesAtOnce, schedules, collecting, audit, assistant, updates, sessions, hygiene, uiLanguage, uiTimezone, newProfileMode }: Change): void {
  if (newProfileMode !== undefined) config.browser.newProfileMode = newProfileMode;
  if (ambientMouse !== undefined) runtime.setAmbientMouseEnabled(ambientMouse);
  if (idleGating) runtime.setIdleGating(idleGating);
  if (typing) config.browser.typing = { ...config.browser.typing, ...typing };
  for (const [slot, id] of slots) runtime.setSlot(slot, id);
  // Asked for at the next start of a run (schedules/moduleLane.ts); those in progress go on.
  if (modulesAtOnce !== undefined) config.ecosystem = { ...config.ecosystem, modulesAtOnce };
  if (schedules) config.schedules = { ...config.schedules, ...schedules };
  if (collecting) config.collecting = { ...config.collecting, ...collecting };
  if (audit) config.audit = { ...config.audit, ...audit };
  if (assistant) config.assistant = { ...config.assistant, ...assistant };
  if (updates) config.updates = { ...config.updates, ...updates };
  if (hygiene) config.browser.hygiene = { ...config.browser.hygiene, ...hygiene };
  Object.assign(config, { uiLanguage: uiLanguage ?? config.uiLanguage, uiTimezone: uiTimezone ?? config.uiTimezone, taskSettings: { ...taskDefaults, ...config.taskSettings, ...tasks } });
  if (sessions !== undefined) keepSessions(config, sessions);
}

const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
/** The same for the next start: only what the request names (settingsFile.ts). */
function write(settings: StoredSettings, { tasks, idleGating, typing, slots, ambientMouse, modulesAtOnce, schedules, collecting, audit, assistant, updates, sessions, hygiene, uiLanguage, uiTimezone, newProfileMode }: Change): void {
  Object.assign(settings, tasks, uiLanguage === undefined ? {} : { uiLanguage }, uiTimezone === undefined ? {} : { uiTimezone });
  // `tasks` and `taskSettings` are read after the top level, and `closeTabsOnEnd` after its other name: what one of them says would come back.
  for (const place of [settings, settings.tasks, settings.taskSettings].filter(record)) {
    for (const [key, value] of Object.entries(tasks)) for (const name of key === 'tidyOnFinish' ? [key, 'closeTabsOnEnd'] : [key]) if (Object.hasOwn(place, name)) place[name] = value;
  }
  if (slots.length) settings.capabilities = { ...settings.capabilities, ...Object.fromEntries(slots.map(([slot, id]) => [settingOf(slot), id])) };
  const { ownerProtectedSites, agentInactiveMinutes: inactive } = idleGating ?? {}, idle = {
    ...(ambientMouse === undefined ? {} : { enabled: ambientMouse }), ...(ownerProtectedSites ? { protectedSites: ownerProtectedSites } : {}), ...(inactive === undefined ? {} : { agentInactiveMinutes: inactive })
  };
  const browser = {
    ...(newProfileMode === undefined ? {} : { newProfileMode }),
    ...(Object.keys(idle).length ? { ambientMouse: { ...settings.browser?.ambientMouse, ...idle } } : {}), ...(typing ? { typing: { ...settings.browser?.typing, ...typing } } : {}),
    ...(hygiene ? { hygiene: { ...settings.browser?.hygiene, ...hygiene } } : {}), ...(sessions === undefined ? {} : { persistSessionCookies: sessions })
  };
  if (Object.keys(browser).length) settings.browser = { ...settings.browser, ...browser };
  if (modulesAtOnce !== undefined) settings.ecosystem = { ...settings.ecosystem, modulesAtOnce };
  if (schedules) settings.schedules = { ...settings.schedules, ...schedules };
  if (collecting) settings.collecting = { ...settings.collecting, ...collecting };
  if (audit) settings.audit = { ...settings.audit, ...audit };
  if (assistant) settings.assistant = { ...settings.assistant, ...assistant };
  if (updates) settings.updates = { ...settings.updates, ...updates };
}

function attachChallengeRoutes(app: express.Express, runtime: BrowserRuntime, challenges: ChallengeBroker): void {
  app.get('/api/challenges', (_req, res) => res.json(challenges.list()));
  // For the takeover card only: what the page declares about its controls, as counts (src/browser/declaredControls.ts).
  app.get('/api/challenges/:id/controls', async (req, res) => {
    let job;
    try { job = challenges.get(req.params.id); }
    catch (error) { res.status(404).json({ error: error instanceof Error ? error.message : String(error) }); return; }
    const statusNow = () => { try { return challenges.get(req.params.id).status; } catch { return undefined; } };
    const { status, body } = await controlsForTakeover(job, pageId => runtime.getPage(pageId), statusNow);
    res.status(status).json(body);
  });

  for (const action of ['human_start', 'human_complete', 'cancel'] as const) {
    app.post(`/api/challenges/:id/${action}`, async (req, res) => {
      try { res.json(await runAs(LOCAL_UI_ACTOR, () => challenges.command(action, req.params.id, 'Updated from local audit cockpit'))); }
      catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : String(error) }); }
    });
  }
}
