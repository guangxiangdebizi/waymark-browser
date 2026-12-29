import type { Express, Request } from 'express';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import type { RuntimeState } from '../browser/session/RuntimeState.js';
import { dirtyTabs } from '../browser/session/tabDirtyProbe.js';
import { runtimeStateOf } from '../browser/session/profileCookieJar.js';
import type { ChallengeBroker } from '../challenge/ChallengeBroker.js';
import { fromRoot } from '../config.js';
import { runtimeBuildInfo } from '../core/buildInfo.js';
import { instanceId } from '../core/instanceId.js';
import { openHelp, type HelpRequest } from '../core/taskPorts.js';
import type { HandoverOutcome } from '../browser/engine/handover/adopt.js';
import { DOWNLOAD_RUNS } from '../browser/session/Handover.js';
import type { AppConfig } from '../types.js';
import { cutOffCalls, lastHandover, planHandover } from './handover.js';

export interface Blocker { kind: 'busy_tabs' | 'human_help' | 'challenge' | 'schedule' | 'unsaved_input' | 'download' | 'state_unknown' | 'automation' | 'assistant' | 'bulk'; count: number; pages?: number[]; /** Where they are: a number says nothing to a person. */ urls?: string[] }

/** A program on this machine, not a web page: pages cannot send the custom header cross-origin without a preflight. */
export function isLocalProgram(req: Request): boolean {
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '') &&
    req.get('X-Waymark-Local-Settings') === '1' && !req.get('origin') && !req.get('sec-fetch-site') && !req.get('referer');
}

export interface LifecycleServices {
  config: AppConfig; runtime: BrowserRuntime; challenges: Pick<ChallengeBroker, 'list'>; help: { list(): HelpRequest[] };
  runningSchedules: () => number; quit?: () => void; windowReturns?: () => void;
  backgroundWork?: () => { automation: number; assistant: number; bulk: number };
  /** Leaves the browsers open for the next Waymark (#142); the quit follows. */
  leave?: (seconds?: number) => Promise<HandoverOutcome[]>;
}

export type RestartServices = Pick<LifecycleServices, 'runtime' | 'challenges' | 'help' | 'runningSchedules' | 'backgroundWork'>;

function runningWork({ runtime, runningSchedules, backgroundWork }: RestartServices): Blocker[] {
  const other = backgroundWork?.();
  return ([
    { kind: 'busy_tabs', count: runtime.busyCount() },
    { kind: 'schedule', count: runningSchedules() },
    { kind: 'automation', count: other?.automation ?? 0 },
    { kind: 'assistant', count: other?.assistant ?? 0 },
    { kind: 'bulk', count: other?.bulk ?? 0 }
  ] satisfies Blocker[]).filter(item => item.count > 0);
}

/**
 * Work a restart would cut off. Saved tabs, sign-ins and schedules are not work: they come back by themselves. Tabs in
 * `kept` stay open, so what a person typed or was asked to do there is not cut off either.
 */
export async function restartBlockers(
  services: RestartServices,
  kept: ReadonlySet<number> = new Set(), downloads = 0, strict = false
): Promise<Blocker[]> {
  const { runtime, challenges, help } = services;
  const state = runtimeStateOf<RuntimeState>(runtime);
  const pages = new Map([...(state?.pages ?? [])].filter(([id]) => !kept.has(id)));
  const dirty = await dirtyTabs({ pages }, strict);
  // An automatic restart cannot ask the user about unprobed tabs, including tabs hosted on other workers.
  const unknown = strict && (!state?.pages || state.shards?.summaries().length || [...state.pages].some(([id, page]) => pages.get(id) !== page));
  if (strict && state?.pageDownloads.inProgress) downloads = Math.max(1, downloads);
  const human = challenges.list().filter(job => (job.status === 'human_required' || job.status === 'human_takeover') && !kept.has(job.pageId)).length;
  return ([
    { kind: 'state_unknown', count: unknown ? 1 : 0 },
    ...runningWork(services),
    { kind: 'human_help', count: help.list().filter(item => openHelp(item) && !(item.page !== undefined && kept.has(item.page))).length },
    { kind: 'challenge', count: human },
    { kind: 'unsaved_input', count: dirty.length, pages: dirty, urls: dirty.flatMap(id => state?.pages.get(id)?.url() ?? []) },
    { kind: 'download', count: downloads }
  ] satisfies Blocker[]).filter(item => item.count > 0);
}

/**
 * Planned restarts (#131): `GET /api/restart` says what would be interrupted, `POST /api/restart/quit` closes Waymark
 * the way a person does, so cookies, the workspace and the data lock are written and released. Starting the next
 * version is the caller's job (scripts/upgrade_windows.py), which says so with `returns`: a window that is there now is
 * there again after it (#338).
 *
 * With `handover` (#142) the browsers that can be left open are, for `seconds` at most, and the next Waymark on this
 * data takes them over. The plan says per profile what would happen and why; `last` says what came of the last one.
 */
export function attachLifecycleApi(app: Express, services: LifecycleServices): void {
  const { config, runtime, quit } = services;
  const plan = (wanted: boolean, strict: boolean) => {
    const profiles = wanted ? planHandover(runtime) : [], kept = new Set(profiles.flatMap(({ pages, reason }) => reason ? [] : pages));
    return { profiles, blockers: () => restartBlockers(services, strict ? undefined : kept, profiles.filter(({ reason }) => reason === DOWNLOAD_RUNS).length, strict) };
  };
  app.get('/api/restart', async (req, res) => {
    if (!isLocalProgram(req)) { res.status(403).json({ error: 'Local programs only' }); return; }
    const strict = req.query.strict === '1';
    const { profiles, blockers } = plan(Boolean(services.leave), strict), handover = await blockers(), last = lastHandover(runtime);
    const found = strict ? handover : await restartBlockers(services);
    const userDataDir = fromRoot(config.browser.userDataDir);
    res.set('Cache-Control', 'no-store').json({ ok: true, ready: !found.length, canQuit: Boolean(quit), blockers: found, instance: instanceId(userDataDir), userDataDir,
      ...(strict ? { strict: true } : {}),
      ...(services.leave ? { handover: { profiles, blockers: handover, ...(last ? { last } : {}) } } : {}) });
  });
  app.post('/api/restart/quit', async (req, res) => {
    if (!isLocalProgram(req)) { res.status(403).json({ error: 'Local programs only' }); return; }
    if (!quit) { res.status(501).json({ error: 'This Waymark cannot close itself' }); return; }
    const strict = req.body?.strict === true;
    if (strict && (req.body.expectedPid !== process.pid || req.body.expectedStartedAt !== runtimeBuildInfo().startedAt)) {
      res.status(409).json({ ok: false, error: 'Instance changed' }); return;
    }
    const force = !strict && req.body?.force === true, leave = req.body?.handover === true ? services.leave : undefined;
    const found = force ? [] : await plan(Boolean(leave), strict).blockers();
    // Asked again without awaiting: work may have started during the check above. Pausing interrupts what runs, so it
    // comes last, and from here to the quit no call can start anything.
    if (!force && !found.length) found.push(...runningWork(services));
    if (found.length) { res.status(409).json({ ok: false, error: 'Work in progress', blockers: found }); return; }
    // A step cut off here is not repeated by anyone: its caller hears whether it may have taken effect.
    if (leave) cutOffCalls(runtime);
    runtime.setPaused(true);
    runtime.audit.record({ action: 'app.quit_requested', status: 'info', detail: { force, ...(leave ? { handover: true } : {}) } });
    if (req.body?.returns === true) services.windowReturns?.();
    // The browsers go to their keepers before the answer, so it says what was really left open.
    const handover = await leave?.(Number(req.body?.seconds) || undefined).catch((error: unknown) => { console.error('Waymark could not leave its browsers open:', error); return []; });
    res.once('finish', () => setImmediate(quit));
    res.json({ ok: true, pid: process.pid, ...(handover ? { handover } : {}) });
  });
}
