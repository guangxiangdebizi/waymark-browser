import type { Express, Request } from 'express';
import type { AuditLog } from '../audit/AuditLog.js';
import { LOCAL_UI_ACTOR, runAs } from '../audit/Actor.js';
import { secretsOf } from '../core/secrets/instance.js';
import { rotateKeys } from '../core/secrets/KeyRotation.js';
import { errorPayload } from '../errors.js';
import type { AppConfig } from '../types.js';

/** The CLI on this computer. A page cannot set the header without a preflight, which is never answered. */
const localCaller = (req: Request) =>
  req.get('X-Waymark-Local-Settings') === '1' && !req.get('origin') && !req.get('sec-fetch-site') && !req.get('referer');

/** `waymark secrets` (#113): how stored secrets are protected, and a new key for all of them. Never a secret or a key. */
export function attachSecretsApi(app: Express, config: AppConfig, audit: AuditLog): void {
  app.get('/api/secrets', (_req, res) => { res.json(secretsOf(config).health()); });
  app.post('/api/secrets/rotate', (req, res) => {
    if (!localCaller(req)) { res.status(403).json({ error: 'Only the CLI on this computer may change the key: waymark secrets --rotate' }); return; }
    runAs(LOCAL_UI_ACTOR, () => {
      const store = secretsOf(config);
      try {
        const result = rotateKeys(store);
        audit.record({ action: 'secrets.rotated', status: result.unreachable.length || result.foreign.length ? 'warning' : 'success', detail: { files: result.files, unreachable: result.unreachable.length, foreign: result.foreign.length } });
        res.json({ ok: true, ...result, ...store.health() });
      } catch (error) {
        audit.record({ action: 'secrets.rotated', status: 'failure', detail: {} });
        res.status(500).json({ ok: false, ...errorPayload(error) });
      }
    });
  });
}
