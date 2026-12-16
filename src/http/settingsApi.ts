import type express from 'express';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { atomicWriteFileSync } from '../core/atomicWrite.js';
import { dirname } from 'node:path';
import type { AppConfig } from '../types.js';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import type { ChallengeBroker } from '../challenge/ChallengeBroker.js';
import { controlsForTakeover } from '../browser/declaredControls.js';
import { fromRoot } from '../config.js';
import { languageCodes } from '../i18n.js';
import { CAPABILITY_SLOTS, type CapabilitySlot } from '../capabilities/slots.js';
import { isTypingSpeedTier } from '../capabilities/providers/typingCadence.js';
import { LOCAL_UI_ACTOR, runAs } from '../audit/Actor.js';
import { publicProfileSettings } from './profileApi.js';
import { taskSettings } from '../tasks/settings.js';

export interface SettingsHooks {
  settingsChanged?: () => void;
  loginSettings?: import('../core/login/Policy.js').LoginSettingsPort;
}

function attachLoginSettings(app: express.Express, settings: SettingsHooks['loginSettings']) {
  const handle: express.RequestHandler = (req, res) => {
    if (!settings) { res.status(404).json({ error: 'Requires the in-process desktop engine' }); return; }
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '') ||
        req.get('X-Waymark-Local-Settings') !== '1' || req.get('origin') || req.get('sec-fetch-site') || req.get('referer')) {
      res.status(403).json({ error: 'Local CLI only' }); return;
    }
    try {
      res.set('Cache-Control', 'no-store').json(settings(req.method === 'POST' ? req.body : undefined));
    } catch {
      res.status(400).json({ error: 'Cannot apply password settings' });
    }
  };
  app.get('/api/login-settings', handle);
  app.post('/api/login-settings', handle);
}

export function attachSettingsApi(
  app: express.Express,
  services: { config: AppConfig; runtime: BrowserRuntime; challenges: ChallengeBroker; hooks?: SettingsHooks }
): void {
  const { config, runtime, challenges, hooks } = services;
  attachLoginSettings(app, hooks?.loginSettings);
  const currentSettings = () => {
    const ambientMouse = runtime.getAmbientMouseState();
    return {
      uiLanguage: config.uiLanguage,
      clipboardProvider: runtime.getClipboardProviderId(),
      ambientMouse,
      ambientMouseEnabled: ambientMouse.enabled,
      typingTier: config.browser.typing?.tier ?? 'slow',
      typing: config.browser.typing,
      slots: runtime.slots(),
      ...config.taskSettings,
      profiles: publicProfileSettings(config)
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
      const uiLanguage = req.body?.uiLanguage;
      const nextSettings = taskSettings(req.body, config.taskSettings, true);
      if (uiLanguage !== undefined && !languageCodes.includes(uiLanguage)) throw new Error('Unsupported UI language');
      if (req.body?.clipboardProvider !== undefined) runtime.setClipboardProvider(String(req.body.clipboardProvider));
      if (typeof req.body?.ambientMouseEnabled === 'boolean') runtime.setAmbientMouseEnabled(req.body.ambientMouseEnabled);
      if (req.body?.typingTier !== undefined) {
        if (!isTypingSpeedTier(req.body.typingTier)) throw new Error(`Unsupported typingTier ${req.body.typingTier}`);
        config.browser.typing = { ...config.browser.typing, tier: req.body.typingTier };
      }
      if (req.body?.typing !== undefined) {
        if (!req.body.typing || typeof req.body.typing !== 'object' || Array.isArray(req.body.typing)) throw new Error('typing must be an object');
        if (req.body.typing.tier !== undefined && !isTypingSpeedTier(req.body.typing.tier)) throw new Error(`Unsupported typing.tier ${req.body.typing.tier}`);
        config.browser.typing = { ...config.browser.typing, ...req.body.typing };
      }
      if (typeof req.body?.pointerProvider === 'string') runtime.setSlot('pointer', req.body.pointerProvider);
      for (const [slot, value] of Object.entries(req.body?.slots ?? {})) {
        if (!(CAPABILITY_SLOTS as readonly string[]).includes(slot) || typeof value !== 'string') throw new Error(`Unknown slot ${slot}`);
        runtime.setSlot(slot as CapabilitySlot, value);
      }
      persistLocalSettings(config, runtime, uiLanguage ?? config.uiLanguage, nextSettings);
      config.uiLanguage = uiLanguage ?? config.uiLanguage;
      config.taskSettings = nextSettings;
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
  nextSettings: ReturnType<typeof taskSettings>
): void {
  const path = fromRoot(config.settingsFile);
  mkdirSync(dirname(path), { recursive: true });
  const current = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
  Object.assign(current, nextSettings);
  if (current.tasks) {
    Object.assign(current.tasks, {
      closeTabsOnEnd: nextSettings.tidyOnFinish,
      idleEndMinutes: nextSettings.idleEndMinutes,
      forbidCrossTask: nextSettings.forbidCrossTask
    });
  }
  if (current.taskSettings && typeof current.taskSettings === 'object') Object.assign(current.taskSettings, nextSettings);
  current.uiLanguage = uiLanguage;
  const slots = runtime.slots();
  current.capabilities = {
    ...current.capabilities,
    clipboard: slots.clipboard.active,
    pointer: slots.pointer.active,
    keyboard: slots.keyboard.active,
    pacing: slots.pacing.active,
    idle: slots.idle.active,
    challengeOcr: slots.ocr.active
  };
  current.browser = {
    ...current.browser,
    ambientMouse: { ...current.browser?.ambientMouse, enabled: runtime.getAmbientMouseState().enabled },
    ...(config.browser.typing ? { typing: config.browser.typing } : {})
  };
  atomicWriteFileSync(path, JSON.stringify(current, null, 2));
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
