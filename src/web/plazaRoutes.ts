import type { Express, Request, Response } from 'express';
import { LOCAL_UI_ACTOR, runAs } from '../audit/Actor.js';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import type { ChallengeBroker } from '../challenge/ChallengeBroker.js';
import { CAPABILITY_SLOTS, type CapabilitySlot } from '../capabilities/slots.js';
import type { Principal } from '../core/auth/policy.js';
import { uiSlotCards } from '../core/plaza/uiSlots.js';
import { WaymarkError } from '../errors.js';
import { plazaOf } from '../ecosystem/plaza/service.js';
import type { Actor } from '../ecosystem/plaza/registry.js';

/**
 * The plaza's HTTP API, used by the console's capability page (#125, #126):
 *   GET    /api/plaza                      packages on offer, pending requests and the capability slots
 *   GET    /api/plaza/ui-slots             data-only cards that installed packages add to the console (#122)
 *   POST   /api/plaza/packages/:id/settings {card, values}  answers to a package's settings card
 *   POST   /api/plaza/requests/:id/approve|decline
 *   GET    /api/plaza/packages/:id/diff    what an update would change
 *   POST   /api/plaza/packages/:id/install|update {grant, trust} · rollback · trust {hash} · try · activate · run {dryRun}
 *   DELETE /api/plaza/packages/:id
 *   POST   /api/plaza/slots/:slot/reset    back to the built-in provider
 * Changes come from a person: a caller with an access token (an agent) is refused, and proposes over MCP instead.
 */
export function mountPlaza(app: Express, deps: { runtime: BrowserRuntime; challenges: ChallengeBroker; principalOf: (req: Request) => Principal }): void {
  const plaza = () => plazaOf(deps.runtime, deps.challenges);
  // Providers that were active before the restart fill their slots again; one that cannot load is reported, not fatal.
  void plaza().restore().catch(error => console.warn(`[waymark] plaza: ${error instanceof Error ? error.message : error}`));
  const actor = (req: Request): Actor => {
    const principal = deps.principalOf(req);
    return { person: principal.kind !== 'token', label: principal.kind === 'token' ? `token:${principal.name ?? principal.tokenId ?? '?'}` : 'console' };
  };
  const handle = (work: (req: Request) => unknown) => async (req: Request, res: Response) => {
    try { res.json(await runAs(LOCAL_UI_ACTOR, () => work(req))); } catch (error) {
      const known = error instanceof WaymarkError;
      res.status(known && error.code === 'ACTION_DENIED' ? 403 : 400).json({ error: error instanceof Error ? error.message : String(error), ...(known ? { code: error.code, data: error.data } : {}) });
    }
  };
  const id = (req: Request) => String(req.params.id);
  const grant = (req: Request) => Array.isArray(req.body?.grant) ? (req.body.grant as unknown[]).filter((item): item is string => typeof item === 'string') : [];
  const trust = (req: Request) => typeof req.body?.trust === 'string' ? req.body.trust : undefined;

  app.get('/api/plaza', handle(req => {
    const { registry } = plaza(), { packages, skipped } = plaza().sources();
    return { packages: registry.search(String(req.query.q ?? ''), packages), requests: registry.requests().filter(item => item.status === 'pending'), slots: plaza().slots(registry.search('', packages)), skipped };
  }));
  app.get('/api/plaza/ui-slots', handle(() => uiSlotCards(plaza().registry.installed().flatMap(entry => {
    try { return [{ ...plaza().registry.look(entry.id).manifest, settings: entry.settings }]; } catch { return []; }
  })).map(card => ({ ...card, values: plaza().registry.entry(card.package)?.settings ?? {} }))));
  app.post('/api/plaza/packages/:id/settings', handle(req => plaza().registry.saveSettings(id(req), String(req.body?.card ?? ''), (req.body?.values ?? {}) as Record<string, unknown>, actor(req))));
  app.post('/api/plaza/requests/:id/approve', handle(async req => {
    const entry = plaza().registry.approve(id(req), actor(req));
    if (entry.kind === 'capability') await plaza().reload(entry.id);
    return entry;
  }));
  app.post('/api/plaza/requests/:id/decline', handle(req => plaza().registry.decline(id(req), actor(req), typeof req.body?.reason === 'string' ? req.body.reason : undefined)));
  app.get('/api/plaza/packages/:id/diff', handle(req => plaza().registry.diff(id(req))));
  for (const verb of ['install', 'update']) {
    app.post(`/api/plaza/packages/:id/${verb}`, handle(async req => {
      const entry = plaza().registry.install(id(req), { grant: grant(req), trust: trust(req) }, actor(req));
      if (entry.kind === 'capability') await plaza().reload(entry.id);
      return entry;
    }));
  }
  app.post('/api/plaza/packages/:id/rollback', handle(req => plaza().rollback(id(req), actor(req))));
  app.post('/api/plaza/packages/:id/trust', handle(req => plaza().registry.trust(id(req), String(req.body?.hash ?? ''), actor(req))));
  app.post('/api/plaza/packages/:id/try', handle(req => plaza().tryOut(id(req))));
  app.post('/api/plaza/packages/:id/activate', handle(req => plaza().activate(id(req), actor(req))));
  app.post('/api/plaza/packages/:id/run', handle(req => {
    if (!actor(req).person) throw new WaymarkError('ACTION_DENIED', 'An agent runs installed automations over MCP, where each run is its own call.', { reason: 'PERSON_REQUIRED' });
    return plaza().runAutomation(id(req), { dryRun: req.body?.dryRun === true });
  }));
  app.delete('/api/plaza/packages/:id', handle(req => ({ removed: plaza().registry.remove(id(req), actor(req)) })));
  app.post('/api/plaza/slots/:slot/reset', handle(req => {
    const slot = String(req.params.slot);
    if (!(CAPABILITY_SLOTS as readonly string[]).includes(slot)) throw new WaymarkError('USAGE', `No slot ${slot}.`);
    plaza().deactivate(slot as CapabilitySlot, actor(req));
    return { ok: true, slots: plaza().slots() };
  }));
}
