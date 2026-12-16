import type { Express } from 'express';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import type { AppConfig, ChallengeJob } from '../types.js';
import { profileSettings } from '../profiles.js';

export function attachProfileApi(app: Express, runtime: BrowserRuntime): void {
  app.post('/api/profiles/:name/park', async (req, res) => {
    if (req.get('origin') && req.get('origin') !== 'http://' + req.get('host')) {
      res.status(403).json({ error: 'Cross-origin profile update refused' });
      return;
    }
    try { res.json(await runtime.parkProfile(req.params.name)); }
    catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : 'Profile is unavailable' }); }
  });
  app.patch('/api/profiles/:name', async (req, res) => {
    if (req.get('origin') && req.get('origin') !== 'http://' + req.get('host')) {
      res.status(403).json({ error: 'Cross-origin profile update refused' });
      return;
    }
    try { res.json(await runtime.reconfigureProfile(req.params.name, req.body)); }
    catch (error) {
      const known = error instanceof Error && ['ProfileConfigError', 'WaymarkError'].includes(error.name);
      res.status(known ? 400 : 500).json({ error: known ? error.message : 'Could not apply profile settings.' });
    }
  });
  app.get('/api/profiles', async (req, res) => {
    const profile = req.query.profile;
    if (typeof profile !== 'string' || !profile) { res.status(400).json({ error: 'profile is required' }); return; }
    try { res.json((await runtime.profiles(profile))[0]); }
    catch { res.status(400).json({ error: 'Profile is unavailable' }); }
  });
}

export function consoleChallenges(jobs: ChallengeJob[], tabOfPage: (pageId: number) => number | undefined) {
  return jobs.filter((job, i) => i < 30 || job.status === 'human_required' || job.status === 'human_takeover')
    .map(job => ({ ...job, tabId: tabOfPage(job.pageId) }));
}

export function publicProfileSettings(config: AppConfig) {
  const profiles = profileSettings(config);
  return [...profiles.profiles.values()].map(({ name, label, color, proxy }) => {
    const route = proxy ?? profiles.fallback;
    return { name, label, color, proxy: route.kind === 'proxy' ? route.scheme + '://' + route.host + ':' + route.port : route.kind };
  });
}
