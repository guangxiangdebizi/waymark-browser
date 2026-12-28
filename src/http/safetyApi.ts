import type express from 'express';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { LOCAL_UI_ACTOR, runAs } from '../audit/Actor.js';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { saveSettings } from '../core/secrets/settingsSecrets.js';
import { secretsOf } from '../core/secrets/instance.js';
import { fromRoot } from '../core/paths.js';
import { DEFAULT_SAFETY, SAFETY_MODES, type SafetyMode, type SafetyOptions } from '../core/safetyTypes.js';
import { WaymarkError } from '../errors.js';
import { PendingConfirmStore } from '../tasks/PendingConfirmStore.js';
import type { SseHub } from '../tasks/sseHub.js';
import type { AppConfig } from '../types.js';

export interface SafetyApiHooks {
  settingsChanged?: () => void;
  notification?: (title: string, body: string, focus?: () => void, page?: number) => boolean;
  focusWindow?: () => void;
}

/** Sent by the console and the command line. A page cannot send it across origins, and no MCP tool sends headers. */
export const PERSON_HEADER = 'x-waymark-local-settings';
const DECIDERS = { console: 'console', cli: 'cli' } as const;

/** Why this request is not a person's answer; undefined when nothing speaks against it. */
export function notAPerson(req: Pick<express.Request, 'get'>): string | undefined {
  const via = req.get(PERSON_HEADER);
  if (!via) return `Answering needs the header ${PERSON_HEADER}: use the console, the Waymark window or \`waymark confirm\`.`;
  // The command line says when it runs inside an agent's own shell.
  const source = req.get('x-waymark-agent-source'), agent = req.get('x-waymark-agent');
  if (agent && source !== 'tty') return 'A confirmation is answered by a person, and this request came from an agent.';
  return undefined;
}

/** The open questions, and a person's answers to them (#102). */
function attachConfirmApi(app: express.Express, { runtime, sse, hooks }: { runtime: BrowserRuntime; sse: SseHub; hooks?: SafetyApiHooks }): void {
  const confirms = new PendingConfirmStore({ surface: () => runtime.guards?.confirmSurface });
  runtime.setConfirmPort?.(confirms);
  if (runtime.guards) runtime.guards.surfaceShown = () => confirms.offer();
  confirms.on('required', item => {
    // Whoever may watch may not read the draft, so the event only says that there is a question.
    sse.emit('safety.confirm_required', { requestId: item.requestId, pageId: item.pageId, summary: item.summary, expiresAt: item.expiresAt });
    if (confirms.shownOnDesktop() || !runtime.taskSettings?.notifyWhenStuck) return;
    hooks?.notification?.('Waymark', item.summary, hooks.focusWindow, item.pageId);
  });
  confirms.on('resolved', record => sse.emit('safety.confirm_resolved', record));

  app.get('/api/safety/pending', (_req, res) => {
    res.set('Cache-Control', 'no-store').json({ pending: confirms.list().map(item => ({ ...item, remainingMs: Math.max(0, Date.parse(item.expiresAt) - Date.now()), taskName: item.taskId ? runtime.tasks?.get(item.taskId)?.name : undefined })) });
  });

  app.post('/api/safety/pending/:id/decide', (req, res) => runAs(LOCAL_UI_ACTOR, () => {
    const refusal = notAPerson(req);
    if (refusal) { res.status(403).json({ error: refusal, code: 'ACCESS_DENIED' }); return; }
    const { decision, editedValue } = (req.body ?? {}) as { decision?: unknown; editedValue?: unknown };
    if (decision !== 'allow' && decision !== 'deny' && decision !== 'deny-takeover') { res.status(400).json({ error: 'decision must be allow, deny or deny-takeover' }); return; }
    if (editedValue !== undefined && typeof editedValue !== 'string') { res.status(400).json({ error: 'editedValue must be a text' }); return; }
    try {
      const decidedBy = DECIDERS[req.get(PERSON_HEADER) as keyof typeof DECIDERS] ?? 'http';
      const item = confirms.decide(req.params.id, { decision, decidedBy, editedValue });
      if (decision === 'deny-takeover') runtime.setTabTakeover(item.pageId, true);
      res.json({ ok: true, requestId: item.requestId, decision });
    } catch (error) {
      const reason = error instanceof WaymarkError ? error.data.reason : undefined;
      res.status(reason === 'settled' ? 409 : reason === 'unknown' ? 404 : 400).json({ error: error instanceof Error ? error.message : String(error), ...(error instanceof WaymarkError ? error.data : {}) });
    }
  }));
}

function persistSafety(config: AppConfig, next: Required<SafetyOptions>): void {
  const file = fromRoot(config.settingsFile);
  let current: Record<string, unknown> = {};
  if (existsSync(file)) {
    try { current = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>; } catch { current = {}; }
  }
  mkdirSync(dirname(file), { recursive: true });
  current.safety = next;
  saveSettings(secretsOf(config), file, current);
}

function parseSafetyUpdate(current: Required<SafetyOptions>, body: Record<string, unknown>): Required<SafetyOptions> {
  const next: Required<SafetyOptions> = { ...current };
  if (body.mode !== undefined) {
    if (typeof body.mode !== 'string' || !(SAFETY_MODES as readonly string[]).includes(body.mode)) {
      throw new Error(`Unsupported safety.mode "${String(body.mode)}" (use ${SAFETY_MODES.join(' | ')})`);
    }
    next.mode = body.mode as SafetyMode;
  }
  if (typeof body.confirmTimeoutMs === 'number' && Number.isFinite(body.confirmTimeoutMs)) {
    next.confirmTimeoutMs = Math.min(300_000, Math.max(2000, Math.round(body.confirmTimeoutMs)));
  }
  if (Array.isArray(body.allowlistOrigins)) {
    next.allowlistOrigins = body.allowlistOrigins.filter((o): o is string => typeof o === 'string' && o.trim().length > 0);
  }
  if (typeof body.loopWarnAt === 'number' && Number.isFinite(body.loopWarnAt)) {
    next.loopWarnAt = Math.min(50, Math.max(2, Math.round(body.loopWarnAt)));
  }
  if (typeof body.loopHaltAt === 'number' && Number.isFinite(body.loopHaltAt)) {
    next.loopHaltAt = Math.min(100, Math.max(3, Math.round(body.loopHaltAt)));
  }
  return next;
}

/** Local user-owned HTTP endpoints for Safety Gate settings, instant interrupt, and LoopGuard reset. */
export function attachSafetyApi(
  app: express.Express,
  services: { config: AppConfig; runtime: BrowserRuntime; sse?: SseHub; hooks?: SafetyApiHooks }
): void {
  const { config, runtime, sse, hooks } = services;
  if (sse) attachConfirmApi(app, { runtime, sse, hooks });
  const resolved = (): Required<SafetyOptions> => ({ ...DEFAULT_SAFETY, ...(config.safety ?? {}) });

  app.get('/api/safety', (_req, res) => {
    res.json({ config: resolved(), status: runtime.safetyStatus?.() });
  });

  app.post('/api/safety', (req, res) => runAs(LOCAL_UI_ACTOR, () => {
    try {
      const next = parseSafetyUpdate(resolved(), (req.body ?? {}) as Record<string, unknown>);
      runtime.setSafetyConfig(next);
      persistSafety(config, next);
      runtime.audit.record({ action: 'settings.safety', status: 'info', detail: { mode: next.mode, confirmTimeoutMs: next.confirmTimeoutMs } });
      hooks?.settingsChanged?.();
      res.json({ ok: true, config: next, status: runtime.safetyStatus?.() });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    }
  }));

  app.post('/api/safety/interrupt', (req, res) => runAs(LOCAL_UI_ACTOR, () => {
    const pageId = typeof req.body?.pageId === 'number' ? req.body.pageId : undefined;
    const aborted = pageId !== undefined
      ? runtime.guards.interruptPage(pageId, 'Operator triggered emergency stop on page.', 'emergency_stop')
      : runtime.guards.interruptAll('Operator triggered emergency stop.');
    if (req.body?.pause === true) runtime.setPaused(true);
    res.json({ ok: true, aborted, paused: runtime.isPaused() });
  }));

  app.post('/api/safety/reset-loop', (req, res) => runAs(LOCAL_UI_ACTOR, () => {
    const pageId = typeof req.body?.pageId === 'number' ? req.body.pageId : undefined;
    runtime.resetLoopGuard(pageId);
    res.json({ ok: true, status: runtime.safetyStatus?.() });
  }));
}
