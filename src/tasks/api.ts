import type { Express, Response } from 'express';
import { lstatSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { AppConfig } from '../types.js';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import type { ServerHooks } from '../server.js';
import { activeTask, type TaskStore } from './TaskStore.js';
import type { HumanHelp } from './HumanHelp.js';
import { clients, connectClient } from './clients.js';
import { describeTab, type TaskTab } from './tabs.js';

const helpInput = z.object({ taskId: z.string(), kind: z.enum(['login', 'captcha', 'approval', 'other']), reason: z.string().trim().min(1).max(1000), page: z.number().int().positive().optional() });
const error = (res: Response, status: number, message: string) => res.status(status).json({ error: message });

function inventory(path: string): Array<{ path: string; bytes: number; modifiedAt: number }> {
  try {
    const stats = lstatSync(path);
    if (stats.isSymbolicLink()) return [];
    if (stats.isDirectory()) return readdirSync(path).flatMap(name => inventory(join(path, name)));
    return stats.isFile() ? [{ path, bytes: stats.size, modifiedAt: stats.mtimeMs }] : [];
  } catch { return []; }
}

export function attachTaskApi(app: Express, services: { config: AppConfig; tasks: TaskStore; help: HumanHelp; runtime: BrowserRuntime; hooks: ServerHooks }) {
  const { config, tasks, help, runtime, hooks } = services;
  const mcp = `http://${config.server.host}:${config.server.port}/mcp`;
  const streams = new Set<Response>();
  const emit = (event: string, body: unknown) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(body)}\n\n`;
    for (const stream of streams) if (!stream.write(frame) && stream.writableLength > 256 * 1024) stream.end();
  };
  tasks.on('task', task => emit('task', task));
  const onTab = runtime.onTaskTabChange;
  runtime.onTaskTabChange = (tabId, action) => {
    onTab?.(tabId, action);
    emit('tab', { tabId, action, ...runtime.tabOwnership.get(tabId) });
  };
  help.on('change', request => {
    emit('human-help', request);
    hooks.humanHelp?.(request, request.page);
    if (request.status !== 'pending') return;
    const focus = () => {
      hooks.focusWindow?.();
      void runtime.watchTask(request.taskId, request.page).catch(() => undefined);
    };
    focus();
    if (runtime.taskSettings.notifyWhenStuck) hooks.notification?.(tasks.get(request.taskId)?.name ?? 'Waymark', request.reason, focus, request.page);
  });

  app.get('/api/tasks', (req, res) => {
    const { status, client, q, before, limit, needsLook } = req.query;
    const query = typeof q === 'string' ? q.toLowerCase() : '';
    const count = Math.max(1, Math.min(500, Math.trunc(Number(limit) || 50)));
    res.json({ tasks: tasks.ordered().filter(task => (!status || task.status === status) && (!client || task.client.kind === client) &&
      (needsLook !== 'true' || !!task.needsLook) && (typeof before !== 'string' || task.startedAt < before) &&
      (!query || [task.name, task.client.label, ...task.sites].some(field => field.toLowerCase().includes(query)))).slice(0, count) });
  });
  app.get('/api/tasks/:id', async (req, res) => {
    const task = tasks.get(req.params.id);
    if (!task) return error(res, 404, 'Unknown task');
    const pinned = await runtime.taskTabs(task.id, undefined, true);
    const timeline = (await runtime.audit.read(task.startedAt)).filter(event => event.actor?.taskId === task.id && !event.action.startsWith('idle.') && event.action !== 'trace.screenshot');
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
    res.json({ task, timeline, tabs: [...pinned.mine, ...historical.values()] });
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
    const hour = new Date().getHours();
    res.json({
      timePeriod: hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening',
      working: all.filter(task => task.status === 'working').length,
      secondsSaved: all.reduce((total, task) => total + task.stats.secondsSaved, 0),
      happeningNow: all.filter(activeTask),
      needsLook: all.filter(task => task.needsLook),
      recent: all.slice(0, 5)
    });
  });
  app.get('/api/clients', (_req, res) => res.json({ mcp, clients: clients(tasks, mcp) }));
  app.post('/api/clients/:kind/connect', (req, res) => {
    try { res.json(connectClient(req.params.kind, mcp)); }
    catch (cause) { return error(res, 400, cause instanceof Error ? cause.message : String(cause)); }
  });
  app.get('/api/human-help', (_req, res) => res.json({ requests: help.list() }));
  app.post('/api/human-help', async (req, res) => {
    if (!hooks.humanHelp) return error(res, 409, 'Server mode has no takeover window.');
    const result = helpInput.safeParse(req.body);
    if (!result.success) return error(res, 400, 'Expected taskId, kind, reason and an optional numeric page.');
    const { taskId, ...item } = result.data;
    const task = tasks.get(taskId);
    if (!task) return error(res, 404, 'Unknown task');
    if (!activeTask(task)) return error(res, 409, 'Task is no longer active');
    if (item.page !== undefined) await runtime.getPage(item.page);
    res.status(201).json(help.request(taskId, item));
  });
  for (const [route, status] of [['resolve', 'resolved'], ['cancel', 'cancelled']] as const) {
    app.post(`/api/human-help/:id/${route}`, (req, res) => {
      const note = typeof req.body?.note === 'string' ? req.body.note.slice(0, 1000) : undefined;
      const item = help.finish(req.params.id, status, note);
      if (!item) return error(res, 404, 'Unknown help request');
      res.json(item);
    });
  }
  app.post('/api/notifications/test', (_req, res) => res.json({ ok: hooks.notification?.('Waymark', 'Test notification', hooks.focusWindow) ?? false }));
  app.get('/api/storage', (_req, res) => {
    const bytes = (folder: string) => inventory(join(runtime.audit.root, folder)).reduce((sum, item) => sum + item.bytes, 0);
    const screenshots = bytes('screens'), recordings = bytes('recordings'), audit = bytes('events.jsonl') + bytes('snapshots');
    res.json({ screenshots, recordings, audit, total: screenshots + recordings + audit, historyDays: runtime.taskSettings.historyDays });
  });
  app.post('/api/storage/cleanup', (req, res) => {
    const days = req.body?.days ?? runtime.taskSettings.historyDays;
    if (!Number.isInteger(days) || days < 0 || days > 3650) return error(res, 400, 'days must be an integer from 0 to 3650');
    const dryRun = req.body?.dryRun === true;
    if (!days) return res.json({ ok: true, dryRun, audit: null, recordingsRemoved: 0 });
    const audit = runtime.audit.prune(days, dryRun);
    const expired = inventory(join(runtime.audit.root, 'recordings')).filter(file => file.modifiedAt < Date.parse(audit.cutoff));
    if (!dryRun) for (const file of expired) unlinkSync(file.path);
    res.json({ ok: true, dryRun, audit, recordingsRemoved: expired.length });
  });
  app.get('/api/events', (_req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' }).flushHeaders();
    streams.add(res);
    res.write('event: ready\ndata: {}\n\n');
    const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 15_000);
    res.once('close', () => { streams.delete(res); clearInterval(heartbeat); });
  });
}
