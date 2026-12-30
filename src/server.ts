import express, { type Request, type Response } from 'express';
import { pageZone, readerSettings } from './core/readerClock.js';
import { onTheirClock } from './http/readerClock.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { AppConfig } from './types.js';
import { BrowserRuntime } from './browser/BrowserRuntime.js';
import { ChallengeBroker } from './challenge/ChallengeBroker.js';
import type { StartupListener } from './http/startupListener.js';
import { sendStoredFile } from './http/storedFile.js';
import { createMcpServer, type McpOptions } from './mcp/server.js';
import { handleMuxedRequest } from './mcp/sessionMux.js';
import { introduceAgain, type McpSession, type SavedSession } from './mcp/sessions.js';
import { dashboardHtml } from './web/dashboard.js';
import { OWN_PICTURES } from './web/console.js';
import { mountConsole } from './web/consoleRoutes.js';
import { mountPlaza } from './web/plazaRoutes.js';
import { plazaOf } from './ecosystem/plaza/service.js';
import { mountRecipes } from './web/recipeRoutes.js';
import { existingRecipes } from './ecosystem/recipes/service.js';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeLanguage } from './i18n.js';
import { randomUUID } from 'node:crypto';
import { runtimeBuildInfo } from './core/buildInfo.js';
import { attachMemoryApi } from './http/memory.js';
import { readBody } from './http/requestBody.js';
import { answerFailures } from './http/failures.js';
import { attachCopilotApi } from './http/copilotApi.js';
import { attachProfileMemoryApi } from './http/profileMemoryApi.js';
import { attachSitePermissionsApi } from './http/sitePermissionsApi.js';
import { attachCdpLeaseApi } from './http/cdpLeaseApi.js';
import { attachProvenanceApi } from './http/provenanceApi.js';
import { attachProfileApi, consoleChallenges } from './http/profileApi.js';
import { closeProfileStore } from './browser/session/ProfileLifecycle.js';
import { attachSettingsApi } from './http/settingsApi.js';
import { attachAssistantApi } from './http/assistantApi.js';
import { ASSISTANT_NAME } from './http/assistantTools.js';
import { leaveForNext, type InstanceRecord } from './http/handover.js';
import { attachLifecycleApi } from './http/lifecycleApi.js';
import { instanceDesk } from './http/instanceDesk.js';
import { doctorHealth, engineHealth } from './http/doctorApi.js';
import { isolationReport } from './profiles.js';
import { attachHealthApi } from './http/healthApi.js';
import { attachSecretsApi } from './http/secretsApi.js';
import { attachBackupApi } from './http/backupApi.js';
import { attachSyncApi } from './http/syncApi.js';
import { attachUiAndLifecycleApi } from './http/uiConfigApi.js';
import { AccessControl } from './http/accessControl.js';
import { jobKey, ownerOf, sharedKey } from './http/caller.js';
import { programReach } from './http/programReach.js';
import { requestedToolProfile } from './mcp/toolProfiles.js';
import { attachAccessApi } from './http/accessApi.js';
import { actorAuth, type Principal } from './core/auth/policy.js';
import { TokenStore } from './core/auth/tokenStore.js';
import { instanceId } from './core/instanceId.js';
import { fromRoot } from './config.js';
import type { UiConfigStore } from './core/uiConfig.js';
import { connectionOptions, identify, IdentityRegistry, LOCAL_UI_ACTOR, runAs, agentLabel, normalizeAgent, underItsName } from './audit/Actor.js';
import { agentOf } from './insights/Insights.js';
import { agentsHtml } from './web/agents.js';
import { insightsHtml } from './web/insights.js';
import { type Socket } from 'node:net';
import { resolve } from 'node:path';
import { activeTask, identifyTaskClient, TaskStore } from './tasks/TaskStore.js';
import { HumanHelp } from './tasks/HumanHelp.js';
import { attachTabsApi } from './http/tabsApi.js';
import { attachDownloadsApi } from './http/downloadsApi.js';
import { attachTaskApi } from './tasks/api.js';
import { withToolProfile } from './tasks/clientAddress.js';
import { attachNetlogApi } from './http/netlogApi.js';
import { attachNetworkApi } from './http/networkApi.js';
import { attachNotifications } from './http/notificationsApi.js';
import { attachBulkApi } from './http/bulkApi.js';
import { tellChanges } from './http/changes.js';
import { attachInstancesApi } from './http/instancesApi.js';
import { attachWindowApi } from './http/windowApi.js';
import { attachSchedules } from './http/schedules.js';
import { attachStorageApi } from './http/storageApi.js';
import { attachUpdatesApi } from './http/updatesApi.js';
import { taskSettings } from './tasks/settings.js';
import type { Actor } from './audit/Actor.js';
import { ProfileMemory } from './tasks/ProfileMemory.js';
import { SkillStore, skillDirectory } from './tasks/skills.js';
import type { ServerHooks } from './core/ports.js';
export type { ServerHooks };

const { version } = runtimeBuildInfo();
const SWEEP_MS = 5_000;
const SLEEP_GAP_MS = 30_000;
const initMessage = (body: unknown) => (Array.isArray(body) ? body : [body]).find(message => (message as { method?: string })?.method === 'initialize') as { params?: { clientInfo?: { name?: string; version?: string } } } | undefined;

/**
 * The key of a job (#187). A script that opens a connection for every call names its job, and all of them are one task.
 * Such a task does not end with a connection but when no call has come for the idle time. One token cannot name the job of another.
 */
const isJob = (key: string): boolean => key.startsWith('job:'), jobOf = (key: string): string => key.slice(key.indexOf(':', 4) + 1);

function trackTaskCleanup(config: AppConfig, tasks: TaskStore, runtime: BrowserRuntime) {
  const taskCleanup = new Map<string, Promise<number[]>>();
  tasks.keepIdle = () => config.taskSettings?.tidyOnIdle === false;
  tasks.prependListener('finished', (task, closeTabs?: boolean) => {
    runtime.keepHeldTabs?.(task.id);
    // tidyOnIdle off: a task that only went quiet keeps its tabs and the session's place in them, and the same
    // session resumes it (TaskStore.connect). For scripts that rest longer than idleEndMinutes between steps.
    if (task.status === 'idle' && closeTabs === undefined && tasks.keepIdle()) { runtime.releaseTask(task.id, true); return; }
    // Capture held/help tabs before the task's help listener cancels its requests.
    const cleanup = (closeTabs ?? config.taskSettings?.tidyOnFinish) ? runtime.tidyTask(task.id) : Promise.resolve([]);
    const pending = cleanup.finally(() => { runtime.releaseTask(task.id); taskCleanup.delete(task.id); });
    taskCleanup.set(task.id, pending);
  });
  return {
    get: (id: string) => taskCleanup.get(id),
    async drain() {
      await Promise.allSettled(taskCleanup.values());
      await tasks.flush();
    }
  };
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

/**
 * The cockpit is only ever a top-level page. Refusing to be framed keeps a page the agent opens from embedding the
 * settings and driving them with same-origin requests.
 */
function refuseFraming(res: Response): void {
  res.set('X-Frame-Options', 'DENY');
  res.set('Content-Security-Policy', `frame-ancestors 'none'; ${OWN_PICTURES}`);
}

/**
 * How long an idle connection stays open; Node's own 5 s end it between two steps of an agent (#177). Clients read it from
 * the Keep-Alive header; cli/src/waymark_browser/sdk.py has the same number for an answer without one.
 */
export const KEEP_ALIVE_MS = 60_000;

/** Cross-origin pages already failed the access check. A plain form still must not write to the JSON API. It cannot send DELETE, which mostly has no body whose kind could be named. */
function requireJson(req: Request, res: Response, next: express.NextFunction) {
  const kind = req.is('application/json'), bare = kind === null && req.method === 'DELETE';
  if (req.method !== 'GET' && !kind && !bare) { res.status(415).json({ error: 'Use application/json' }); return; }
  next();
}

export async function startServer(config: AppConfig, runtime: BrowserRuntime, challenges: ChallengeBroker, hooks: ServerHooks & { resumed?: InstanceRecord } = {}, listener?: StartupListener) {
  const app = express();
  if (!['127.0.0.1', 'localhost', '::1'].includes(config.server.host)) throw new Error('Waymark HTTP must bind to loopback.');
  config.uiLanguage = normalizeLanguage(config.uiLanguage);
  config.taskSettings = taskSettings(config.taskSettings);
  const tasks = await TaskStore.open(config.taskDirectory ?? resolve(dirname(runtime.audit.root), 'tasks'), Date.now,
    () => config.uiLanguage?.startsWith('zh') ? '\u6d4f\u89c8' : 'Browsing', hooks.resumed?.tasks);
  const help = new HumanHelp(tasks);
  runtime.tasks = tasks;
  runtime.humanHelp = help;
  challenges.bindHumanHelp?.();
  if (hooks.resumed) { help.recall(hooks.resumed.help); challenges.recall(hooks.resumed.challenges); }
  const access = createAccess(config, runtime);
  app.use((_req, res, next) => { refuseFraming(res); next(); });
  app.use(access.guard);
  const taskCleanup = trackTaskCleanup(config, tasks, runtime);
  app.use(readBody());
  app.use(access.enter, onTheirClock);
  app.use('/api', requireJson);
  const skills = new SkillStore(skillDirectory(runtime.audit.root, config.taskDirectory), runtime.audit);
  const sse = attachTaskApi(app, { config, tasks, help, runtime, hooks, skills, cleanup: id => taskCleanup.get(id) }); const changes = tellChanges(app, runtime.audit, sse, hooks); hooks = changes.hooks;
  const uiServices = attachUiAndLifecycleApi(app, { config, runtime, hooks, sse });
  const live = attachCopilotApi(app, config, runtime, help, access);
  const identities = new IdentityRegistry();
  identities.recall(hooks.resumed?.callers ?? []);
  const mcpOptions: McpOptions = { identities, assumptions: config.insights, tasks, help, skills, memory: new ProfileMemory(config, runtime.audit), windows: hooks.windows, desktop: !!hooks.humanHelp, behaviorTracker: uiServices.behaviorTracker, schedules: () => schedules.service };
  const sessions = new Map<string, McpSession>();
  /** Sessions of the Waymark before this one (#142): each opens again with its client's next request. */
  const waiting = new Map(hooks.resumed?.sessions.map(saved => [saved.id, saved])), opening = new Map<string, Promise<unknown>>();
  const sockets = new WeakMap<Socket, Map<string, string>>();
  const legacyClientInfo = new WeakMap<Socket, Map<string, { name?: string; version?: string }>>();
  const actorFor = (key: string, info?: { name?: string; version?: string }, cli?: string, stateful = false, isolation: Actor['isolation'] = 'per-connection', principal?: Principal): Actor => {
    const auth = actorAuth(principal);
    const client = identifyTaskClient(info, cli);
    const task = tasks.connect(key, client, stateful, isolation === 'shared-stateless'); if (isJob(key)) tasks.nameJob(task.id, jobOf(key));
    return {
      agent: client.kind === 'cli' ? 'waymark-cli' : client.kind === 'unknown' ? normalizeAgent(info?.name) ?? 'unknown' : client.kind,
      source: client.kind === 'cli' ? 'declared' : info ? 'mcp-client' : 'unknown',
      session: key, sessionSource: stateful ? 'mcp-session' : 'fingerprint',
      transport: client.kind === 'cli' ? 'cli' : stateful ? 'mcp-session' : 'mcp-http',
      client: client.kind === 'cli' ? { name: 'waymark-cli', version: client.version } : info?.name ? { name: info.name, version: info.version } : undefined,
      taskId: task.id, isolation, ...(auth ? { auth } : {})
    };
  };
  const closeSession = (id: string) => closeMcpSession(id, sessions, identities, tasks);
  const sessionParts: SessionParts = { runtime, challenges, mcpOptions, identities, sessions, legacyClientInfo, actorFor, closeSession };
  /** A session answers only the token that opened it; to any other it does not exist, and the client initializes again. */
  const ownSession = async (req: Request, id: string): Promise<McpSession | undefined> => {
    const principal = access.principalOf(req), owner = ownerOf(principal), saved = waiting.get(id);
    if (saved?.owner === owner) { waiting.delete(id); opening.set(id, openSession(sessionParts, { req, principal, saved }).finally(() => opening.delete(id))); }
    await opening.get(id);
    return sessions.get(id)?.owner === owner ? sessions.get(id) : undefined;
  };
  attachAccessApi(app, { config, access, audit: runtime.audit, settingsChanged: hooks.settingsChanged, ended: owner => { live.revoke(owner); for (const [id, entry] of [...sessions]) if (entry.owner === owner) closeSession(id); } });
  const sweeper = startSweeper(tasks, identities, () => (config.taskSettings?.idleEndMinutes ?? 15) * 60_000, closeSession);
  app.post('/mcp', async (req, res) => {
    // An agent is here (connecting, listing tools or acting): have the OCR model ready before it meets a CAPTCHA.
    (challenges as { prepare?: (reason?: 'agent') => void }).prepare?.('agent');
    const sessionId = req.get('mcp-session-id');
    const principal = access.principalOf(req), owner = ownerOf(principal), toolProfile = requestedToolProfile(req.get('x-waymark-tool-profile'), req.query.profile), job = jobKey(req, owner);
    const known = sessionId ? await ownSession(req, sessionId) : undefined;
    if (known) {
      identities.noteSession(sessionId!);
      const task = tasks.forSession(known.key);
      if (task && activeTask(task)) tasks.touch(task.id);
      await handleMuxedRequest(known.transport, req, res, req.body); return;
    }
    if (sessionId) {
      res.status(404).json({ jsonrpc: '2.0', id: req.body?.id ?? null, error: { code: -32001, message: 'Unknown MCP session; initialize again.' } });
      return;
    }
    const initializing = initMessage(req.body);
    if (!initializing) {
      const cli = req.get('x-waymark-client');
      const explicit = req.get('x-waymark-session')?.slice(0, 160);
      const keyType = sharedKey(req, owner);
      let connection = sockets.get(req.socket);
      if (!connection) {
        connection = new Map();
        sockets.set(req.socket, connection);
        req.socket.once('close', () => { for (const key of connection!.values()) { identities.forgetSession(key); tasks.disconnect(key); } });
      }
      const info = req.get('x-waymark-stateless') === '1' ? legacyClientInfo.get(req.socket)?.get(req.get('user-agent') ?? '') : undefined;
      const fingerprint = JSON.stringify([req.get('user-agent'), cli, info?.name, info?.version, ...(owner ? [owner] : [])]);
      let key = keyType ?? connection.get(fingerprint);
      if (!key) { key = randomUUID(); connection.set(fingerprint, key); }
      const actor = noteProgram(tasks, actorFor(key, info, cli, false, keyType ? 'shared-stateless' : 'per-connection', principal), req, job ? undefined : explicit);
      const server = createMcpServer(runtime, challenges, { ...mcpOptions, principal, toolProfile, actor: () => ({ ...actor, taskId: tasks.forSession(key)?.id }) });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => { void transport.close(); void server.close(); });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      return;
    }
    const { transport } = await openSession(sessionParts, { req, principal, saved: { key: job ?? randomUUID(), owner, initialize: initializing, cli: req.get('x-waymark-client'), toolProfile, ...(job ? { stateless: true } : {}) } });
    await transport.handleRequest(req, res, req.body);
  });
  app.get('/mcp', async (req, res) => {
    const id = req.get('mcp-session-id') ?? '';
    const known = await ownSession(req, id);
    if (known) {
      // The SDK allows one standalone stream per session; listen before it starts piping the response.
      res.once('close', () => { if (res.headersSent && res.statusCode === 200 && !res.writableEnded) closeSession(id); });
      await known.transport.handleRequest(req, res);
      return;
    }
    res.status(405).json({ error: 'Use POST for MCP requests' });
  });
  app.delete('/mcp', async (req, res) => {
    const known = await ownSession(req, req.get('mcp-session-id') ?? '');
    if (known) { await known.transport.handleRequest(req, res); return; }
    res.status(404).json({ error: 'Unknown MCP session' });
  });
  app.get('/health', (req, res) => { const b = { ...runtimeBuildInfo(), access: access.mode, ...access.proof(req) }; res.status(hooks.ready && !hooks.ready() ? 503 : 200).json(hooks.ready && !hooks.ready() ? { ok: false, starting: true, ...b } : { ok: true, mcp: '/mcp', audit: '/audit', ...b, ...doctorHealth(config), ...engineHealth(config) }); });
  attachConsolePages(app, config);
  attachProvenanceApi(app, config, runtime);
  await attachMemoryApi(app, runtime, tasks, sessions);
  attachAuditAndStatusRoutes(app, { config, runtime, challenges, hooks, identities, uiConfigStore: uiServices.uiConfigStore });
  const cdpLeases = attachCdpLeaseApi(app, { runtime, tasks, identities });
  attachTabsApi(app, runtime, tasks, { window: Boolean(hooks.focusWindow) || !config.browser.headless, focus: hooks.focusWindow }); attachDownloadsApi(app, { runtime, tasks, changed: () => sse.emit('downloads', {}), showFile: hooks.showFile }); attachProfileApi(app, runtime); attachProfileMemoryApi(app, mcpOptions.memory!); attachSitePermissionsApi(app, config, runtime.audit); attachNetworkApi(app, runtime); attachNetlogApi(app, runtime, tasks); attachHealthApi(app, runtime); attachSecretsApi(app, config, runtime.audit); attachBackupApi(app, config, runtime.audit); const sync = attachSyncApi(app, { config, runtime, sse, hooks });
  const settings = attachSettingsApi(app, { config, runtime, challenges, sse, hooks });
  mountPlaza(app, { runtime, challenges, principalOf: req => access.principalOf(req) });
  const schedules = attachSchedules(app, config, runtime, tasks, challenges);
  mountRecipes(app, { runtime, challenges, principalOf: req => access.principalOf(req), scheduler: 'store' in schedules ? schedules : undefined, reach: programReach(config, access, () => config.server.port || bound) });
  const bulk = attachBulkApi(app, { runtime, tasks, schedules: 'store' in schedules ? schedules : undefined, changed: () => sse.emitSummary() }), notifications = attachNotifications(app, { config, runtime, tasks, help, hooks, schedules: 'store' in schedules ? schedules : undefined });
  attachInstancesApi(app, { audit: runtime.audit, port: req => config.server.port || req.socket.localPort || 0, counted: { tasks, help, plans: () => 'store' in schedules ? schedules.store.standing() : [], requests: () => plazaOf(runtime, challenges).registry.requests() }, shown: hooks.windowShown }); let left = false, bound = 0;
  const assistant = await attachAssistantApi(app, { config, runtime, challenges, tasks, sse, mcpOptions, confirms: settings.confirms, clients: () => sessions.size,
    plans: () => 'store' in schedules ? schedules.store.standing() : [], principalOf: req => access.principalOf(req),
    actor: (key, principal) => actorFor(key, { name: ASSISTANT_NAME, version }, undefined, true, 'per-connection', principal) }), storage = attachStorageApi(app, { config, runtime, tasks, runs: 'store' in schedules ? schedules.store : undefined, conversations: assistant.conversations });
  const lifecycle = { config, runtime, challenges, help, runningSchedules: () => schedules.running(), backgroundWork: () => ({
    automation: existingRecipes(runtime)?.runningUnscheduled() ?? 0, assistant: assistant.running(), bulk: bulk.list().filter(job => !job.endedAt).length
  }) };
  mcpOptions.instance = instanceDesk({ ...lifecycle, settings, updates: attachUpdatesApi(app, config) });
  const leave = async (seconds?: number) => {
    left = true;
    return leaveForNext({ config, runtime, tasks, help, challenges, identities, sessions: () => [...waiting.values(), ...[...sessions.values()].map(savedSession)] }, seconds);
  };
  attachLifecycleApi(app, { ...lifecycle, quit: hooks.quit, windowReturns: hooks.windowReturns, leave }); answerFailures(app);
  const dispose = async (started: boolean) => {
    clearInterval(sweeper);
    notifications.close(); changes.close(); storage.close(); sync?.stop();
    try {
      await assistant.close(); await bulk.stop(); await schedules.stop(); await cdpLeases.close();
      if (started) {
        for (const id of [...sessions.keys()]) closeSession(id);
        // Tasks go on in the next process when the browsers were left to it.
        if (!left) for (const task of tasks.active()) tasks.finish(task.id, 'done');
        await taskCleanup.drain();
      }
      await uiServices.dispose();
    } finally { live.close(); access.close(); await existingRecipes(runtime)?.collecting.close(); closeProfileStore(config); }
  };
  const http = await bindServer(app, config.server, listener, live).catch(async error => { await dispose(false); throw error; }); bound = (http.address() as { port: number } | null)?.port ?? 0;
  notifications.resumed(); schedules.start(Boolean(process.env.WAYMARK_RUN_ID));
  console.log(`Waymark MCP: http://${config.server.host}:${config.server.port}/mcp  audit: /audit  agents: /agents  insights: /insights`);
  return { close: async () => {
    const closed = new Promise<void>(done => http.close(() => done()));
    try { await dispose(true); } finally { http.closeAllConnections(); await closed; }
  } };
}

function bindServer(app: express.Express, { host, port }: AppConfig['server'], listener: StartupListener | undefined, live: ReturnType<typeof attachCopilotApi>) {
  return new Promise<ReturnType<StartupListener>>((resolve, reject) => {
    const ready = (error?: Error) => error ? reject(error) : queueMicrotask(() => resolve(http));
    const http = Object.assign(listener ? listener(app, ready) : app.listen(port, host, ready), { keepAliveTimeout: KEEP_ALIVE_MS });
    live.attach(http);
    http.once('error', reject);
  });
}

interface SessionParts {
  runtime: BrowserRuntime; challenges: ChallengeBroker; mcpOptions: McpOptions; identities: IdentityRegistry; sessions: Map<string, McpSession>;
  legacyClientInfo: WeakMap<Socket, Map<string, { name?: string; version?: string }>>;
  actorFor: (key: string, info?: { name?: string; version?: string }, cli?: string, stateful?: boolean, isolation?: Actor['isolation'], principal?: Principal) => Actor;
  closeSession: (id: string) => void;
}

function closeMcpSession(id: string, sessions: Map<string, McpSession>, identities: IdentityRegistry, tasks: TaskStore): void {
  const entry = sessions.get(id);
  if (!entry) return;
  sessions.delete(id);
  identities.forgetSession(id);
  identities.forgetSession(entry.key);
  if (!isJob(entry.key)) tasks.disconnect(entry.key);
  void entry.transport.close().catch(() => undefined);
  void entry.server.close().catch(() => undefined);
}

/** A caller without a name goes by the number of its program, so when that has ended nobody comes back under it (#319). */
function noteProgram(tasks: TaskStore, actor: Actor, req: Request, session: string | undefined): Actor {
  const { program } = connectionOptions(req.headers);
  if (program && actor.taskId && new RegExp(`^terminal-${program.pid}(?:-|$)`).test(session ?? '')) tasks.ranBy(actor.taskId, program.pid);
  return actor;
}

type InitializeMessage = { params?: { clientInfo?: { name?: string; version?: string } } };

/** A new MCP session, or with an `id` the one a client had with the Waymark before this one. */
async function openSession(parts: SessionParts, { req, principal, saved }: { req: Request; principal: Principal; saved: Omit<SavedSession, 'id'> & { id?: string } }): Promise<{ transport: StreamableHTTPServerTransport }> {
  const { runtime, challenges, identities, sessions, legacyClientInfo, actorFor } = parts, { key, owner, cli, toolProfile, stateless } = saved;
  const server = createMcpServer(runtime, challenges, { ...parts.mcpOptions, principal, toolProfile, actor: () => actorFor(key, server.server.getClientVersion(), cli, !stateless, stateless ? 'shared-stateless' : undefined, principal) });
  const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => saved.id ?? randomUUID(),
    onsessioninitialized: id => {
      sessions.set(id, { ...saved, id, transport, server });
      identities.noteSession(id);
      const info = server.server.getClientVersion() ?? (saved.initialize as InitializeMessage).params?.clientInfo;
      if (info && req.get('x-waymark-stateless') === '1') {
        const byUserAgent = legacyClientInfo.get(req.socket) ?? new Map();
        byUserAgent.set(req.get('user-agent') ?? '', info);
        legacyClientInfo.set(req.socket, byUserAgent);
      }
      const actor = underItsName(actorFor(key, info, cli, !stateless, stateless ? 'shared-stateless' : undefined, principal), identify({ headers: req.headers, query: req.query }));
      runtime.audit.record({ action: 'agent.connected', status: 'info', actor, detail: { client: info, ...(saved.id ? { resumed: true } : {}) } });
    },
    onsessionclosed: id => parts.closeSession(id)
  });
  server.server.oninitialized = () => {
    const id = transport.sessionId;
    if (!id) return;
    const client = server.server.getClientVersion();
    identities.noteSession(id, client ? { name: client.name, version: client.version } : undefined);
  };
  await server.connect(transport);
  if (saved.id && !await introduceAgain(transport, saved.initialize).catch(() => false)) parts.closeSession(saved.id);
  return { transport };
}

const savedSession = ({ id, key, owner, initialize, cli, toolProfile, stateless }: McpSession): SavedSession => ({ id, key, owner, initialize, cli, toolProfile, stateless });

/** Tokens belong to this Waymark's data, like its schedules, and are kept beside them. */
function createAccess(config: AppConfig, runtime: BrowserRuntime): AccessControl {
  const root = config.taskDirectory ?? resolve(dirname(runtime.audit.root), 'tasks');
  return new AccessControl(config, runtime.audit, new TokenStore(join(root, `access-${instanceId(fromRoot(config.browser.userDataDir))}.sqlite`)));
}

function attachConsolePages(app: express.Express, config: AppConfig) {
  const labelsPath = join(dirname(fileURLToPath(import.meta.url)), 'app', 'shell', 'labels.js');
  app.get('/assets/labels.js', (_req, res) => res.type('application/javascript').send(readFileSync(labelsPath, 'utf8')));
  for (const name of ['i18n.cjs', 'home.js', 'dashboard.js', 'agents.js', 'insights.js', 'charts.js']) {
    app.get(`/assets/${name}`, (_req, res) => res.type('application/javascript').send(readFileSync(join(dirname(labelsPath), name), 'utf8')));
  }
  app.get('/', (_req, res) => res.redirect('/home'));
  mountConsole(app, config);
  app.get(['/agents', '/legacy/agents'], (_req, res) => res.type('html').send(agentsHtml(config.uiLanguage, pageZone(config))));
  app.get(['/insights', '/legacy/insights'], (_req, res) => res.type('html').send(insightsHtml(config.uiLanguage)));
  app.get(['/audit', '/legacy/audit'], (_req, res) => res.type('html').send(dashboardHtml(config.uiLanguage, pageZone(config))));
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
    res.set('Cache-Control', 'private, max-age=86400');
    sendStoredFile(res, path);
  });
  app.post('/api/audit/prune', async (req, res) => {
    try { res.json(await runAs(LOCAL_UI_ACTOR, () => runtime.audit.prune(Number(req.body?.days), req.body?.dryRun !== false))); }
    catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : String(error) }); }
  });
  attachWindowApi(app, config.server, hooks, runtime);
  app.get('/api/audit/events', async (req, res) => {
    const limit = Number(req.query.limit) || 100;
    const includeAmbient = req.query.ambient !== '0';
    const action = typeof req.query.action === 'string' && req.query.action ? req.query.action : undefined;
    const status = typeof req.query.status === 'string' && req.query.status ? req.query.status : undefined;
    const q = typeof req.query.q === 'string' ? req.query.q.toLowerCase() : '';
    const agent = typeof req.query.agent === 'string' && req.query.agent ? req.query.agent : undefined;
    const session = typeof req.query.session === 'string' && req.query.session ? req.query.session : undefined;
    const includeCalls = req.query.calls === '1';
    res.json(await runtime.audit.latest(limit, event =>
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
      version, uiLanguage: config.uiLanguage, ...readerSettings(config), uiConfig: uiConfigStore.get(),
      clipboardProvider: runtime.getClipboardProviderId(), ambientMouse: runtime.getAmbientMouseState(),
      slots: runtime.slots(), ocrHealth, isolation: (() => { try { return isolationReport(config); } catch { return {}; } })(),
      lastActionAt: latest?.timestamp ?? null,
      sequence: runtime.audit.list(1)[0]?.sequence ?? 0,
      agentSequence: latest?.sequence ?? 0,
      todayActions: runtime.audit.todayActions(),
      activeAgents: [...recentAgents.entries()].map(([agent, at]) => ({ agent, label: agentLabel(agent), lastCallAt: at })),
      challenges: consoleChallenges(challenges.list(), pageId => hooks.tabOfPage?.(pageId) ?? runtime.shellTabOf(pageId)), mcp: withToolProfile(`http://${config.server.host}:${config.server.port}/mcp`)
    });
  });
  app.get('/api/audit/events/:id', async (req, res) => {
    const item = await runtime.audit.get(req.params.id);
    if (!item) res.status(404).json({ error: 'not found' }); else res.json(item);
  });
}

/** Idle behaviour (pointer drift, idle clicks, scrolls and visits) is kept out of the agent's activity counts. */
function isIdle(action: string): boolean { return action === 'mouse.ambient' || action.startsWith('idle.'); }
