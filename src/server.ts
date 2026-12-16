import express from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { AppConfig } from './types.js';
import { BrowserRuntime } from './browser/BrowserRuntime.js';
import { ChallengeBroker } from './challenge/ChallengeBroker.js';
import type { StartupListener } from './http/startupListener.js';
import { createMcpServer } from './mcp/server.js';
import { dashboardHtml } from './web/dashboard.js';
import { mountConsole } from './web/consoleRoutes.js';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeLanguage } from './i18n.js';
import { randomUUID } from 'node:crypto';
import { runtimeBuildInfo } from './core/buildInfo.js';
import { attachMemoryApi } from './http/memory.js';
import { attachCopilotApi } from './http/copilotApi.js';
import { attachProfileApi, consoleChallenges } from './http/profileApi.js';
import { attachSettingsApi } from './http/settingsApi.js';
import { attachHealthApi } from './http/healthApi.js';
import { attachUiAndLifecycleApi } from './http/uiConfigApi.js';
import type { UiConfigStore } from './core/uiConfig.js';
import { IdentityRegistry, LOCAL_UI_ACTOR, runAs, agentLabel, normalizeAgent, KNOWN_AGENTS } from './audit/Actor.js';
import { computeInsights, serializeReport, agentOf } from './insights/Insights.js';
import { buildProvenance, sessionDetail } from './insights/Provenance.js';
import { agentsHtml } from './web/agents.js';
import { insightsHtml } from './web/insights.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { type Socket } from 'node:net';
import { resolve } from 'node:path';
import { activeTask, identifyTaskClient, TaskStore } from './tasks/TaskStore.js';
import { HumanHelp } from './tasks/HumanHelp.js';
import { attachTaskApi } from './tasks/api.js';
import { taskSettings } from './tasks/settings.js';
import type { Actor } from './audit/Actor.js';
import { SkillStore, skillDirectory } from './tasks/skills.js';
import type { ServerHooks } from './core/ports.js';
export type { ServerHooks };

const { version } = runtimeBuildInfo();
/** A supervisor may call these by name: a 403 there would read as a dead Waymark. */
const PROBES = new Set(['/health', '/healthz', '/readyz']);
const SWEEP_MS = 5_000;
const SLEEP_GAP_MS = 30_000;
const initMessage = (body: unknown) => (Array.isArray(body) ? body : [body]).find(message => (message as { method?: string })?.method === 'initialize') as { params?: { clientInfo?: { name?: string; version?: string } } } | undefined;

function attachWindowApi(app: express.Express, { host, port }: AppConfig['server'], openWindow: ServerHooks['openWindow']) {
  app.post('/api/windows', async (req, res) => {
    const kind = req.body?.kind === 'insights' ? 'insights' : 'agents';
    const opened = openWindow ? await openWindow(kind, typeof req.body?.query === 'string' ? req.body.query : undefined) : false;
    res.json({ ok: true, opened, url: `http://${host}:${port}/${kind}` });
  });
}

function trackTaskCleanup(config: AppConfig, tasks: TaskStore, runtime: BrowserRuntime) {
  const taskCleanup = new Map<string, Promise<number[]>>();
  tasks.keepIdle = () => config.taskSettings?.tidyOnIdle === false;
  tasks.prependListener('finished', (task, closeTabs?: boolean) => {
    // tidyOnIdle off: a task that only went quiet keeps its tabs and the session's place in them, and the same
    // session resumes it (TaskStore.connect). For scripts that rest longer than idleEndMinutes between steps.
    if (task.status === 'idle' && closeTabs === undefined && tasks.keepIdle()) { runtime.releaseTask(task.id, true); return; }
    // Capture held/help tabs before the task's help listener cancels its requests.
    const cleanup = (closeTabs ?? config.taskSettings?.tidyOnFinish) ? runtime.tidyTask(task.id) : Promise.resolve([]);
    const pending = cleanup.finally(() => { runtime.releaseTask(task.id); taskCleanup.delete(task.id); });
    taskCleanup.set(task.id, pending);
  });
  return taskCleanup;
}

/** Ends idle tasks and stale MCP sessions every few seconds; time the machine spent asleep counts as neither (#16). */
function startSweeper(tasks: TaskStore, identities: IdentityRegistry, idleMs: () => number, closeSession: (id: string) => void): ReturnType<typeof setInterval> {
  let lastSweep = Date.now();
  const sweeper = setInterval(() => {
    const now = Date.now();
    // A 5 s timer that fires 30 s+ late means the machine slept.
    if (now - lastSweep > SLEEP_GAP_MS) { tasks.noteSleep(lastSweep + SWEEP_MS, now); identities.noteSleep(now - lastSweep - SWEEP_MS); }
    lastSweep = now;
    tasks.expire(idleMs());
    for (const id of identities.expire()) closeSession(id);
  }, SWEEP_MS);
  sweeper.unref();
  return sweeper;
}

export async function startServer(config: AppConfig, runtime: BrowserRuntime, challenges: ChallengeBroker, hooks: ServerHooks = {}, listener?: StartupListener) {
  const app = express();
  if (!['127.0.0.1', 'localhost', '::1'].includes(config.server.host)) throw new Error('Waymark HTTP must bind to loopback.');
  config.uiLanguage = normalizeLanguage(config.uiLanguage);
  config.taskSettings = taskSettings(config.taskSettings);
  const tasks = new TaskStore(config.taskDirectory ?? resolve(dirname(runtime.audit.root), 'tasks'), Date.now,
    () => config.uiLanguage?.startsWith('zh') ? '\u6d4f\u89c8' : 'Browsing');
  const help = new HumanHelp(tasks);
  runtime.tasks = tasks;
  runtime.humanHelp = help;
  challenges.bindHumanHelp?.();
  const expectedHost = `${config.server.host === '::1' ? '[::1]' : config.server.host}:${config.server.port}`;
  app.use((req, res, next) => {
    if (config.server.port && req.get('host') !== expectedHost && !(PROBES.has(req.path) && req.get('host') === `localhost:${config.server.port}`)) { res.status(403).json({ error: 'Unexpected Host for loopback service' }); return; }
    if (req.path === '/mcp' && req.get('origin') && req.get('origin') !== `http://${expectedHost}`) {
      res.status(403).json({ error: 'Cross-origin MCP request refused' }); return;
    }
    next();
  });
  const taskCleanup = trackTaskCleanup(config, tasks, runtime);
  app.use(express.json({ limit: '1mb' }));
  // Pages in other tabs can fire simple cross-origin POSTs at localhost; cockpit writes require JSON and a local origin.
  app.use('/api', (req, res, next) => {
    if (req.method === 'GET') { next(); return; }
    const origin = req.get('origin');
    if (origin && origin !== `http://${config.server.host}:${config.server.port}`) { res.status(403).json({ error: 'Cross-origin cockpit request refused' }); return; }
    if (!req.is('application/json')) { res.status(415).json({ error: 'Use application/json' }); return; }
    next();
  });
  const skills = new SkillStore(skillDirectory(runtime.audit.root, config.taskDirectory), runtime.audit);
  const sse = attachTaskApi(app, { config, tasks, help, runtime, hooks, skills, cleanup: id => taskCleanup.get(id) });
  const uiServices = attachUiAndLifecycleApi(app, { config, runtime, hooks, sse });
  attachCopilotApi(app, config, runtime, help);

  const identities = new IdentityRegistry();
  const mcpOptions = { identities, assumptions: config.insights, tasks, help, skills, windows: hooks.windows, desktop: !!hooks.humanHelp, behaviorTracker: uiServices.behaviorTracker };
  const sessions = new Map<string, { transport: StreamableHTTPServerTransport; server: McpServer; key: string }>();
  const sockets = new WeakMap<Socket, Map<string, string>>();
  const legacyClientInfo = new WeakMap<Socket, Map<string, { name?: string; version?: string }>>();
  const cliKey = (session: string) => `cli:${session}`;
  const actorFor = (key: string, info?: { name?: string; version?: string }, cli?: string, stateful = false, isolation: Actor['isolation'] = 'per-connection'): Actor => {
    const client = identifyTaskClient(info, cli);
    const task = tasks.connect(key, client, stateful, isolation === 'shared-stateless');
    return {
      agent: client.kind === 'cli' ? 'waymark-cli' : client.kind === 'unknown' ? normalizeAgent(info?.name) ?? 'unknown' : client.kind,
      source: client.kind === 'cli' ? 'declared' : info ? 'mcp-client' : 'unknown',
      session: key, sessionSource: stateful ? 'mcp-session' : 'fingerprint',
      transport: client.kind === 'cli' ? 'cli' : stateful ? 'mcp-session' : 'mcp-http',
      client: client.kind === 'cli' ? { name: 'waymark-cli', version: client.version } : info?.name ? { name: info.name, version: info.version } : undefined,
      taskId: task.id, isolation
    };
  };
  const closeSession = (id: string) => {
    const entry = sessions.get(id);
    if (!entry) return;
    sessions.delete(id);
    identities.forgetSession(id);
    identities.forgetSession(entry.key);
    tasks.disconnect(entry.key);
    void entry.transport.close().catch(() => undefined);
    void entry.server.close().catch(() => undefined);
  };
  const sweeper = startSweeper(tasks, identities, () => (config.taskSettings?.idleEndMinutes ?? 15) * 60_000, closeSession);
  app.post('/mcp', async (req, res) => {
    // An agent is here (connecting, listing tools or acting): have the OCR model ready before it meets a CAPTCHA.
    (challenges as { prepare?: (reason?: 'agent') => void }).prepare?.('agent');
    const sessionId = req.get('mcp-session-id');
    const known = sessionId ? sessions.get(sessionId) : undefined;
    if (known) {
      identities.noteSession(sessionId!);
      const task = tasks.forSession(known.key);
      if (task && activeTask(task)) tasks.touch(task.id);
      await known.transport.handleRequest(req, res, req.body); return;
    }
    if (sessionId) {
      res.status(404).json({ jsonrpc: '2.0', id: req.body?.id ?? null, error: { code: -32001, message: 'Unknown MCP session; initialize again.' } });
      return;
    }
    const initializing = initMessage(req.body);
    if (!initializing) {
      const cli = req.get('x-waymark-client');
      const explicit = req.get('x-waymark-session')?.slice(0, 160);
      const keyType = cli?.startsWith('cli/') && explicit ? cliKey(explicit) : undefined;
      let connection = sockets.get(req.socket);
      if (!connection) {
        connection = new Map();
        sockets.set(req.socket, connection);
        req.socket.once('close', () => { for (const key of connection!.values()) { identities.forgetSession(key); tasks.disconnect(key, 0); } });
      }
      const info = req.get('x-waymark-stateless') === '1' ? legacyClientInfo.get(req.socket)?.get(req.get('user-agent') ?? '') : undefined;
      const fingerprint = JSON.stringify([req.get('user-agent'), cli, info?.name, info?.version]);
      let key = keyType ?? connection.get(fingerprint);
      if (!key) { key = randomUUID(); connection.set(fingerprint, key); }
      const actor = actorFor(key, info, cli, false, keyType ? 'shared-stateless' : 'per-connection');
      const server = createMcpServer(runtime, challenges, { ...mcpOptions, actor: () => ({ ...actor, taskId: tasks.forSession(key)?.id }) });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => { void transport.close(); void server.close(); });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      return;
    }
    const key = randomUUID();
    const cli = req.get('x-waymark-client');
    const server = createMcpServer(runtime, challenges, { ...mcpOptions, actor: () => actorFor(key, server.server.getClientVersion(), cli, true) });
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: id => {
        sessions.set(id, { transport, server, key });
        identities.noteSession(id);
        const info = server.server.getClientVersion() ?? initializing.params?.clientInfo;
        if (info && req.get('x-waymark-stateless') === '1') {
          const byUserAgent = legacyClientInfo.get(req.socket) ?? new Map();
          byUserAgent.set(req.get('user-agent') ?? '', info);
          legacyClientInfo.set(req.socket, byUserAgent);
        }
        const actor = actorFor(key, info, cli, true);
        runtime.audit.record({ action: 'agent.connected', status: 'info', actor, detail: { client: info } });
      },
      onsessionclosed: id => closeSession(id)
    });
    server.server.oninitialized = () => {
      const id = transport.sessionId;
      if (!id) return;
      const client = server.server.getClientVersion();
      identities.noteSession(id, client ? { name: client.name, version: client.version } : undefined);
    };
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  app.get('/mcp', async (req, res) => {
    const id = req.get('mcp-session-id') ?? '';
    const known = sessions.get(id);
    if (known) {
      // The SDK allows one standalone stream per session; listen before it starts piping the response.
      res.once('close', () => { if (res.headersSent && res.statusCode === 200 && !res.writableEnded) closeSession(id); });
      await known.transport.handleRequest(req, res);
      return;
    }
    res.status(405).json({ error: 'Use POST for MCP requests' });
  });
  app.delete('/mcp', async (req, res) => {
    const known = sessions.get(req.get('mcp-session-id') ?? '');
    if (known) { await known.transport.handleRequest(req, res); return; }
    res.status(404).json({ error: 'Unknown MCP session' });
  });
  app.get('/health', (_req, res) => { const b = runtimeBuildInfo(); res.status(hooks.ready && !hooks.ready() ? 503 : 200).json(hooks.ready && !hooks.ready() ? { ok: false, starting: true, ...b } : { ok: true, mcp: '/mcp', audit: '/audit', ...b }); });
  const labelsPath = join(dirname(fileURLToPath(import.meta.url)), 'app', 'shell', 'labels.js');
  app.get('/assets/labels.js', (_req, res) => res.type('application/javascript').send(readFileSync(labelsPath, 'utf8')));
  for (const name of ['i18n.cjs', 'translations.cjs', 'home.js', 'dashboard.js', 'agents.js', 'insights.js', 'charts.js']) {
    app.get(`/assets/${name}`, (_req, res) => res.type('application/javascript').send(readFileSync(join(dirname(labelsPath), name), 'utf8')));
  }
  app.get('/', (_req, res) => res.redirect('/home'));
  mountConsole(app, config);
  app.get(['/agents', '/legacy/agents'], (_req, res) => res.type('html').send(agentsHtml(config.uiLanguage)));
  app.get(['/insights', '/legacy/insights'], (_req, res) => res.type('html').send(insightsHtml(config.uiLanguage)));
  app.get(['/audit', '/legacy/audit'], (_req, res) => res.type('html').send(dashboardHtml(config.uiLanguage)));

  // Provenance: agent -> session -> tab -> step, and the statistics built on it. Read-only, local only.
  const days = (value: unknown, fallback = 30) => Math.min(3650, Math.max(1, Number(value) || fallback));
  const text = (value: unknown) => typeof value === 'string' && value ? value : undefined;
  const since = (d: number) => new Date(Date.now() - d * 86400000).toISOString();
  app.get('/api/agents', async (req, res) => {
    res.json({ ...buildProvenance(await runtime.audit.read(since(days(req.query.days))), { days: days(req.query.days), agent: text(req.query.agent), q: text(req.query.q), assumptions: config.insights }), known: KNOWN_AGENTS.map(({ id, label }) => ({ id, label })) });
  });
  app.get('/api/sessions/:key', async (req, res) => {
    const options = { idle: req.query.idle === '1', gapMinutes: config.insights?.sessionGapMinutes };
    // Sessions listed in the manager fall inside its window; an older key is looked up in the whole ledger.
    const detail = sessionDetail(await runtime.audit.read(since(days(req.query.days, 90))), req.params.key, options)
      ?? sessionDetail(await runtime.audit.read(), req.params.key, options);
    if (!detail) res.status(404).json({ error: 'Unknown session' }); else res.json(detail);
  });
  app.get('/api/insights', async (req, res) => {
    res.json(serializeReport(computeInsights(await runtime.audit.read(since(days(req.query.days))), { days: days(req.query.days), agent: text(req.query.agent), session: text(req.query.session), assumptions: config.insights })));
  });
  await attachMemoryApi(app, runtime, tasks, sessions);
  attachAuditAndStatusRoutes(app, { config, runtime, challenges, hooks, identities, uiConfigStore: uiServices.uiConfigStore });
  attachProfileApi(app, runtime); attachHealthApi(app, runtime);
  attachSettingsApi(app, { config, runtime, challenges, hooks });

  return new Promise<{ close: () => Promise<void> }>((resolvePromise, reject) => {
    const ready = (error?: Error) => {
      if (error) { clearInterval(sweeper); reject(error); return; }
      console.log(`Waymark MCP: http://${config.server.host}:${config.server.port}/mcp  audit: /audit  agents: /agents  insights: /insights`);
      resolvePromise({ close: async () => {
        clearInterval(sweeper);
        for (const id of [...sessions.keys()]) closeSession(id);
        for (const task of tasks.active()) tasks.finish(task.id, 'done');
        await Promise.allSettled(taskCleanup.values());
        await uiServices.dispose();
        await new Promise<void>(resolveClose => { http.close(() => resolveClose()); http.closeAllConnections(); });
      } });
    };
    const http = listener ? listener(app, ready) : app.listen(config.server.port, config.server.host, ready);
    http.once('error', error => { clearInterval(sweeper); reject(error); });
  });
}

function attachAuditAndStatusRoutes(
  app: express.Express,
  services: { config: AppConfig; runtime: BrowserRuntime; challenges: ChallengeBroker; hooks: ServerHooks; identities: IdentityRegistry; uiConfigStore: UiConfigStore }
): void {
  const { config, runtime, challenges, hooks, identities, uiConfigStore } = services;
  app.get('/api/identity', (req, res) => {
    const actor = identities.resolve({ headers: req.headers as Record<string, string>, url: new URL(req.originalUrl, 'http://local') });
    res.json({ ...actor, label: agentLabel(actor.agent) });
  });
  app.get('/api/audit/screens/:name', (req, res) => {
    // Announced before its file is written: serve it from memory until then.
    const pending = runtime.audit.screenshotBytes(req.params.name);
    if (pending) { res.set('Cache-Control', 'private, max-age=86400').type(req.params.name.endsWith('.png') ? 'png' : 'jpeg').send(pending); return; }
    const path = runtime.audit.screenshotPath(req.params.name);
    if (!path) { res.status(404).json({ error: 'not found' }); return; }
    res.set('Cache-Control', 'private, max-age=86400').sendFile(path);
  });
  app.post('/api/audit/prune', (req, res) => {
    try { res.json(runAs(LOCAL_UI_ACTOR, () => runtime.audit.prune(Number(req.body?.days), req.body?.dryRun !== false))); }
    catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : String(error) }); }
  });
  attachWindowApi(app, config.server, hooks.openWindow);
  app.get('/api/audit/events', (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const includeAmbient = req.query.ambient !== '0';
    const action = typeof req.query.action === 'string' && req.query.action ? req.query.action : undefined;
    const status = typeof req.query.status === 'string' && req.query.status ? req.query.status : undefined;
    const q = typeof req.query.q === 'string' ? req.query.q.toLowerCase() : '';
    const agent = typeof req.query.agent === 'string' && req.query.agent ? req.query.agent : undefined;
    const session = typeof req.query.session === 'string' && req.query.session ? req.query.session : undefined;
    const includeCalls = req.query.calls === '1';
    res.json(runtime.audit.list(limit, event =>
      (includeAmbient || !isIdle(event.action)) &&
      (includeCalls || (event.action !== 'mcp.call' && event.action !== 'trace.screenshot')) &&
      (!agent || agentOf(event) === agent) &&
      (!session || event.session === session || event.actor?.session === session) &&
      (!action || event.action === action || event.action.startsWith(action + '.')) &&
      (!status || event.status === status) &&
      (!q || JSON.stringify([event.action, event.session, event.before, event.after, event.error, event.id, event.actor?.agent, event.actor?.window]).toLowerCase().includes(q))
    ));
  });
  app.get('/api/status', (_req, res) => {
    const latest = runtime.audit.list(1, event => !isIdle(event.action) && event.action !== 'tabs.list' && event.action !== 'mcp.call' && event.action !== 'trace.screenshot' && !event.action.startsWith('settings.'))[0];
    const recentAgents = new Map<string, string>();
    for (const event of runtime.audit.list(2000, item => item.action === 'mcp.call' && Date.now() - Date.parse(item.timestamp) < 10 * 60000)) if (!recentAgents.has(agentOf(event))) recentAgents.set(agentOf(event), event.timestamp);
    let ocrHealth: unknown = null;
    try {
      const provider = runtime.capabilities.get(runtime.slots().ocr.active) as { ocrStatus?: () => unknown } | undefined;
      ocrHealth = provider?.ocrStatus?.() ?? null;
    } catch { /* another provider or unavailable */ }
    res.json({
      session: runtime.audit.getSession(), paused: runtime.isPaused(), busy: runtime.busyCount(), tabs: runtime.pageCount(), degraded: runtime.isDegraded(),
      lifecycleState: runtime.liveness?.()?.state ?? (runtime.isDegraded() ? 'degraded' : 'running'),
      version, uiLanguage: config.uiLanguage, uiConfig: uiConfigStore.get(),
      clipboardProvider: runtime.getClipboardProviderId(), ambientMouse: runtime.getAmbientMouseState(),
      slots: runtime.slots(), ocrHealth,
      lastActionAt: latest?.timestamp ?? null,
      sequence: runtime.audit.list(1)[0]?.sequence ?? 0,
      agentSequence: latest?.sequence ?? 0,
      todayActions: runtime.audit.todayActions(),
      activeAgents: [...recentAgents.entries()].map(([agent, at]) => ({ agent, label: agentLabel(agent), lastCallAt: at })),
      challenges: consoleChallenges(challenges.list(), pageId => hooks.tabOfPage?.(pageId) ?? runtime.shellTabOf(pageId)), mcp: `http://${config.server.host}:${config.server.port}/mcp`
    });
  });
  app.get('/api/audit/events/:id', (req, res) => {
    const item = runtime.audit.get(req.params.id);
    if (!item) res.status(404).json({ error: 'not found' }); else res.json(item);
  });
}

/** Idle behaviour (pointer drift, idle clicks, scrolls and visits) is kept out of the agent's activity counts. */
function isIdle(action: string): boolean { return action === 'mouse.ambient' || action.startsWith('idle.'); }
