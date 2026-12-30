import type { Express } from 'express';
import { dirname, resolve } from 'node:path';
import { LOCAL_UI_ACTOR, runAs } from '../audit/Actor.js';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { fromRoot } from '../config.js';
import { currentPrincipal, profileVisible } from '../core/auth/access.js';
import { runtimeBuildInfo } from '../core/buildInfo.js';
import type { ServerHooks } from '../core/ports.js';
import { UiConfigStore, type UiPreset } from '../core/uiConfig.js';
import { UiBehaviorTracker } from '../insights/UiBehavior.js';
import type { SseHub } from '../tasks/sseHub.js';
import type { AppConfig } from '../types.js';

export interface UiServices {
  uiConfigStore: UiConfigStore;
  behaviorTracker: UiBehaviorTracker;
  dispose(): Promise<void>;
}

/**
 * Issues #16 & #22:
 * - Split liveness (`GET /healthz`) and readiness (`GET /readyz`) probes.
 * - Live reloadless UI customization (`GET/POST /api/ui-config`, `POST /api/ui-config/reset`) broadcast via SSE & shell IPC.
 * - Strictly local zero-privacy UI behavior telemetry & proactive optimization insights (`/api/ui-behavior/*`).
 */
export function attachUiAndLifecycleApi(
  app: Express,
  services: { config: AppConfig; runtime: BrowserRuntime; hooks: ServerHooks; sse: SseHub }
): UiServices {
  const { config, runtime, hooks, sse } = services;
  const settingsPath = config.settingsFile ? fromRoot(config.settingsFile) : resolve(dirname(runtime.audit.root), 'settings.json');
  const uiConfigStore = runtime.getUiConfigStore?.() ?? new UiConfigStore(settingsPath);
  runtime.setUiConfigStore?.(uiConfigStore);
  const behaviorTracker = new UiBehaviorTracker(dirname(settingsPath));

  const unsubscribe = uiConfigStore.subscribe(next => {
    sse.emit('ui-config', next);
  });

  app.get('/healthz', (_req, res) => {
    const { version, appDir, startedAt } = runtimeBuildInfo();
    const live = runtime.liveness?.() ?? { ok: true as const, state: runtime.isDegraded() ? 'degraded' : 'running', pid: process.pid, uptimeSec: Math.round(process.uptime()), lastTransitionAt: new Date().toISOString(), resumeCount: 0, networkChanges: 0 };
    res.json({ ...live, version, appDir, startedAt });
  });

  app.get('/readyz', (_req, res) => {
    const ready = runtime.readiness?.() ?? {
      ok: !runtime.isDegraded(),
      state: runtime.isDegraded() ? 'degraded' : 'running',
      coldStart: { phase: 'ready', profilesConfigured: 1, profilesInitialized: 1 },
      profiles: [],
      lastTransitionAt: new Date().toISOString(),
    };
    const shellReady = !hooks.ready || hooks.ready();
    const ok = ready.ok && shellReady;
    // A probe needs no token, and what the accounts are called is not for whoever has none.
    const { profiles, ...state } = ready, known = config.access?.mode !== 'token' || currentPrincipal() ? { profiles: (profiles as Array<{ profile: string }>).filter(({ profile }) => profileVisible(profile)) } : {};
    const payload = ok ? { ...state, ...known } : {
      ...state, ...known,
      ok: false,
      state: !shellReady && ready.state === 'running' ? 'starting' : ready.state,
      reason: ready.reason ?? (!shellReady ? 'shell_starting' : 'not_ready'),
    };
    res.status(ok ? 200 : 503).json(payload);
  });

  app.get('/api/ui-config', (_req, res) => res.json(uiConfigStore.get()));
  app.get('/api/ui-config/capabilities', (_req, res) => res.json(uiConfigStore.capabilities()));

  app.post('/api/ui-config', (req, res) => runAs(LOCAL_UI_ACTOR, () => {
    try {
      const next = uiConfigStore.update(req.body, true);
      runtime.audit.record({ action: 'settings.ui_config', status: 'info', detail: { preset: next.preset, toolbarActions: next.toolbarActions, focusPolicy: next.focusPolicy } });
      hooks.settingsChanged?.();
      res.json({ ok: true, config: next });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  }));

  app.post('/api/ui-config/reset', (req, res) => runAs(LOCAL_UI_ACTOR, () => {
    try {
      const preset = (req.body?.preset ?? 'standard') as UiPreset;
      const next = uiConfigStore.reset(preset);
      runtime.audit.record({ action: 'settings.ui_config', status: 'info', detail: { reset: true, preset: next.preset } });
      hooks.settingsChanged?.();
      res.json({ ok: true, config: next });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  }));

  attachBehaviorRoutes(app, runtime, uiConfigStore, behaviorTracker, hooks);

  return {
    uiConfigStore,
    behaviorTracker,
    dispose: async () => {
      unsubscribe();
      await behaviorTracker.flush();
    },
  };
}

function attachBehaviorRoutes(
  app: Express,
  runtime: BrowserRuntime,
  uiConfigStore: UiConfigStore,
  behaviorTracker: UiBehaviorTracker,
  hooks: ServerHooks
): void {
  app.get('/api/ui-behavior/insights', (_req, res) => {
    res.json(behaviorTracker.insights(uiConfigStore.get()));
  });

  app.post('/api/ui-behavior/events', (req, res) => {
    if (!uiConfigStore.get().behavior.enabled) {
      res.json({ ok: true, accepted: 0, disabled: true });
      return;
    }
    if (!Array.isArray(req.body?.events) && req.body?.type === 'console_route' && typeof req.body.target === 'string') {
      const visit = behaviorTracker.visit(req.body, runtimeBuildInfo().version);
      res.json({ ok: true, accepted: visit ? 1 : 0, visit });
      return;
    }
    const items = Array.isArray(req.body?.events) ? req.body.events : [req.body];
    const accepted = behaviorTracker.recordBatch(items);
    res.json({ ok: true, accepted });
  });

  app.post('/api/ui-behavior/acknowledge', (req, res) => runAs(LOCAL_UI_ACTOR, () => {
    const id = typeof req.body?.id === 'string' ? req.body.id.trim() : '';
    const action = req.body?.action === 'accepted' ? 'accepted' : req.body?.action === 'dismissed' ? 'dismissed' : undefined;
    if (!id || !action) {
      res.status(400).json({ error: 'Expected suggestion id and action ("accepted" | "dismissed")' });
      return;
    }
    const suggestion = req.body?.apply === true && action === 'accepted'
      ? behaviorTracker.insights(uiConfigStore.get()).suggestions.find(s => s.id === id)
      : undefined;
    behaviorTracker.acknowledge(id, action);
    const config = suggestion ? uiConfigStore.update(suggestion.patch, false) : uiConfigStore.get();
    if (suggestion) {
      runtime.audit.record({ action: 'settings.ui_config', status: 'info', detail: { appliedSuggestion: id, preset: config.preset } });
      hooks.settingsChanged?.();
    }
    res.json({ ok: true, id, action, config, insights: behaviorTracker.insights(config) });
  }));

  app.post('/api/ui-behavior/clear', (_req, res) => runAs(LOCAL_UI_ACTOR, () => {
    behaviorTracker.clear();
    runtime.audit.record({ action: 'settings.ui_behavior_cleared', status: 'info' });
    res.json({ ok: true });
  }));
}
