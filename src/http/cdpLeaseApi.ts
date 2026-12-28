import { randomUUID } from 'node:crypto';
import type { Express, Request, Response } from 'express';
import { agentLabel, runAs, type Actor, type IdentityRegistry } from '../audit/Actor.js';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { LEASE_MS, leasesOf, MAX_LEASE_MS } from '../browser/session/CdpLeases.js';
import { runtimeStateOf } from '../browser/session/profileCookieJar.js';
import type { RuntimeState } from '../browser/session/RuntimeState.js';
import { assertAccess, currentAccess, currentPrincipal } from '../core/auth/access.js';
import { errorPayload, usage, WaymarkError } from '../errors.js';
import { leaseStepLabels } from '../tasks/stepLabels.js';
import { identifyTaskClient, type TaskStore } from '../tasks/TaskStore.js';
import { isLocalProgram } from './lifecycleApi.js';

/** What the person reads as the task's name until the program gives one. */
const TASK_NAME = 'External program (DevTools)';

interface Parts { runtime: BrowserRuntime; tasks: TaskStore; identities: IdentityRegistry }

function lifetime(body: { ttlSeconds?: unknown } | undefined): number {
  const seconds = body?.ttlSeconds ?? LEASE_MS / 1000;
  if (typeof seconds !== 'number' || !(seconds >= 1 && seconds <= MAX_LEASE_MS / 1000)) throw usage(`ttlSeconds is a number from 1 to ${MAX_LEASE_MS / 1000}. Nothing was opened.`, { ttlSeconds: 3600 });
  return seconds * 1000;
}

const failed = (res: Response, error: unknown): void => {
  const status = !(error instanceof WaymarkError) ? 500 : typeof error.data.status === 'number' ? error.data.status : error.data.until ? 409 : 400;
  res.status(status).json(errorPayload(error));
};

/**
 * Another program's DevTools connection to a profile (#106). `POST /api/profiles/:name/cdp-lease` opens a port for one
 * client and a task the person sees; the lease ends with that task, with its time, when the program is gone, or with
 * `DELETE /api/cdp-lease/:id`.
 */
export function attachCdpLeaseApi(app: Express, { runtime, tasks, identities }: Parts): { close(): Promise<void> } {
  const taskOf = new Map<string, { taskId: string; tokenId?: string }>();
  const leases = () => { const state = runtimeStateOf<RuntimeState>(runtime); return state?.audit && leasesOf(state); };
  // Before the task's tabs are tidied away, so that nobody drives a tab that closes.
  tasks.prependListener('finished', task => { for (const [id, held] of taskOf) if (held.taskId === task.id) leases()?.end(id, 'task_ended'); });

  const give = async (req: Request, profile: string) => {
    assertAccess({ scope: 'evaluate', profile });
    const ttlMs = lifetime(req.body), service = leases();
    if (!service) throw new WaymarkError('UNSUPPORTED', 'This instance has no browsers of its own to lease.');
    await runtime.launch();
    service.assertFree(profile);
    const id = randomUUID(), caller = identities.resolve({ headers: req.headers as Record<string, string>, url: new URL(req.originalUrl, 'http://local') });
    const task = tasks.connect(`cdp:${id}`, { ...identifyTaskClient({ name: caller.agent }), label: agentLabel(caller.agent) });
    tasks.rename(task.id, typeof req.body?.task === 'string' && req.body.task.trim() ? req.body.task.trim().slice(0, 80) : TASK_NAME);
    task.profile = profile;
    taskOf.set(id, { taskId: task.id, tokenId: currentPrincipal()?.tokenId });
    const actor: Actor & { taskId: string } = { ...caller, session: `cdp:${id.slice(0, 8)}`, sessionSource: 'declared', transport: 'http-api', taskId: task.id };
    let resting: (() => void) | undefined;
    try {
      const { lease, endpoint } = await service.grant({
        id, profile, actor, access: currentAccess(), ttlMs,
        open: () => runAs(actor, () => runtime.tabs('new', undefined, 'about:blank', { profile })),
        step: (action, page, refused) => tasks.record(task.id, leaseStepLabels[action] ?? action, { page, profile, failed: refused, chars: 0 }),
        // A connected program is at work, however long it thinks between two steps.
        present: here => { resting?.(); resting = here ? tasks.beginCall(task.id) : undefined; },
        ended: why => { resting?.(); taskOf.delete(id); tasks.finish(task.id, why === 'surface_gone' ? 'failed' : 'done', why === 'restart' ? false : undefined); }
      });
      const version = await (await fetch(`${endpoint}/json/version`)).json() as { webSocketDebuggerUrl: string };
      return { id, profile, cdpUrl: endpoint, webSocketDebuggerUrl: version.webSocketDebuggerUrl, taskId: task.id, inputs: lease.inputs, since: lease.since, until: lease.until, yieldsTo: lease.yieldsTo };
    } catch (error) { taskOf.delete(id); tasks.finish(task.id, 'failed'); throw error; }
  };

  app.post('/api/profiles/:name/cdp-lease', async (req, res) => {
    if (!isLocalProgram(req)) { res.status(403).json({ error: 'Local programs only' }); return; }
    try { res.status(201).json(await give(req, req.params.name)); } catch (error) { failed(res, error); }
  });
  app.delete('/api/cdp-lease/:id', async (req, res) => {
    if (!isLocalProgram(req)) { res.status(403).json({ error: 'Local programs only' }); return; }
    const held = taskOf.get(req.params.id), principal = currentPrincipal(), service = leases();
    // Its time, its task or its browser may have ended it before; either way the caller has what it asked for.
    const mine = held && (principal?.kind !== 'token' || principal.tokenId === held.tokenId);
    const ended = Boolean(mine && service?.end(req.params.id, 'returned'));
    await service?.closed();
    res.json({ id: req.params.id, ended });
  });
  return { close: async () => { await leases()?.endAll('restart'); } };
}
