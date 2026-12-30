import type { Express } from 'express';
import { LOCAL_UI_ACTOR, runAs } from '../audit/Actor.js';
import type { AuditLog } from '../audit/AuditLog.js';
import { SITE_PERMISSIONS, SitePermissions, type SitePermission } from '../core/sitePermissions.js';
import { checkProfile, profileDataDir } from '../profiles.js';
import type { AppConfig } from '../types.js';
import { notAPerson } from './safetyApi.js';

/** A person takes back what they answered a site (#477). There is no way to give an answer here: that is asked on the tab alone. */
export function attachSitePermissionsApi(app: Express, config: AppConfig, audit: AuditLog): void {
  app.delete('/api/profiles/:name/site-permissions', (req, res) => {
    const refusal = notAPerson(req);
    if (refusal) { res.status(403).json({ error: refusal, code: 'ACCESS_DENIED' }); return; }
    const { site, permission } = (req.body ?? {}) as { site?: unknown; permission?: unknown };
    if (typeof site !== 'string' || !SITE_PERMISSIONS.includes(permission as SitePermission)) { res.status(400).json({ error: `Name the site by its origin and a permission: ${SITE_PERMISSIONS.join(', ')}` }); return; }
    try {
      const profile = checkProfile(config, req.params.name), forgotten = new SitePermissions(profileDataDir(config, profile)).forget(site, permission as SitePermission);
      if (forgotten) runAs(LOCAL_UI_ACTOR, () => audit.record({ action: 'site.permission_taken_back', status: 'info', detail: { profile, site, permissions: [permission] } }));
      res.json({ ok: true, forgotten });
    } catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : 'Profile is unavailable' }); }
  });
}
