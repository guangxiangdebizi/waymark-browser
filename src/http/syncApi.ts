import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import { LOCAL_UI_ACTOR, runAs } from '../audit/Actor.js';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { runtimeStateOf } from '../browser/session/profileCookieJar.js';
import type { RuntimeState } from '../browser/session/RuntimeState.js';
import { errorPayload, WaymarkError } from '../errors.js';
import { createTranslator } from '../i18n.js';
import type { SyncEvent } from '../sync/profile.js';
import { SyncService } from '../sync/service.js';
import type { ServerHooks } from '../core/ports.js';
import type { SseHub } from '../tasks/sseHub.js';
import type { AppConfig } from '../types.js';
import { CONFLICTS } from './profileApi.js';
import { notAPerson } from './safetyApi.js';

const text = z.string().max(2000), words = z.record(z.string().max(40), text);
const place = { place: text.optional(), storage: text.optional(), settings: words.optional(), secrets: words.optional(), passphrase: text.optional() };
const Place = z.object(place).strict();
const Resolve = z.object({ keep: text.optional(), openAnyway: z.boolean().optional(), agree: z.boolean().optional() }).strict();
const PEOPLE_ONLY = 'Turning sync on or off, its passphrase and the choice between versions are for a person: use the console, or `waymark sync` in a terminal of your own. Nothing was changed.';

/** What each verb of `POST /api/sync/:name/:verb` does, and whether an agent may ask for it. */
const VERBS: Record<string, { agent?: true; run(sync: SyncService, name: string, body: unknown): Promise<object> }> = {
  enable: { run: (sync, name, body) => sync.enable(name, Place.parse(body)) },
  disable: { run: (sync, name) => sync.disable(name) },
  resolve: { run: (sync, name, body) => sync.resolve(name, Resolve.parse(body)) },
  push: { agent: true, run: (sync, name) => sync.push(name) },
  pull: { agent: true, run: (sync, name) => sync.pull(name) }
};

interface Parts { config: AppConfig; runtime: BrowserRuntime; sse: SseHub; hooks?: ServerHooks }

/** Profiles kept in sync between a person's own computers (#123, docs/sync.md). */
export function attachSyncApi(app: Express, { config, runtime, sse, hooks }: Parts): SyncService | undefined {
  const state = runtimeStateOf<RuntimeState>(runtime);
  if (!state) return undefined;
  const sync = new SyncService(state, { notice: (profile, event) => {
    if (event.kind !== 'state') runtime.audit.record({ action: `sync.${event.kind}`, status: 'info', detail: { profile, ...event.detail } });
    sse.emit('sync', { profile });
    const message = noticeOf(createTranslator(config.uiLanguage).t, profile, event);
    if (message) hooks?.notification?.('Waymark', message, hooks.focusWindow);
  } });
  void sync.start();
  const answer = async (res: Response, work: () => Promise<object>) => {
    res.set('Cache-Control', 'no-store');
    try { res.json(await runAs(LOCAL_UI_ACTOR, work)); }
    catch (error) {
      if (error instanceof z.ZodError) { res.status(400).json({ error: `Invalid field: ${error.issues[0]?.path.join('.') || error.issues[0]?.message}. Nothing was changed.`, code: 'USAGE' }); return; }
      const known = error instanceof Error && ['WaymarkError', 'ProfileConfigError'].includes(error.name);
      res.status(error instanceof WaymarkError && CONFLICTS.has(error.code) ? 409 : known ? 400 : 500).json(errorPayload(error));
    }
  };
  const refuse = (req: Request, res: Response): boolean => {
    if (!notAPerson(req)) return false;
    res.status(403).json({ error: PEOPLE_ONLY, code: 'ACCESS_DENIED' });
    return true;
  };
  app.get('/api/sync', (req, res) => answer(res, async () => {
    if (req.query.refresh === '1') await sync.refresh(typeof req.query.profile === 'string' ? req.query.profile : undefined);
    return { computer: sync.computer(), profiles: sync.status(), places: sync.placesInfo(), storages: sync.providers().map(({ manifest: { id, description, dataEgress } }) => ({ id, description, dataEgress })), storage: config.capabilities.syncStorage, chooser: Boolean(hooks?.chooseFolder) };
  }));
  app.post('/api/sync/offered', (req, res) => { if (!refuse(req, res)) void answer(res, async () => ({ profiles: await sync.offered(Place.parse(req.body ?? {})) })); });
  app.post('/api/sync/folder', (req, res) => { if (!refuse(req, res)) void answer(res, async () => ({ folder: await hooks?.chooseFolder?.() ?? null })); });
  app.post('/api/sync/:name/:verb', (req, res) => {
    const verb = Object.hasOwn(VERBS, req.params.verb) ? VERBS[req.params.verb] : undefined;
    if (!verb) { res.status(404).json({ error: `There is no ${req.params.verb}. There is: ${Object.keys(VERBS).join(', ')}.`, code: 'USAGE' }); return; }
    if (!verb.agent && refuse(req, res)) return;
    void answer(res, () => verb.run(sync, req.params.name, req.body ?? {}));
  });
  return sync;
}

/** Said once, on the desktop, when a person has to do something. */
function noticeOf(t: (key: string, values?: unknown[]) => string, profile: string, { kind, detail }: SyncEvent): string | undefined {
  if (kind === 'conflict') return t('账号 {0} 在两台电脑上各有一份，请选择保留哪一份', [profile]);
  if (kind === 'review') return t('账号 {0} 的浏览器意外退出，请确认是否保留这台电脑上的内容', [profile]);
  if (kind === 'overlap') return t('账号 {0} 同时在 {1} 上打开，请先关掉其中一边', [profile, (detail?.computers as string[] | undefined)?.join(', ') ?? '']);
  return undefined;
}
