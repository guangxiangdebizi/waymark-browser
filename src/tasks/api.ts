import type { Express, Response } from 'express';
import { unlink } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AppConfig } from '../types.js';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import type { ServerHooks } from '../core/ports.js';
import { activeTask, type Task, type TaskStore } from './TaskStore.js';
import { openHelp, type HelpRequest, type HumanHelp } from './HumanHelp.js';
import { attachHostLogin } from './hostLogin.js';
import { clientDirectory, clientMatches, configuredClients, connectClient } from './clients.js';
import { withToolProfile } from './clientAddress.js';
import { describeTab, type TaskTab } from './tabs.js';
import { installSkills, skillLength } from './skillInstall.js';
import { skillFields, type SkillStore } from './skills.js';
import type { AuditEvent, AuditLog } from '../audit/AuditLog.js';
import { listLedgerSegments } from '../audit/AuditWriter.js';
import { eachInTurn, inventory } from '../core/files.js';
import { LastCount } from '../core/lastCount.js';
import { savedTokensInWindow } from '../insights/Insights.js';
import { buildTaskSteps } from './stepFormat.js';
import { createSseHub, type SseHub } from './sseHub.js';
import { WaymarkError } from '../errors.js';

const helpFields = z.object({ kind: z.enum(['login', 'captcha', 'approval', 'other']), reason: z.string().trim().min(1).max(1000) });
const helpInput = helpFields.extend({ taskId: z.string(), page: z.number().int().positive().optional() });
const error = (res: Response, status: number, message: string) => res.status(status).json({ error: message });

function attachSkillApi(app: Express, tasks: TaskStore, skills: SkillStore, audit: AuditLog) {
  app.get('/api/skills', (_req, res) => res.json(skills.list()));
  app.get('/api/skills/:name', (req, res) => {
    const skill = skills.get(req.params.name);
    if (!skill) return error(res, 404, 'Unknown skill');
    res.json(skill);
  });
  app.post('/api/tasks/:id/skill', async (req, res) => {
    const task = tasks.get(req.params.id);
    if (!task) return error(res, 404, 'Unknown task');
    const input = skillFields.safeParse({ name: `task-${task.id}`, description: task.name, ...req.body });
    if (!input.success) return error(res, 400, input.error.issues[0].message);
    try {
      const skill = await skills.save(task, input.data);
      audit.record({ action: 'save_skill', status: 'success', detail: { name: skill.name, fromTask: task.id } });
      res.status(201).json(skill);
    } catch (failure) {
      if (!(failure instanceof WaymarkError)) throw failure;
      return error(res, skills.get(input.data.name) ? 409 : 400, failure.message);
    }
  });
}

function taskSecondsSaved(task: Task): number {
  if (task.stats.secondsSaved > 0) return task.stats.secondsSaved;
  return task.stats.actions > 0 ? Math.max(0, (task.stats.actions - task.stats.failed) * 8) : 0;
}

function countTabsByTask(runtime: BrowserRuntime): Map<string, number> {
  const counts = new Map<string, number>();
  for (const tab of runtime.tabOwnership.values()) {
    if (tab.taskId) counts.set(tab.taskId, (counts.get(tab.taskId) ?? 0) + 1);
  }
  return counts;
}

function decorateTaskSnapshot(task: Task, runtime: BrowserRuntime, timeline?: AuditEvent[], tabCounts?: Map<string, number>) {
  const thumbnails = task.thumbnails.length
    ? task.thumbnails
    : timeline
      ? [...new Set(timeline.filter(event => event.screenshot).map(event => event.screenshot!))].slice(-20)
      : [...new Set(runtime.audit.list(500, event => event.actor?.taskId === task.id && Boolean(event.screenshot)).reverse().map(event => event.screenshot!))].slice(-20);
  const secondsSaved = taskSecondsSaved(task);
  const stats = secondsSaved !== task.stats.secondsSaved ? { ...task.stats, secondsSaved } : task.stats;
  const tabs = tabCounts ? (tabCounts.get(task.id) ?? 0) : [...runtime.tabOwnership.values()].filter(tab => tab.taskId === task.id).length;
  return { ...task, stats, thumbnails, tabs, tabStates: runtime.tabStates?.(task.id) };
}

/** The running token-saving estimate: seeded from 30 days of ledger, then grown by what was recorded since. */
interface SavedTokens { value: number; seededAt: number; checkedAt: number; upTo: string; inFlight?: Promise<number> }

const SAVED_TOKENS_TTL_MS = 30_000;
const SAVED_TOKENS_RESEED_MS = 24 * 3600_000;
/** A first summary does not wait longer than this for the ledger; the estimate appears on a later poll. */
const SAVED_TOKENS_WAIT_MS = 400;

async function refreshSavedTokens(config: AppConfig, runtime: BrowserRuntime, saved: SavedTokens): Promise<number> {
  const now = Date.now(), upTo = new Date(now).toISOString();
  const seed = now - saved.seededAt > SAVED_TOKENS_RESEED_MS;
  const since = seed ? new Date(now - 30 * 86400_000).toISOString() : saved.upTo;
  const found = await savedTokensInWindow(runtime.audit, since, upTo, config.insights);
  saved.value = seed ? found : saved.value + found;
  if (seed) saved.seededAt = now;
  saved.upTo = upTo;
  return saved.value;
}

async function readSavedTokens(config: AppConfig, runtime: BrowserRuntime, saved: SavedTokens): Promise<number> {
  if (!saved.inFlight && Date.now() - saved.checkedAt >= SAVED_TOKENS_TTL_MS) {
    saved.inFlight = refreshSavedTokens(config, runtime, saved).catch(() => saved.value).finally(() => { saved.checkedAt = Date.now(); saved.inFlight = undefined; });
  }
  if (!saved.inFlight || saved.seededAt) return saved.value;
  return await Promise.race([saved.inFlight, new Promise<number>(done => { setTimeout(() => done(saved.value), SAVED_TOKENS_WAIT_MS).unref(); })]);
}

async function buildSummaryPayload(
  config: AppConfig,
  tasks: TaskStore,
  help: HumanHelp,
  runtime: BrowserRuntime,
  mcp: string,
  saved: SavedTokens
) {
  const rawAll = tasks.ordered();
  const tabCounts = countTabsByTask(runtime);
  const now = new Date();
  const hour = now.getHours();
  const period = hour < 5 ? 'night' : hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening';
  const active = rawAll.filter(activeTask).map(task => decorateTaskSnapshot(task, runtime, undefined, tabCounts));
  const recent = rawAll.slice(0, 5).map(task => decorateTaskSnapshot(task, runtime, undefined, tabCounts));
  const savedSeconds = rawAll.reduce((total, task) => total + taskSecondsSaved(task), 0);
  const savedTokens = await readSavedTokens(config, runtime, saved);
  const connectedMap = new Map(active.map(task => [task.client.kind + ':' + task.client.label, task.client]));
  for (const client of configuredClients(mcp, config.access?.mode === 'token')) {
    connectedMap.set(client.kind + ':' + client.label, { kind: client.kind as Task['client']['kind'], label: client.label });
  }
  const dayAgo = Date.now() - 24 * 3600_000;
  const recentCli = rawAll.find(task => task.client.kind === 'cli' && Date.parse(task.lastActivityAt) >= dayAgo);
  if (recentCli) connectedMap.set(recentCli.client.kind + ':' + recentCli.client.label, recentCli.client);
  let working = 0;
  for (const task of rawAll) if (task.status === 'working') working++;
  return {
    now: now.toISOString(), period, timePeriod: period,
    working,
    savedSeconds, secondsSaved: savedSeconds, savedTokens, degraded: runtime.isDegraded(),
    happeningNow: active,
    needsLook: help.list().filter(openHelp).map(item => {
      const task = tasks.get(item.taskId);
      return { ...item, taskName: task?.name ?? 'Waymark', client: task?.client ?? { kind: 'unknown', label: 'Waymark' }, pageId: item.page, resolvedAt: item.endedAt };
    }),
    recent,
    connected: [...connectedMap.values()]
  };
}

function attachHelpAndStorageRoutes(
  app: Express,
  config: AppConfig,
  tasks: TaskStore,
  help: HumanHelp,
  runtime: BrowserRuntime,
  hooks: ServerHooks,
  decorateHelp: (item: HelpRequest) => unknown
) {
  const taskRoot = resolve(config.taskDirectory ?? join(dirname(runtime.audit.root), 'tasks'));
  if (hooks.humanHelp && process.env.WAYMARK_INPROCESS === '1') attachHostLogin(app, tasks, help, runtime);
  app.get('/api/human-help', (_req, res) => res.json(help.list().filter(openHelp).map(decorateHelp)));
  app.post('/api/human-help', async (req, res) => {
    if (req.body?.test === true) {
      const input = helpFields.safeParse(req.body);
      if (!input.success) return error(res, 400, 'Expected kind and reason.');
      const createdAt = new Date().toISOString();
      const notified = hooks.notification?.('Waymark', input.data.reason, hooks.focusWindow) ?? false;
      if (!notified) return error(res, 409, 'No desktop notification is available.');
      res.status(201).json({ id: randomUUID(), ...input.data, status: 'resolved', test: true, createdAt, resolvedAt: new Date().toISOString() });
      return;
    }
    if (!hooks.humanHelp) return error(res, 409, 'Server mode has no takeover window.');
    const result = helpInput.safeParse(req.body);
    if (!result.success) return error(res, 400, 'Expected taskId, kind, reason and an optional numeric page.');
    const { taskId, ...item } = result.data;
    const task = tasks.get(taskId);
    if (!task) return error(res, 404, 'Unknown task');
    if (!activeTask(task)) return error(res, 409, 'Task is no longer active');
    if (item.page !== undefined) await runtime.getPage(item.page);
    res.status(201).json(decorateHelp(help.request(taskId, item)));
  });
  app.post('/api/human-help/:id/claim', (req, res) => {
    const item = help.claim(req.params.id);
    if (!item) return error(res, 404, 'Unknown help request');
    res.json(decorateHelp(item));
  });
  for (const [route, status] of [['resolve', 'resolved'], ['cancel', 'cancelled']] as const) {
    app.post(`/api/human-help/:id/${route}`, (req, res) => {
      if (help.hostLogin(req.params.id)) return error(res, 403, 'Use the native Waymark panel or the originating chat.');
      const note = typeof req.body?.note === 'string' ? req.body.note.slice(0, 1000) : undefined;
      const item = help.finish(req.params.id, status, note);
      if (!item) return error(res, 404, 'Unknown help request');
      res.json(decorateHelp(item));
    });
  }
  const storage = async () => {
    const total = async (...paths: string[]) => (await Promise.all(paths.map(inventory))).flat().reduce((sum, item) => sum + item.bytes, 0);
    const root = runtime.audit.root;
    const taskFiles = await inventory(taskRoot), isResult = ({ path }: { path: string }) => /^schedules-[^\\/]*-files[\\/]/.test(relative(taskRoot, path));
    const bytesOf = (files: Array<{ bytes: number }>) => files.reduce((sum, item) => sum + item.bytes, 0);
    const results = bytesOf(taskFiles.filter(isResult)), tasksBytes = bytesOf(taskFiles) - results;
    const [screenshots, recordings, ledger, answers] = await Promise.all([
      total(join(root, 'screens')), total(join(root, 'recordings')), total(...listLedgerSegments(root), join(root, 'snapshots')), total(join(dirname(root), 'collected', 'raw'))
    ]), audit = ledger + tasksBytes, all = screenshots + recordings + audit + results + answers;
    return { screenshots, screenshotsBytes: screenshots, recordings, recordingsBytes: recordings, audit, auditBytes: audit, resultsBytes: results, answersBytes: answers,
      total: all, totalBytes: all, historyDays: runtime.taskSettings.historyDays };
  };
  const space = new LastCount(storage);
  app.get('/api/storage', (_req, res) => { const { found, ...count } = space.ask(); res.json({ ...found, ...count }); });
  app.post('/api/storage/cleanup', async (req, res) => {
    const days = req.body?.olderThanDays ?? req.body?.days ?? runtime.taskSettings.historyDays;
    if (!Number.isInteger(days) || days < 0 || days > 3650) return error(res, 400, 'days must be an integer from 0 to 3650');
    const dryRun = req.body?.dryRun === true;
    if (!days) return res.json({ ok: true, dryRun, audit: null, recordingsRemoved: 0, freedBytes: 0 });
    const before = dryRun ? 0 : (await storage()).totalBytes;
    const audit = await runtime.audit.prune(days, dryRun);
    const expired = (await inventory(join(runtime.audit.root, 'recordings'))).filter(file => file.modifiedAt < Date.parse(audit.cutoff));
    if (!dryRun) await eachInTurn(expired, file => unlink(file.path).catch(() => undefined));
    const withTabs = new Set([...runtime.tabOwnership.values()].flatMap(tab => tab.taskId ? [tab.taskId] : []));
    const tasksRemoved = dryRun ? 0 : await tasks.prune(audit.cutoff, withTabs);
    res.json({ ok: true, dryRun, audit, recordingsRemoved: expired.length, tasksRemoved, freedBytes: dryRun ? 0 : Math.max(0, before - (await space.now()).totalBytes) });
  });
}

function attachTaskRoutes(
  app: Express,
  services: {
    config: AppConfig;
    tasks: TaskStore;
    runtime: BrowserRuntime;
    hooks: ServerHooks;
    cleanup(id: string): Promise<number[]> | undefined;
    decorateTask(task: Task, timeline?: AuditEvent[], tabCounts?: Map<string, number>): unknown;
  }
) {
  const { config, tasks, runtime, hooks, cleanup, decorateTask } = services;
  app.get('/api/tasks', (req, res) => {
    const { status, client, q, before, limit, needsLook, profile } = req.query;
    const query = typeof q === 'string' ? q.toLowerCase() : '';
    const count = Math.max(1, Math.min(500, Math.trunc(Number(limit) || 50)));
    const allowed = typeof status === 'string' ? new Set(status.split(',').map(item => item.trim())) : undefined;
    const [beforeAt, beforeId] = typeof before === 'string' ? before.split('|') : [];
    const matches = tasks.ordered().filter(task => (!allowed || allowed.has(task.status)) && (!client || typeof client === 'string' && clientMatches(task.client, client)) && (!profile || task.profile === profile) &&
      (needsLook !== 'true' || !!task.needsLook) && (!beforeAt || task.startedAt < beforeAt || task.startedAt === beforeAt && !!beforeId && task.id < beforeId) &&
      (!query || [task.name, task.client.label, ...task.sites].some(field => field.toLowerCase().includes(query))));
    const last = matches[count - 1];
    const nextBefore = matches.length <= count ? null : last.startedAt === matches[count].startedAt ? last.startedAt + '|' + last.id : last.startedAt;
    const tabCounts = countTabsByTask(runtime);
    res.json({ tasks: matches.slice(0, count).map(task => decorateTask(task, undefined, tabCounts)), nextBefore });
  });
  app.get('/api/tasks/:id', async (req, res) => {
    const task = tasks.get(req.params.id);
    if (!task) return error(res, 404, 'Unknown task');
    const pinned = await runtime.taskTabs(task.id, undefined, true, { cachedTitles: true });
    const timeline = await runtime.audit.read(task.startedAt, event => event.actor?.taskId === task.id &&
      !event.action.startsWith('idle.') && event.action !== 'trace.screenshot' && event.action !== 'history.visit');
    const live = new Set(pinned.mine.map(tab => tab.id));
    const historical = new Map<string, TaskTab & { closed: true; run?: string }>();
    for (const step of timeline) {
      if (step.pageId === undefined || step.run === runtime.audit.run && live.has(step.pageId)) continue;
      const key = `${step.run ?? ''}:${step.pageId}`;
      const archived = historical.get(key);
      const place = step.after ?? step.before;
      if (archived) {
        if (place) Object.assign(archived, place);
      } else if (place && ['tabs.new', 'navigate', 'read', 'snapshot', 'evaluate'].includes(step.action)) {
        const tab = describeTab({ id: step.pageId, ...place, active: false, profile: step.profile },
          { taskId: task.id, groupId: task.groupId, lastUsed: Date.parse(step.timestamp) }, tasks);
        historical.set(key, { ...tab, closed: true, run: step.run });
      }
    }
    res.json({
      task: decorateTask(task, timeline), timeline,
      steps: buildTaskSteps(timeline),
      tabs: [...pinned.mine.map(tab => ({ ...tab, pageId: tab.id, open: true, state: runtime.tabState?.(tab.id) })),
        ...[...historical.values()].map(tab => ({ ...tab, pageId: tab.id, open: false }))]
    });
  });
  app.post('/api/tasks/:id/stop', async (req, res) => {
    if (req.body?.closeTabs !== undefined && typeof req.body.closeTabs !== 'boolean') return error(res, 400, 'closeTabs must be boolean');
    const task = tasks.finish(req.params.id, 'stopped', req.body?.closeTabs);
    if (!task) return error(res, 404, 'Unknown task');
    const closed = await cleanup(task.id) ?? [];
    res.json({ ok: true, task, closed });
  });
  app.post('/api/tasks/:id/watch', async (req, res) => {
    if (!tasks.get(req.params.id)) return error(res, 404, 'Unknown task');
    // A person elsewhere, on a phone, only asks which page it is: nothing moves on this computer's screen (#230).
    if (req.body?.show === false) { res.json({ ok: true, page: await runtime.watchTask(req.params.id, undefined, false) ?? null, window: false }); return; }
    const page = await runtime.watchTask(req.params.id);
    hooks.focusWindow?.();
    res.json({ ok: true, page: page ?? null, window: Boolean(hooks.focusWindow) || !config.browser.headless });
  });
  app.post('/api/tasks/:id/takeover', (req, res) => {
    if (typeof req.body?.held !== 'boolean') return error(res, 400, 'held must be boolean');
    if (!runtime.setTaskTakeover(req.params.id, req.body.held)) return error(res, 404, 'Unknown task');
    res.json({ ok: true, held: req.body.held });
  });
}

export function attachTaskApi(app: Express, services: { config: AppConfig; tasks: TaskStore; help: HumanHelp; runtime: BrowserRuntime; hooks: ServerHooks; skills: SkillStore; cleanup(id: string): Promise<number[]> | undefined }): SseHub {
  const { config, tasks, help, runtime, hooks, skills, cleanup } = services;
  // What the console shows, copies and writes for a new client. Clients registered with the bare address keep every tool.
  const mcp = withToolProfile(`http://${config.server.host}:${config.server.port}/mcp`);
  const saved: SavedTokens = { value: 0, seededAt: 0, checkedAt: 0, upTo: '' };
  const decorateTask = (task: Task, timeline?: AuditEvent[], tabCounts?: Map<string, number>) => decorateTaskSnapshot(task, runtime, timeline, tabCounts);
  const decorateHelp = (item: HelpRequest) => {
    const task = tasks.get(item.taskId);
    return {
      ...item, taskName: task?.name ?? 'Waymark', client: task?.client ?? { kind: 'unknown', label: 'Waymark' },
      pageId: item.page, resolvedAt: item.endedAt,
      ...(item.page !== undefined ? { ...runtime.pageLocation(item.page), tabId: hooks.tabOfPage?.(item.page) ?? runtime.shellTabOf(item.page) } : {})
    };
  };
  const sse = createSseHub(hooks);
  tasks.on('task', task => { sse.emitLazy('task', () => decorateTask(task)); sse.emitSummary(); });
  tasks.on('removed', id => { sse.emit('task-removed', { id }); sse.emitSummary(); });
  const statusData = () => ({ paused: runtime.isPaused(), degraded: runtime.isDegraded(), busy: runtime.busyCount() });
  runtime.onStatus = () => sse.emitLazy('status', statusData);
  const onTab = runtime.onTaskTabChange;
  runtime.onTaskTabChange = (tabId, action, targetId) => {
    onTab?.(tabId, action, targetId);
    sse.emit('tab', { tabId, action, ...runtime.tabOwnership.get(tabId) });
    sse.emitSummary();
  };
  help.on('change', request => {
    const item = decorateHelp(request);
    sse.emit('help', item);
    sse.emit('human-help', item);
    hooks.humanHelp?.(request, request.page);
    if (request.status !== 'pending') return;
    const focus = () => {
      hooks.focusWindow?.();
      void runtime.watchTask(request.taskId, request.page).catch(() => undefined);
    };
    if (runtime.taskSettings.notifyWhenStuck) hooks.notification?.(item.taskName, request.reason, focus, request.page, request.id);
  });

  attachTaskRoutes(app, { config, tasks, runtime, hooks, cleanup, decorateTask });
  app.get('/api/summary', async (_req, res) => {
    const summary = await buildSummaryPayload(config, tasks, help, runtime, mcp, saved);
    res.json({ ...summary, needsLook: help.list().filter(openHelp).map(decorateHelp) });
  });
  const needsToken = () => config.access?.mode === 'token';
  app.get('/api/clients', (_req, res) => res.json(clientDirectory(tasks, mcp, needsToken())));
  app.post('/api/clients/:kind/connect', (req, res) => {
    try {
      const result = connectClient(req.params.kind, mcp, undefined, needsToken(), req.body?.move === true);
      const message = result.changed ? `Configured Waymark in ${result.path}.` + (result.backup ? ` Backup: ${result.backup}` : '')
        : result.elsewhere ? `${result.path} registers the Waymark at ${result.elsewhere}. Nothing was changed; send {"move": true} to register this one instead.` : `Waymark is already configured in ${result.path}.`;
      res.json({ ...result, message });
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      res.status(400).json({ ok: false, message, error: message });
    }
  });
  app.get('/api/clients/install-skills', (_req, res) => {
    try { res.json(skillLength()); } catch { error(res, 500, 'The bundled skill is missing from this installation.'); }
  });
  app.post('/api/clients/install-skills', (req, res) => {
    const words: unknown = req.body?.words;
    if (words !== undefined && words !== 'all' && !(Number.isSafeInteger(words) && (words as number) >= 0)) { error(res, 400, 'words is a number of words, or "all" for no limit.'); return; }
    try {
      const placed = installSkills(undefined, undefined, words as number | 'all' | undefined);
      runtime.audit.record({ action: 'skills.install', status: 'info', detail: { clients: placed.map(({ client, status }) => `${client}:${status}`) } });
      res.json({ ok: placed.every(({ status }) => status !== 'failed'), clients: placed });
    } catch { error(res, 500, 'The bundled skill is missing from this installation. Nothing was changed.'); }
  });
  attachSkillApi(app, tasks, skills, runtime.audit);
  attachHelpAndStorageRoutes(app, config, tasks, help, runtime, hooks, decorateHelp);
  sse.attachRoute(app, statusData);
  return sse;
}
