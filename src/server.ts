import express from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { AppConfig } from './types.js';
import { BrowserRuntime } from './browser/BrowserRuntime.js';
import { ChallengeBroker } from './challenge/ChallengeBroker.js';
import { controlsForTakeover } from './browser/declaredControls.js';
import { createMcpServer } from './mcp/server.js';
import { dashboardHtml } from './web/dashboard.js';
import { mountConsole } from './web/consoleRoutes.js';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fromRoot } from './config.js';
import { languageCodes, normalizeLanguage } from './i18n.js';
import { CAPABILITY_SLOTS, type CapabilitySlot } from './capabilities/slots.js';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import v8 from 'node:v8';
import { IdentityRegistry, LOCAL_UI_ACTOR, runAs, agentLabel, normalizeAgent, KNOWN_AGENTS } from './audit/Actor.js';
import { computeInsights, serializeReport, agentOf } from './insights/Insights.js';
import { buildProvenance, sessionDetail } from './insights/Provenance.js';
import { agentsHtml } from './web/agents.js';
import { insightsHtml } from './web/insights.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { type Socket } from 'node:net';
import { resolve } from 'node:path';
import { activeTask, identifyTaskClient, TaskStore } from './tasks/TaskStore.js';
import { HumanHelp, type HelpRequest } from './tasks/HumanHelp.js';
import { attachTaskApi } from './tasks/api.js';
import { taskSettings } from './tasks/settings.js';
import type { Actor } from './audit/Actor.js';
import { profileSettings } from './profiles.js';
import { SkillStore, skillDirectory } from './tasks/skills.js';
import type { WindowPort } from './browser/WindowPort.js';

export interface ServerHooks {
  /** Open a local page in its own desktop window (the Electron shell provides this). */
  openWindow?: (kind: 'agents' | 'insights', query?: string) => Promise<boolean> | boolean;
  focusWindow?: () => void;
  humanHelp?: (request: HelpRequest, tabId?: number) => void;
  notification?: (title: string, body: string, focus?: () => void, page?: number, helpId?: string) => boolean;
  tabOfPage?: (pageId: number) => number | undefined;
  event?: (event: { type: string; data: unknown }) => void;
  settingsChanged?: () => void;
  windows?: WindowPort;
}

const { version } = createRequire(import.meta.url)('../package.json') as { version: string };
const initMessage = (body: unknown) => (Array.isArray(body) ? body : [body]).find(message => (message as { method?: string })?.method === 'initialize') as { params?: { clientInfo?: { name?: string; version?: string } } } | undefined;

function attachWindowApi(app: express.Express, { host, port }: AppConfig['server'], openWindow: ServerHooks['openWindow']) {
  app.post('/api/windows', async (req, res) => {
    const kind = req.body?.kind === 'insights' ? 'insights' : 'agents';
    const opened = openWindow ? await openWindow(kind, typeof req.body?.query === 'string' ? req.body.query : undefined) : false;
    res.json({ ok: true, opened, url: `http://${host}:${port}/${kind}` });
  });
}

export async function startServer(config: AppConfig, runtime: BrowserRuntime, challenges: ChallengeBroker, hooks: ServerHooks = {}) {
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
    if (config.server.port && req.get('host') !== expectedHost) { res.status(403).json({ error: 'Unexpected Host for loopback service' }); return; }
    if (req.path === '/mcp' && req.get('origin') && req.get('origin') !== `http://${expectedHost}`) {
      res.status(403).json({ error: 'Cross-origin MCP request refused' }); return;
    }
    next();
  });
  const taskCleanup = new Map<string, Promise<number[]>>();
  tasks.prependListener('finished', (task, closeTabs?: boolean) => {
    // Capture held/help tabs before the task's help listener cancels its requests.
    const cleanup = (closeTabs ?? config.taskSettings?.tidyOnFinish) ? runtime.tidyTask(task.id) : Promise.resolve([]);
    const pending = cleanup.finally(() => { runtime.releaseTask(task.id); taskCleanup.delete(task.id); });
    taskCleanup.set(task.id, pending);
  });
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
  attachTaskApi(app, { config, tasks, help, runtime, hooks, skills, cleanup: id => taskCleanup.get(id) });

  const identities = new IdentityRegistry();
  const mcpOptions = { identities, assumptions: config.insights, tasks, help, skills, windows: hooks.windows, desktop: !!hooks.humanHelp };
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
  const sweeper = setInterval(() => {
    tasks.expire((config.taskSettings?.idleEndMinutes ?? 15) * 60_000);
    for (const id of identities.expire()) closeSession(id);
  }, 5_000);
  sweeper.unref();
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
  app.get('/health', (_req, res) => res.json({ ok: true, mcp: '/mcp', audit: '/audit' }));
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
  // Memory of the runtime process itself, for diagnostics and the memory benchmark.
  if (process.env.WAYMARK_MEMORY_BENCH === '1' && process.versions.electron) {
    const { app: electron, webContents } = await import('electron');
    app.get('/api/memory/benchmark', (_req, res) => {
      const processes = electron.getAppMetrics().map(({ type, memory }) => ({
        type, workingSetKiB: memory.workingSetSize, privateKiB: memory.privateBytes ?? null
      }));
      res.json({ processes, main: process.memoryUsage(), webContents: webContents.getAllWebContents().length, tables: {
        pages: runtime.pageCount(), ownership: runtime.tabOwnership.size, refPages: runtime['refs'].size,
        refs: [...runtime['refs'].values()].reduce((n, refs) => n + refs.size, 0), hashes: runtime['snapshotHashes'].size,
        notices: runtime['notices'].size, idleNotices: runtime['idleNotices'].size, work: runtime['work'].size,
        cdp: runtime['fittedPages'].size, tombstones: runtime['tombstones'].size, sessions: sessions.size,
        tasks: tasks['tasks'].size, bindings: tasks['bindings'].size, groups: tasks['groups'].size,
        recentPages: tasks['recentPage'].size, recentEvents: runtime.audit['recent'].length, auditWindows: runtime.audit['cache'].size
      } });
    });
  }
  app.get('/api/memory', (_req, res) => {
    const usage = process.memoryUsage();
    const toMB = (bytes: number) => Math.round(bytes / 104857.6) / 10;
    res.json({
      pid: process.pid, rssMB: toMB(usage.rss), heapUsedMB: toMB(usage.heapUsed), heapTotalMB: toMB(usage.heapTotal), externalMB: toMB(usage.external), arrayBuffersMB: toMB(usage.arrayBuffers),
      spaces: Object.fromEntries(v8.getHeapSpaceStatistics().map(space => [space.space_name, { sizeMB: toMB(space.space_size), usedMB: toMB(space.space_used_size) }])),
      pages: runtime.pageCount()
    });
  });
  app.get('/api/identity', (req, res) => {
    const actor = identities.resolve({ headers: req.headers as Record<string, string>, url: new URL(req.originalUrl, 'http://local') });
    res.json({ ...actor, label: agentLabel(actor.agent) });
  });
  app.get('/api/audit/screens/:name', (req, res) => {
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
    res.json({
      session: runtime.audit.getSession(), paused: runtime.isPaused(), busy: runtime.busyCount(), tabs: runtime.pageCount(), degraded: runtime.isDegraded(), version,
      uiLanguage: config.uiLanguage,
      clipboardProvider: runtime.getClipboardProviderId(), ambientMouse: runtime.getAmbientMouseState(),
      slots: runtime.slots(),
      lastActionAt: latest?.timestamp ?? null,
      // Lets the side panel skip re-reading the timeline when nothing new was written.
      sequence: runtime.audit.list(1)[0]?.sequence ?? 0,
      agentSequence: latest?.sequence ?? 0,
      todayActions: runtime.audit.todayActions(),
      activeAgents: [...recentAgents.entries()].map(([agent, at]) => ({ agent, label: agentLabel(agent), lastCallAt: at })),
      challenges: challenges.list().slice(0, 30), mcp: `http://${config.server.host}:${config.server.port}/mcp`
    });
  });
  app.post('/api/control', (req, res) => {
    if (typeof req.body?.paused !== 'boolean') { res.status(400).json({ error: 'paused must be boolean' }); return; }
    runAs(LOCAL_UI_ACTOR, () => runtime.setPaused(req.body.paused));
    res.json({ ok: true, paused: runtime.isPaused() });
  });
  app.get('/api/audit/events/:id', (req, res) => {
    const item = runtime.audit.get(req.params.id);
    if (!item) res.status(404).json({ error: 'not found' }); else res.json(item);
  });
  const settings = () => {
    const ambientMouse = runtime.getAmbientMouseState();
    const profiles = profileSettings(config);
    return {
      uiLanguage: config.uiLanguage, clipboardProvider: runtime.getClipboardProviderId(), ambientMouse,
      ambientMouseEnabled: ambientMouse.enabled, slots: runtime.slots(), ...config.taskSettings,
      profiles: [...profiles.profiles.values()].map(({ name, label, color, proxy }) => {
        const route = proxy ?? profiles.fallback;
        return { name, label, color, proxy: route.kind === 'proxy' ? route.scheme + '://' + route.host + ':' + route.port : route.kind };
      })
    };
  };
  app.get('/api/settings', (_req, res) => res.json(settings()));
  app.post('/api/settings', (req, res) => runAs(LOCAL_UI_ACTOR, () => {
    try {
      const uiLanguage = req.body?.uiLanguage;
      const nextSettings = taskSettings(req.body, config.taskSettings, true);
      if (uiLanguage !== undefined && !languageCodes.includes(uiLanguage)) throw new Error('Unsupported UI language');
      if (req.body?.clipboardProvider !== undefined) runtime.setClipboardProvider(String(req.body.clipboardProvider));
      if (typeof req.body?.ambientMouseEnabled === 'boolean') runtime.setAmbientMouseEnabled(req.body.ambientMouseEnabled);
      if (typeof req.body?.pointerProvider === 'string') runtime.setSlot('pointer', req.body.pointerProvider);
      for (const [slot, value] of Object.entries(req.body?.slots ?? {})) {
        if (!(CAPABILITY_SLOTS as readonly string[]).includes(slot) || typeof value !== 'string') throw new Error(`Unknown slot ${slot}`);
        runtime.setSlot(slot as CapabilitySlot, value);
      }
      const path = fromRoot(config.settingsFile);
      mkdirSync(dirname(path), { recursive: true });
      const current = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
      Object.assign(current, nextSettings);
      if (current.tasks) Object.assign(current.tasks, { closeTabsOnEnd: nextSettings.tidyOnFinish, idleEndMinutes: nextSettings.idleEndMinutes, forbidCrossTask: nextSettings.forbidCrossTask });
      current.uiLanguage = uiLanguage ?? config.uiLanguage;
      const slots = runtime.slots();
      current.capabilities = { ...current.capabilities, clipboard: slots.clipboard.active, pointer: slots.pointer.active, keyboard: slots.keyboard.active, pacing: slots.pacing.active, idle: slots.idle.active, challengeOcr: slots.ocr.active };
      current.browser = { ...current.browser, ambientMouse: { ...current.browser?.ambientMouse, enabled: runtime.getAmbientMouseState().enabled } };
      writeFileSync(path, JSON.stringify(current, null, 2));
      config.uiLanguage = current.uiLanguage;
      config.taskSettings = nextSettings;
      hooks.settingsChanged?.();
      res.json({ ok: true, ...settings() });
    } catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : String(error) }); }
  }));
  app.get('/api/challenges', (_req, res) => res.json(challenges.list()));
  // For the takeover card only: what the page declares about its controls, as counts (src/browser/declaredControls.ts).
  app.get('/api/challenges/:id/controls', async (req, res) => {
    let job;
    try { job = challenges.get(req.params.id); }
    catch (error) { res.status(404).json({ error: error instanceof Error ? error.message : String(error) }); return; }
    const statusNow = () => { try { return challenges.get(req.params.id).status; } catch { return undefined; } };
    const { status, body } = await controlsForTakeover(job, pageId => runtime.getPage(pageId), statusNow);
    res.status(status).json(body);
  });
  for (const action of ['human_start', 'human_complete', 'cancel'] as const) {
    app.post(`/api/challenges/:id/${action}`, async (req, res) => {
      try { res.json(await runAs(LOCAL_UI_ACTOR, () => challenges.command(action, req.params.id, 'Updated from local audit cockpit'))); }
      catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : String(error) }); }
    });
  }

  return new Promise<{ close: () => Promise<void> }>((resolvePromise, reject) => {
    const http = app.listen(config.server.port, config.server.host, () => {
      console.log(`Waymark MCP: http://${config.server.host}:${config.server.port}/mcp`);
      console.log(`Waymark audit: http://${config.server.host}:${config.server.port}/audit`);
      console.log(`Waymark agents: http://${config.server.host}:${config.server.port}/agents  insights: /insights`);
      resolvePromise({ close: async () => {
        clearInterval(sweeper);
        for (const id of [...sessions.keys()]) closeSession(id);
        for (const task of tasks.active()) tasks.finish(task.id, 'done');
        await Promise.allSettled(taskCleanup.values());
        await new Promise<void>(resolveClose => { http.close(() => resolveClose()); http.closeAllConnections(); });
      } });
    });
    http.once('error', error => { clearInterval(sweeper); reject(error); });
  });
}

/** Idle behaviour (pointer drift, idle clicks, scrolls and visits) is kept out of the agent's activity counts. */
function isIdle(action: string): boolean { return action === 'mouse.ambient' || action.startsWith('idle.'); }
