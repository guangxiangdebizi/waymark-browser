import { existsSync, readFileSync } from 'node:fs';
import type { Express, Request, Response } from 'express';
import { runAs, LOCAL_UI_ACTOR } from '../audit/Actor.js';
import type { AuditLog } from '../audit/AuditLog.js';
import { fromRoot } from '../config.js';
import { saveSettings } from '../core/secrets/settingsSecrets.js';
import { secretsOf } from '../core/secrets/instance.js';
import { ACCESS_MODES, isAccessMode, SCOPES } from '../core/auth/policy.js';
import type { NewToken } from '../core/auth/tokenStore.js';
import { errorPayload, usage, WaymarkError } from '../errors.js';
import { checkProfile, profileNames } from '../profiles.js';
import type { AppConfig } from '../types.js';
import type { AccessControl } from './accessControl.js';

interface AccessApiServices {
  config: AppConfig;
  access: AccessControl;
  audit: AuditLog;
  settingsChanged?: () => void;
  /** Close what a caller still holds: a token's id, or '' for the programs without one. */
  ended(owner: string): void;
}

/** Only `access` changes; whatever else the owner keeps in the file stays as it is. */
function persistMode(config: AppConfig, mode: string): void {
  const path = fromRoot(config.settingsFile);
  const current = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) : {};
  current.access = { ...current.access, mode };
  saveSettings(secretsOf(config), path, current);
}

function newToken(config: AppConfig, body: Record<string, unknown>): NewToken {
  const strings = (value: unknown) => Array.isArray(value) && value.every(item => typeof item === 'string') ? value as string[] : undefined;
  const scopes = strings(body.scopes);
  if (!scopes) throw usage(`scopes is required: a list of ${SCOPES.join(', ')}.`, { scopes: ['read', 'act'], profiles: ['work'], ttlSeconds: 604800 });
  const profiles = body.profiles === undefined || body.profiles === '*' ? '*' : strings(body.profiles);
  if (!profiles) throw usage('profiles is a list of profile names, or "*" for every profile.');
  if (profiles !== '*') for (const name of profiles) checkProfile(config, name);
  if (body.ttlSeconds !== undefined && typeof body.ttlSeconds !== 'number') throw usage('ttlSeconds must be a number of seconds.');
  return { name: typeof body.name === 'string' ? body.name : undefined, scopes, profiles, ...(typeof body.ttlSeconds === 'number' ? { ttlMs: body.ttlSeconds * 1000 } : {}) };
}

/** `waymark tokens` (#112): the mode, and the tokens the owner made. A token itself is in one answer only, the one that makes it. */
export function attachAccessApi(app: Express, { config, access, audit, settingsChanged, ended }: AccessApiServices): void {
  const route = (work: (req: Request) => unknown) => (req: Request, res: Response) => runAs(LOCAL_UI_ACTOR, () => {
    res.set('Cache-Control', 'no-store');
    try { res.json(work(req)); }
    catch (error) {
      const known = error instanceof WaymarkError || (error as Error).name === 'ProfileConfigError';
      res.status(known ? 400 : 500).json(errorPayload(error));
    }
  });
  const state = () => ({ mode: access.mode, modes: ACCESS_MODES, scopes: SCOPES, profiles: profileNames(config) });

  app.get('/api/access', route(state));
  app.post('/api/access', route(req => {
    const mode: unknown = req.body?.mode;
    if (!isAccessMode(mode)) throw usage(`mode is ${ACCESS_MODES.join(' or ')}.`);
    if (mode !== access.mode) {
      persistMode(config, mode);
      access.setMode(mode, config.server.port || req.socket.localPort!);
      audit.record({ action: 'settings.access', status: 'info', detail: { mode } });
      // A session opened without a token would be refused from here on; closed, its client learns so at once.
      if (mode === 'token') ended('');
      settingsChanged?.();
    }
    return { ok: true, ...state() };
  }));
  app.get('/api/tokens', route(() => ({ tokens: access.tokens.list() })));
  app.post('/api/tokens', route(req => {
    const { token, record } = access.tokens.create(newToken(config, req.body ?? {}));
    audit.record({ action: 'settings.token_created', status: 'success', detail: record });
    return { token, ...record };
  }));
  app.post('/api/tokens/:id/revoke', route(req => {
    const record = access.revoke(String(req.params.id));
    if (!record) throw usage(`Unknown token ${JSON.stringify(req.params.id).slice(0, 40)}. waymark tokens list shows their ids.`);
    ended(record.id);
    audit.record({ action: 'settings.token_revoked', status: 'success', detail: { id: record.id, name: record.name } });
    return record;
  }));
}
