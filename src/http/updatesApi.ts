import type { Express } from 'express';
import { systemFetch } from '../browser/network/systemFetch.js';
import { runtimeBuildInfo } from '../core/buildInfo.js';
import { waymarkHome } from '../core/instances.js';
import type { UpdateOptions } from '../core/updateOptions.js';
import { automaticUpdates, newer, NewestVersion, updateSettings } from '../core/updates.js';

export interface UpdatesDesk { look(): Promise<object> }

/**
 * Whether there is a newer version (#293) and how automatic updates stand (#427), for the console and for an AI. It only
 * says so: nothing is fetched or installed here, and `waymark update` stays the one that decides about that.
 */
export function attachUpdatesApi(app: Express, config: { updates?: UpdateOptions }, { home = waymarkHome(), version = runtimeBuildInfo().version, fetch = systemFetch as ConstructorParameters<typeof NewestVersion>[1] } = {}): UpdatesDesk {
  const newest = new NewestVersion(() => updateSettings(config, home).feed, fetch);
  const answer = async (asking: boolean) => {
    const { check } = updateSettings(config, home), said = asking ? await newest.ask() : await newest.look(check);
    return { version, check, newer: newer(said.latest, version), ...said, ...(process.platform === 'win32' ? { automatic: automaticUpdates(home) } : {}) };
  };
  app.get('/api/updates', async (_req, res) => { res.set('Cache-Control', 'no-store').json(await answer(false)); });
  // A person pressed: that asks once, whatever the setting says.
  app.post('/api/updates/ask', async (_req, res) => { res.json(await answer(true)); });
  return { look: () => answer(false) };
}
