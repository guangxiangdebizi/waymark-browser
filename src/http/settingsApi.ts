import type express from 'express';
import { checkedZone, readerSettings } from '../core/readerClock.js';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { saveSettings } from '../core/secrets/settingsSecrets.js';
import { secretsOf } from '../core/secrets/instance.js';
import { dirname } from 'node:path';
import type { AppConfig } from '../types.js';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import type { ChallengeBroker } from '../challenge/ChallengeBroker.js';
import { controlsForTakeover } from '../browser/declaredControls.js';
import { fromRoot } from '../config.js';
import { agentInactiveMinutes, DEFAULT_AGENT_INACTIVE_MINUTES, protectedSiteList, type IdleGating } from '../core/idleSettings.js';
import { MODULES_AT_ONCE, modulesAtOnceOf, modulesAtOnceProblem } from '../core/modulesAtOnce.js';
import { hygieneSettings } from '../core/options.js';
import { COLLECT_SETTINGS, collectSettings, type CollectOptions } from '../core/collectOptions.js';
import { SCHEDULE_SETTINGS, scheduleSettings, type ScheduleOptions } from '../core/scheduleOptions.js';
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

export type SettingsHooks = SafetyApiHooks;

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

/** The pace of typing: a tier alone, or the whole of it. */
function setTyping(config: AppConfig, { typingTier, typing }: { typingTier?: unknown; typing?: unknown }): void {
  if (typingTier !== undefined) {
    if (!isTypingSpeedTier(typingTier)) throw new Error(`Unsupported typingTier ${String(typingTier)}`);
    config.browser.typing = { ...config.browser.typing, tier: typingTier };
  }
  if (typing === undefined) return;
  if (!typing || typeof typing !== 'object' || Array.isArray(typing)) throw new Error('typing must be an object');
  const { tier } = typing as { tier?: unknown };
  if (tier !== undefined && !isTypingSpeedTier(tier)) throw new Error(`Unsupported typing.tier ${String(tier)}`);
  config.browser.typing = { ...config.browser.typing, ...typing };
}

export function attachSettingsApi(
  app: express.Express,
  services: { config: AppConfig; runtime: BrowserRuntime; challenges: ChallengeBroker; sse?: SseHub; hooks?: SettingsHooks }
): void {
  const { config, runtime, challenges, sse, hooks } = services;
  attachSignInsApi(app, runtime);
  void savedSignIns().check();
  attachSafetyApi(app, { config, runtime, sse, hooks });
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
      suspendIdleTabsMinutes: Math.round(hygieneSettings(config).idleAgentTabTtlMs / 60_000),
      ...config.taskSettings,
      profiles: publicProfileSettings(config, runtime),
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
  app.get('/api/settings', (_req, res) => res.json(currentSettings()));
  app.post('/api/settings', (req, res) => runAs(LOCAL_UI_ACTOR, () => {
    try {
      const uiLanguage = req.body?.uiLanguage, modulesAtOnce = req.body?.modulesAtOnce;
      const uiTimezone = req.body?.uiTimezone === undefined ? undefined : checkedZone(req.body.uiTimezone);
      const nextSettings = taskSettings(req.body, config.taskSettings, true);
      const idleGating = idleGatingPatch(req.body), suspendAfter = req.body?.suspendIdleTabsMinutes;
      if (suspendAfter !== undefined && !(Number.isInteger(suspendAfter) && suspendAfter >= 0)) throw new Error('suspendIdleTabsMinutes must be a whole number of minutes; 0 means never');
      if (uiLanguage !== undefined && !languageCodes.includes(uiLanguage)) throw new Error('Unsupported UI language');
      const wrong = modulesAtOnce === undefined ? undefined : modulesAtOnceProblem(modulesAtOnce);
      if (wrong) throw new Error(`${wrong}.`);
      const schedules = SCHEDULE_SETTINGS.patch(req.body?.schedules), collecting = COLLECT_SETTINGS.patch(req.body?.collecting), sessions = sessionsPatch(req.body?.persistSessionCookies);
      if (req.body?.clipboardProvider !== undefined) runtime.setClipboardProvider(String(req.body.clipboardProvider));
      if (typeof req.body?.ambientMouseEnabled === 'boolean') runtime.setAmbientMouseEnabled(req.body.ambientMouseEnabled);
      if (idleGating) runtime.setIdleGating(idleGating);
      setTyping(config, req.body ?? {});
      if (typeof req.body?.pointerProvider === 'string') runtime.setSlot('pointer', req.body.pointerProvider);
      for (const [slot, value] of Object.entries(req.body?.slots ?? {})) {
        if (!(CAPABILITY_SLOTS as readonly string[]).includes(slot) || typeof value !== 'string') throw new Error(`Unknown slot ${slot}`);
        runtime.setSlot(slot as CapabilitySlot, value);
      }
      // Asked for at the next start of a run (schedules/moduleLane.ts); those in progress go on.
      if (modulesAtOnce !== undefined) config.ecosystem = { ...config.ecosystem, modulesAtOnce };
      if (schedules) config.schedules = { ...config.schedules, ...schedules };
      if (collecting) config.collecting = { ...config.collecting, ...collecting };
      if (sessions !== undefined) keepSessions(config, sessions);
      const hygiene = suspendAfter === undefined ? undefined : { idleAgentTabTtlMs: suspendAfter * 60_000 };
      if (hygiene) config.browser.hygiene = { ...config.browser.hygiene, ...hygiene };
      persistLocalSettings(config, runtime, uiLanguage ?? config.uiLanguage, nextSettings, { modulesAtOnce, hygiene, schedules, collecting, sessions, uiTimezone });
      Object.assign(config, { uiLanguage: uiLanguage ?? config.uiLanguage, uiTimezone: uiTimezone ?? config.uiTimezone, taskSettings: nextSettings });
      hooks?.settingsChanged?.();
      res.json({ ok: true, ...currentSettings() });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    }
  }));
  attachChallengeRoutes(app, runtime, challenges);
}

function persistLocalSettings(
  config: AppConfig,
  runtime: BrowserRuntime,
  uiLanguage: string,
  nextSettings: ReturnType<typeof taskSettings>,
  { modulesAtOnce, hygiene, schedules, collecting, sessions, uiTimezone }: { modulesAtOnce?: number; hygiene?: { idleAgentTabTtlMs: number }; schedules?: ScheduleOptions; collecting?: CollectOptions; sessions?: boolean; uiTimezone?: string } = {}
): void {
  const path = fromRoot(config.settingsFile);
  mkdirSync(dirname(path), { recursive: true });
  const current = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
  Object.assign(current, nextSettings);
  if (current.tasks) {
    Object.assign(current.tasks, {
      closeTabsOnEnd: nextSettings.tidyOnFinish,
      tidyOnIdle: nextSettings.tidyOnIdle,
      idleEndMinutes: nextSettings.idleEndMinutes,
      forbidCrossTask: nextSettings.forbidCrossTask
    });
  }
  if (current.taskSettings && typeof current.taskSettings === 'object') Object.assign(current.taskSettings, nextSettings);
  current.uiLanguage = uiLanguage;
  if (uiTimezone !== undefined) current.uiTimezone = uiTimezone;
  // setSlot keeps config.capabilities current for every slot, so every active provider is saved, not a fixed subset.
  const { plugins: _plugins, ...active } = config.capabilities;
  const { ownerProtectedSites, agentInactiveMinutes: inactive } = config.browser.ambientMouse;
  current.capabilities = { ...current.capabilities, ...active };
  current.browser = {
    ...current.browser,
    ambientMouse: {
      ...current.browser?.ambientMouse, enabled: runtime.getAmbientMouseState().enabled,
      ...(ownerProtectedSites ? { protectedSites: ownerProtectedSites } : {}), ...(inactive !== undefined ? { agentInactiveMinutes: inactive } : {})
    },
    ...(config.browser.typing ? { typing: config.browser.typing } : {}),
    // Written only when it is set here: a value from the configuration file stays there.
    ...(hygiene ? { hygiene: { ...current.browser?.hygiene, ...hygiene } } : {}),
    ...(sessions !== undefined ? { persistSessionCookies: sessions } : {})
  };
  // Written only when it was asked for: somebody may have changed it in the file a moment ago (core/modulesAtOnce.ts).
  if (modulesAtOnce !== undefined) current.ecosystem = { ...current.ecosystem, modulesAtOnce };
  if (schedules) current.schedules = { ...current.schedules, ...schedules };
  if (collecting) current.collecting = { ...current.collecting, ...collecting };
  saveSettings(secretsOf(config), path, current);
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
