import type { Express, Response } from 'express';
import { lstatSync, readdirSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AppConfig } from '../types.js';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import type { ServerHooks } from '../server.js';
import { activeTask, type Task, type TaskStore } from './TaskStore.js';
import { openHelp, type HelpRequest, type HumanHelp } from './HumanHelp.js';
import { clients, connectClient } from './clients.js';
import { describeTab, type TaskTab } from './tabs.js';
import { skillFields, type SkillStore } from './skills.js';
import type { AuditEvent, AuditLog } from '../audit/AuditLog.js';
import { neoStepLabels } from './stepLabels.js';
import { WaymarkError } from '../errors.js';

const helpFields = z.object({ kind: z.enum(['login', 'captcha', 'approval', 'other']), reason: z.string().trim().min(1).max(1000) });
const helpInput = helpFields.extend({ taskId: z.string(), page: z.number().int().positive().optional() });
const error = (res: Response, status: number, message: string) => res.status(status).json({ error: message });

const verbs: Record<string, string> = {
  ...neoStepLabels,
  'agent.connected': 'Connected the AI client', 'session.named': 'Named the task', 'tabs.new': 'Opened a tab',
  'tabs.close': 'Closed a tab', 'tabs.active': 'Switched tabs', 'tabs.cross_task': 'Accessed a tab owned by another task',
  navigate: 'Opened the page', read: 'Read the page', snapshot: 'Inspected the page', screenshot: 'Captured a screenshot',
  click: 'Clicked', fill: 'Filled a field', type: 'Typed into a field', select: 'Selected an option',
  press: 'Pressed a key', scroll: 'Scrolled', hover: 'Hovered', drag: 'Dragged',
  request_human_help: 'Requested human help', await_human_help: 'Waited for human help'
};
function describeStep(event: AuditEvent) {
  const place = event.after ?? event.before;
  const action = event.action === 'mcp.call' ? event.actor?.tool ?? event.action : event.action;
  const verb = verbs[action] ?? action.replace(/[._]/g, ' ');
  return {
    id: event.id, at: event.timestamp, action,
    text: place?.title ? verb + ': ' + place.title : verb,
    status: event.status === 'debug' || event.status === 'warning' ? 'info' : event.status,
    pageId: event.pageId, url: place?.url, screenshot: event.screenshot, error: event.error, durationMs: event.durationMs
  };
}

function inventory(path: string): Array<{ path: string; bytes: number; modifiedAt: number }> {
  try {
    const stats = lstatSync(path);
    if (stats.isSymbolicLink()) return [];
    if (stats.isDirectory()) return readdirSync(path).flatMap(name => inventory(join(path, name)));
    return stats.isFile() ? [{ path, bytes: stats.size, modifiedAt: stats.mtimeMs }] : [];
  } catch { return []; }
}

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

export function attachTaskApi(app: Express, services: { config: AppConfig; tasks: TaskStore; help: HumanHelp; runtime: BrowserRuntime; hooks: ServerHooks; skills: SkillStore }) {
  const { config, tasks, help, runtime, hooks, skills } = services;
  const mcp = `http://${config.server.host}:${config.server.port}/mcp`;
  const taskRoot = resolve(config.taskDirectory ?? join(dirname(runtime.audit.root), 'tasks'));
  const decorateTask = (task: Task) => ({
    ...task, tabs: [...runtime.tabOwnership.values()].filter(tab => tab.taskId === task.id).length
  });
  const decorateHelp = (item: HelpRequest) => {
    const task = tasks.get(item.taskId);
    return {
      ...item, taskName: task?.name ?? 'Waymark', client: task?.client ?? { kind: 'unknown', label: 'Waymark' },
      pageId: item.page, resolvedAt: item.endedAt,
      ...(item.page !== undefined ? { ...runtime.pageLocation(item.page), tabId: hooks.tabOfPage?.(item.page) ?? runtime.shellTabOf(item.page) } : {})
    };
  };
  const streams = new Set<Response>();
  const emit = (event: string, body: unknown) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(body)}\n\n`;
    for (const stream of streams) if (!stream.write(frame) && stream.writableLength > 256 * 1024) stream.end();
    hooks.event?.({ type: event, data: body });
  };
  tasks.on('task', task => { emit('task', decorateTask(task)); emit('summary', {}); });
  tasks.on('removed', id => { emit('task-removed', { id }); emit('summary', {}); });
  const statusData = () => ({ paused: runtime.isPaused(), degraded: runtime.isDegraded(), busy: runtime.busyCount() });
  runtime.onStatus = () => emit('status', statusData());
  const onTab = runtime.onTaskTabChange;
  runtime.onTaskTabChange = (tabId, action) => {
    onTab?.(tabId, action);
    emit('tab', { tabId, action, ...runtime.tabOwnership.get(tabId) });
    emit('summary', {});
  };
  help.on('change', request => {
    const item = decorateHelp(request);
    emit('help', item);
    emit('human-help', item);
    hooks.humanHelp?.(request, request.page);
    if (request.status !== 'pending') return;
    const focus = () => {
      hooks.focusWindow?.();
      void runtime.watchTask(request.taskId, request.page).catch(() => undefined);
    };
    focus();
    if (runtime.taskSettings.notifyWhenStuck) hooks.notification?.(item.taskName, request.reason, focus, request.page, request.id);
  });

  app.get('/api/tasks', (req, res) => {
    const { status, client, q, before, limit, needsLook } = req.query;
    const query = typeof q === 'string' ? q.toLowerCase() : '';
    const count = Math.max(1, Math.min(500, Math.trunc(Number(limit) || 50)));
    const allowed = typeof status === 'string' ? new Set(status.split(',').map(item => item.trim())) : undefined;
    const [beforeAt, beforeId] = typeof before === 'string' ? before.split('|') : [];
    const matches = tasks.ordered().filter(task => (!allowed || allowed.has(task.status)) && (!client || task.client.kind === client) &&
      (needsLook !== 'true' || !!task.needsLook) && (!beforeAt || task.startedAt < beforeAt || task.startedAt === beforeAt && !!beforeId && task.id < beforeId) &&
      (!query || [task.name, task.client.label, ...task.sites].some(field => field.toLowerCase().includes(query))));
    const last = matches[count - 1];
    const nextBefore = matches.length <= count ? null : last.startedAt === matches[count].startedAt ? last.startedAt + '|' + last.id : last.startedAt;
    res.json({ tasks: matches.slice(0, count).map(decorateTask), nextBefore });
  });
  app.get('/api/tasks/:id', async (req, res) => {
    const task = tasks.get(req.params.id);
    if (!task) return error(res, 404, 'Unknown task');
    const pinned = await runtime.taskTabs(task.id, undefined, true);
    const timeline = (await runtime.audit.read(task.startedAt)).filter(event => event.actor?.taskId === task.id &&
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
      } else if (step.action === 'tabs.new' && place) {
        const tab = describeTab({ id: step.pageId, ...place, active: false, profile: step.profile },
          { taskId: task.id, groupId: task.groupId, lastUsed: Date.parse(step.timestamp) }, tasks);
        historical.set(key, { ...tab, closed: true, run: step.run });
      }
    }
    const coveredCalls = new Set(timeline.filter(step => step.action !== 'mcp.call' && step.actor?.call).map(step => step.actor!.call));
    res.json({
      task: decorateTask(task), timeline,
      steps: timeline.filter(event => event.action !== 'mcp.call' || !coveredCalls.has(event.actor?.call)).reverse().map(describeStep),
      tabs: [...pinned.mine.map(tab => ({ ...tab, pageId: tab.id, open: true })),
        ...[...historical.values()].map(tab => ({ ...tab, pageId: tab.id, open: false }))]
    });
  });
  app.post('/api/tasks/:id/stop', async (req, res) => {
    if (req.body?.closeTabs !== undefined && typeof req.body.closeTabs !== 'boolean') return error(res, 400, 'closeTabs must be boolean');
    const task = tasks.finish(req.params.id, 'stopped');
    if (!task) return error(res, 404, 'Unknown task');
    runtime.setTaskTakeover(task.id, false);
    const closed = (req.body?.closeTabs ?? runtime.taskSettings.tidyOnFinish) ? await runtime.tidyTask(task.id) : [];
    res.json({ ok: true, task, closed });
  });
  app.post('/api/tasks/:id/watch', async (req, res) => {
    if (!tasks.get(req.params.id)) return error(res, 404, 'Unknown task');
    const page = await runtime.watchTask(req.params.id);
    hooks.focusWindow?.();
    res.json({ ok: true, page: page ?? null });
  });
  app.post('/api/tasks/:id/takeover', (req, res) => {
    if (typeof req.body?.held !== 'boolean') return error(res, 400, 'held must be boolean');
    if (!runtime.setTaskTakeover(req.params.id, req.body.held)) return error(res, 404, 'Unknown task');
    res.json({ ok: true, held: req.body.held });
  });
  app.get('/api/summary', (_req, res) => {
    const all = tasks.ordered();
    const now = new Date();
    const hour = now.getHours();
    const period = hour < 5 ? 'night' : hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening';
    const active = all.filter(activeTask);
    const savedSeconds = all.reduce((total, task) => total + task.stats.secondsSaved, 0);
    res.json({
      now: now.toISOString(), period, timePeriod: period,
      working: all.filter(task => task.status === 'working').length,
      savedSeconds, secondsSaved: savedSeconds, degraded: runtime.isDegraded(),
      happeningNow: active.map(decorateTask),
      needsLook: help.list().filter(openHelp).map(decorateHelp),
      recent: all.slice(0, 5).map(decorateTask),
      connected: [...new Map(active.map(task => [task.client.kind + ':' + task.client.label, task.client])).values()]
    });
  });
  app.get('/api/clients', (_req, res) => res.json({ mcp, clients: clients(tasks, mcp) }));
  app.post('/api/clients/:kind/connect', (req, res) => {
    try {
      const result = connectClient(req.params.kind, mcp);
      const message = result.changed ? `Configured Waymark in ${result.path}.` + (result.backup ? ` Backup: ${result.backup}` : '') : `Waymark is already configured in ${result.path}.`;
      res.json({ ...result, message });
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      res.status(400).json({ ok: false, message, error: message });
    }
  });
  attachSkillApi(app, tasks, skills, runtime.audit);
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
      const note = typeof req.body?.note === 'string' ? req.body.note.slice(0, 1000) : undefined;
      const item = help.finish(req.params.id, status, note);
      if (!item) return error(res, 404, 'Unknown help request');
      res.json(decorateHelp(item));
    });
  }
  app.post('/api/notifications/test', (_req, res) => res.json({ ok: hooks.notification?.('Waymark', 'Test notification', hooks.focusWindow) ?? false }));
  const storage = () => {
    const bytes = (folder: string) => inventory(join(runtime.audit.root, folder)).reduce((sum, item) => sum + item.bytes, 0);
    const screenshots = bytes('screens'), recordings = bytes('recordings');
    const audit = bytes('events.jsonl') + bytes('snapshots') + inventory(taskRoot).reduce((sum, item) => sum + item.bytes, 0);
    return { screenshots, screenshotsBytes: screenshots, recordings, recordingsBytes: recordings, audit, auditBytes: audit,
      total: screenshots + recordings + audit, totalBytes: screenshots + recordings + audit, historyDays: runtime.taskSettings.historyDays };
  };
  app.get('/api/storage', (_req, res) => res.json(storage()));
  app.post('/api/storage/cleanup', (req, res) => {
    const days = req.body?.olderThanDays ?? req.body?.days ?? runtime.taskSettings.historyDays;
    if (!Number.isInteger(days) || days < 0 || days > 3650) return error(res, 400, 'days must be an integer from 0 to 3650');
    const dryRun = req.body?.dryRun === true;
    if (!days) return res.json({ ok: true, dryRun, audit: null, recordingsRemoved: 0, freedBytes: 0 });
    const before = dryRun ? 0 : storage().totalBytes;
    const audit = runtime.audit.prune(days, dryRun);
    const expired = inventory(join(runtime.audit.root, 'recordings')).filter(file => file.modifiedAt < Date.parse(audit.cutoff));
    if (!dryRun) for (const file of expired) unlinkSync(file.path);
    const withTabs = new Set([...runtime.tabOwnership.values()].flatMap(tab => tab.taskId ? [tab.taskId] : []));
    const tasksRemoved = dryRun ? 0 : tasks.prune(audit.cutoff, withTabs);
    res.json({ ok: true, dryRun, audit, recordingsRemoved: expired.length, tasksRemoved, freedBytes: dryRun ? 0 : Math.max(0, before - storage().totalBytes) });
  });
  app.get('/api/events', (_req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' }).flushHeaders();
    streams.add(res);
    res.write(`event: ready\ndata: {}\n\nevent: status\ndata: ${JSON.stringify(statusData())}\n\n`);
    const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 15_000);
    res.once('close', () => { streams.delete(res); clearInterval(heartbeat); });
  });
}
