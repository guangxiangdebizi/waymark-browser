import type { Express } from 'express';
import type { AppConfig } from '../types.js';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { savedSignIns } from '../browser/cookies/savedSignIns.js';
import { engineRegistry, type EngineReport } from '../browser/engine/EngineProviderRegistry.js';
import { secretsOf } from '../core/secrets/instance.js';
import { errorPayload, WaymarkError } from '../errors.js';

/**
 * What `waymark doctor` reads from GET /health besides the build: configuration keys without effect (#138), whether
 * Windows can encrypt cookies in this session (#143; once known), and that passwords could not be kept (#337). Names and
 * a verdict, never values.
 */
export function doctorHealth(config: Pick<AppConfig, 'configProvenance' | 'settingsFile'>): { settingsProblems: string[]; cookieProtection?: string; secrets?: { state: 'unavailable'; error?: string } } {
  const cookieProtection = savedSignIns().last, { state, error } = config.settingsFile ? secretsOf(config).health() : { state: 'unused', error: undefined };
  return { settingsProblems: (config.configProvenance?.problems ?? []).map(item => item.message), ...(cookieProtection ? { cookieProtection } : {}), ...(state === 'unavailable' ? { secrets: { state, error } } : {}) };
}

/** Installed engines with their versions and freshness for GET /health (#99); probed once per binary, read from the cache here. */
export function engineHealth(config: { browser?: Pick<AppConfig['browser'], 'executablePath'> }): { engines?: EngineReport[] } {
  const engines = engineRegistry.cachedReport(config.browser?.executablePath);
  return engines ? { engines } : {};
}

/**
 * GET /api/doctor/fingerprint?profile=<name>&compareProfile=<other> (issue #98):
 * Runs the live-browser offline-loopback fingerprint & stealth probe through Waymark's normal engine pipeline.
 */
export function attachDoctorApi(app: Express, runtime: BrowserRuntime): void {
  app.get('/api/doctor/fingerprint', async (req, res) => {
    try {
      const profile = typeof req.query.profile === 'string' && req.query.profile.trim() ? req.query.profile.trim() : undefined;
      const compareProfile = typeof req.query.compareProfile === 'string' && req.query.compareProfile.trim() ? req.query.compareProfile.trim() : undefined;
      const report = await runtime.doctorFingerprint(profile, compareProfile ? { compareProfile } : undefined);
      res.json(report);
    } catch (error) {
      const status = error instanceof WaymarkError && error.code === 'USAGE' ? 400 : 500;
      res.status(status).json({ ok: false, ...errorPayload(error) });
    }
  });
}
