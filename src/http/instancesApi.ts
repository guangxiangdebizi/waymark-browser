import type { Express, Request } from 'express';
import { LOCAL_UI_ACTOR } from '../audit/Actor.js';
import type { AuditLog } from '../audit/AuditLog.js';
import { runtimeBuildInfo } from '../core/buildInfo.js';
import { installedPorts, instanceNames, instancePorts, nameInstance, NAME_LENGTH, openInstance, stateOf, type InstanceCounts, type InstanceRow } from '../core/instances.js';
import { activeTask, openHelp, type HelpRequest, type Task } from '../core/taskPorts.js';

interface Counted {
  tasks: { active(): Task[] };
  help: { list(): HelpRequest[] };
  plans(): Array<{ enabled: boolean; seen?: boolean; waits?: boolean; last?: { status?: string; code?: string } }>;
  requests(): Array<{ status: string }>;
}

/** Added by the desktop to what its own pages ask (app/accessHooks.ts). */
const inWindow = (req: Request): boolean => req.get('x-waymark-window') === '1';

/** The number at Home in the console (app/shell/console-home.js) and what is under way, as numbers. */
export function countsOf({ tasks, help, plans, requests }: Counted): InstanceCounts {
  const wrong = plans().filter(({ enabled, seen, waits, last }) => waits || enabled && !seen && ['failed', 'interrupted'].includes(last?.status ?? '') && !['STOPPED', 'GATED'].includes(last?.code ?? ''));
  return { waiting: help.list().filter(openHelp).length + wrong.length + requests().filter(({ status }) => status === 'pending').length, running: tasks.active().filter(activeTask).length };
}

/**
 * The instances of this computer (#242):
 *   GET  /api/instances              each with its name, state, release and how much waits and runs; looking starts nothing.
 *                                    One that was only started by `waymark start` is in it for as long as it runs
 *   GET  /api/instances/counts       the two numbers of this one, for the others
 *   POST /api/instances/:port        {name}, empty to take it away
 *   POST /api/instances/:port/open   {section?} the window of this computer shows that one, which is started if need be (#338)
 *
 * `window` in the list: whoever asks is in that window. Only from there another one is opened: somebody at a phone would
 * not see it come, and for them its console opens in the same place as ever. A window that is away gets no list (`away`):
 * its console goes on asking, and nobody reads the answer.
 */
export function attachInstancesApi(app: Express, { audit, port, counted, home, shown }: { audit: AuditLog; port: (req: Request) => number; counted: Counted; home?: string; shown?: () => boolean }): void {
  const own = (): InstanceCounts => { try { return countsOf(counted); } catch { return { waiting: 0, running: 0 }; } };
  /** One that was started for a test or a trial is not among the instances of this computer: it sees itself, and asks nobody. */
  const known = (self: number) => { const ports = instancePorts(home); return ports.includes(self) ? ports : [self]; };
  app.get('/api/instances/counts', (_req, res) => { res.set('Cache-Control', 'no-store').json(own()); });
  app.get('/api/instances', async (req, res) => {
    if (inWindow(req) && shown?.() === false) { res.set('Cache-Control', 'no-store').json({ away: true }); return; }
    const self = port(req), names = instanceNames(home), installed = installedPorts(home);
    const items: InstanceRow[] = await Promise.all(known(self).map(async at => ({
      port: at, ...(names[at] ? { name: names[at] } : {}),
      ...(at === self ? { self: true as const, state: 'running' as const, version: runtimeBuildInfo().version, ...own() } : await stateOf(at, home))
    })));
    res.set('Cache-Control', 'no-store').json({ items: items.filter(({ port: at, state }) => state !== 'stopped' || installed.has(at)), ...(inWindow(req) ? { window: true } : {}) });
  });
  app.post('/api/instances/:port', (req, res) => {
    const at = Number(req.params.port), name = (req.body as { name?: unknown } | undefined)?.name;
    if (!known(port(req)).includes(at)) { res.status(404).json({ error: `No Waymark of this computer is known at port ${at}.` }); return; }
    if (typeof name !== 'string' || name.length > NAME_LENGTH * 4) { res.status(400).json({ error: `Expected {"name": "…"}, at most ${NAME_LENGTH} characters.` }); return; }
    const names = nameInstance(at, name, home);
    audit.record({ actor: LOCAL_UI_ACTOR, action: 'settings.instance', status: 'success', detail: { port: at, name: names[at] ?? '' } });
    res.json({ port: at, name: names[at] ?? '' });
  });
  app.post('/api/instances/:port/open', async (req, res) => {
    const at = Number(req.params.port), section = (req.body as { section?: unknown } | undefined)?.section;
    if (!inWindow(req)) { res.status(403).json({ error: 'Only the window of Waymark can show another one.' }); return; }
    if (!known(port(req)).includes(at)) { res.status(404).json({ error: `No Waymark of this computer is known at port ${at}.` }); return; }
    const opened = await openInstance(at, typeof section === 'string' ? section : undefined, home);
    audit.record({ actor: LOCAL_UI_ACTOR, action: 'window.instance', status: opened === 'missing' || opened === 'silent' ? 'warning' : 'success', detail: { port: at, opened } });
    res.json({ port: at, opened });
  });
}
