import { dirname, join, resolve } from 'node:path';
import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import { Assistant } from '../assistant/Assistant.js';
import { AssistantError, catalog, Connections, fetchModel, privateText, scrub } from '../assistant/connections.js';
import type { Conversation } from '../assistant/parts.js';
import { around, systemPrompt } from '../assistant/prompt.js';
import { ConversationStore } from '../assistant/store.js';
import type { Actor } from '../audit/Actor.js';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import type { ChallengeBroker } from '../challenge/ChallengeBroker.js';
import type { Principal } from '../core/auth/policy.js';
import { runtimeBuildInfo } from '../core/buildInfo.js';
import { ASSISTANT_SETTINGS } from '../core/keepOptions.js';
import { onSameClock, personClock, readerZone } from '../core/readerClock.js';
import { secretsOf } from '../core/secrets/instance.js';
import { plazaOf } from '../ecosystem/plaza/service.js';
import { recipesOf } from '../ecosystem/recipes/service.js';
import { WaymarkError } from '../errors.js';
import { createMcpServer, type McpOptions } from '../mcp/server.js';
import type { PendingConfirmStore } from '../tasks/PendingConfirmStore.js';
import type { SseHub } from '../tasks/sseHub.js';
import type { TaskStore } from '../tasks/TaskStore.js';
import type { AppConfig } from '../types.js';
import { AssistantDecisions, assistantSession } from './assistantDecisions.js';
import { aimed } from './assistantTargets.js';
import { ASSISTANT_NAME, assistantTools } from './assistantTools.js';
import { notAPerson, PERSON_HEADER } from './safetyApi.js';

interface Dependencies {
  config: AppConfig; runtime: BrowserRuntime; challenges: ChallengeBroker; tasks: TaskStore; sse: SseHub; mcpOptions: McpOptions;
  principalOf(req: Request): Principal;
  actor(key: string, principal: Principal): Actor;
  confirms?: PendingConfirmStore;
  plans(): Array<{ id: string; name: string; url?: string; last?: { status: string } }>;
  clients(): number;
}

const nonempty = z.string().trim().min(1);
const selection = z.object({ connection: nonempty.optional(), model: nonempty.optional() });
const message = selection.extend({ text: nonempty, place: z.object({ kind: nonempty, route: z.string(), title: z.string().optional(), id: z.coerce.string().optional() }).optional() });
const page = z.object({ after: z.coerce.number().int().nonnegative().default(0), until: nonempty.optional(), wait: z.coerce.number().nonnegative().default(0) });
const publicOf = ({ id, state, title, model, connection, createdAt, updatedAt, usage, room, pause, seq, seen }: Conversation) =>
  ({ id, state, title, model, connection, createdAt, updatedAt, usage, room, pause, seq, unread: seq > seen });
const notFound = () => new AssistantError(404, 'Unknown conversation or part.');
const noConnection = () => new AssistantError(409, 'No provider is connected.', 'NO_CONNECTION');
const number = (raw: string | undefined, fallback: number) => {
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
};

async function since(store: ConversationStore, one: Conversation, req: Request, res: Response) {
  const { after, until, wait } = page.parse(req.query);
  // Stay inside a proxy's usual 30 s idle period. A hidden tab disconnects instead of consuming a slot.
  if (!until && after === one.seq && wait > 0 && !res.destroyed) await new Promise<void>(resolve => {
    const changed = (c: Conversation) => { if (c.id === one.id) done(); };
    const done = () => { store.off('change', changed); clearTimeout(timer); res.off('close', done); resolve(); };
    const timer = setTimeout(done, Math.min(wait, 25) * 1000);
    res.once('close', done);
    store.on('change', changed);
  });
  if (one.deletedAt) throw notFound();
  const end = until ? one.parts.findIndex(p => p.id === until) : one.parts.length;
  if (end < 0) throw notFound();
  // Bound the first paint, never the conversation or incremental updates.
  const from = Math.max(0, end - 200);
  const parts = !until && after > 0 ? one.parts.filter(p => p.seq > after) : one.parts.slice(from, end);
  if (!until && !res.destroyed) store.seen(one);
  return { conversation: publicOf(one), parts, seq: one.seq, epoch: store.epoch, ...(!after || until) && { earlier: from > 0 } };
}

export async function attachAssistantApi(app: Express, deps: Dependencies) {
  const { config, runtime, challenges, tasks, mcpOptions, sse } = deps;
  const settingsFile = config.settingsFile ? resolve(config.settingsFile) : join(dirname(runtime.audit.root), 'settings.json');
  const store = new ConversationStore(join(dirname(settingsFile), 'assistant'), { scrub, keepDays: () => ASSISTANT_SETTINGS.of(config.assistant).keepDays });
  // One that only waits for the person sends nothing, and may wait for weeks.
  const connections = new Connections(secretsOf({ settingsFile }), fetchModel, id => store.active().some(one => one.connection === id && assistant.working(one.id)));
  const language = config.uiLanguage ?? 'en';
  const recipes = () => recipesOf(runtime, challenges);
  const registry = plazaOf(runtime, challenges).registry;
  const assistant: Assistant = new Assistant(store, {
    fetch: fetchModel, scrub,
    // A cost checkpoint between unattended steps. Use the provider's actual context window wherever available.
    settings: () => ({ steps: number(process.env.WAYMARK_ASSISTANT_STEPS, 25), repeats: number(process.env.WAYMARK_ASSISTANT_REPEATS, 6), contextTokens: number(process.env.WAYMARK_ASSISTANT_CONTEXT_TOKENS, 64_000), resultChars: number(process.env.WAYMARK_ASSISTANT_RESULT_CHARS, 24_000) }),
    ready: (which, model) => connections.ready(which, model), refuses: (which, model) => connections.refuses(which, model),
    system: () => systemPrompt({ language, version: runtimeBuildInfo().version }), around: place => around(new Date(), readerZone(config), language, place),
    waiting: (value, one) => decisions.waiting(value, one),
    decide: (part, answer, more) => decisions.decide(part, answer, more.values?.text as string | undefined),
    toolbox: async one => {
      const key = assistantSession(one), person = personClock();
      // A token actor, never the local person. Even the admin scope can only propose code; all private reads and actions are gated below.
      const principal: Principal = { kind: 'token', name: ASSISTANT_NAME, tokenId: key, profiles: '*', scopes: ['admin'] };
      const server = createMcpServer(runtime, challenges, { ...mcpOptions, principal, actor: () => deps.actor(key, principal), toolProfile: { profile: 'core' } });
      const loaded = new Set(one.loaded ?? ['automations', 'schedules']);
      const box = await assistantTools(server, loaded);
      /** A schedule or an automation is called by its number, which says nothing to whoever has to allow it. */
      const nameOf = (tool: string, id: unknown) => typeof id !== 'string' ? undefined : tool === 'schedules' ? deps.plans().find(plan => plan.id === id)?.name : tool === 'automations' ? recipes().listFor(language).find(recipe => recipe.id === id)?.name : undefined;
      const tools = decisions.guard(one, box, async (name, input) => {
        const aim = await aimed(runtime, principal, () => deps.actor(key, principal), name, input), called = nameOf(name, input.id);
        return called ? { ...aim, about: { ...aim.about, name: called } } : aim;
      });
      return {
        tools: tools.tools,
        // "Every day at nine" is nine on the clock of whoever said it, long after that request was answered.
        call: async (name, input, signal) => { const result = await onSameClock(person, () => tools.call(name, input, signal)); one.loaded = [...loaded]; return result; },
        // The turn is over and the conversation is not: what it opened is there for the next sentence, and for the person to sign in on.
        close: async () => { tasks.rest(key); mcpOptions.identities?.forgetSession(key); await box.close(); }
      };
    }
  });
  const decisions = new AssistantDecisions(assistant, tasks, registry, recipes, deps.confirms, mcpOptions.help);
  await assistant.recover();
  store.on('change', ({ id, seq, state }) => sse.emit('assistant', { id, seq, state }));
  let closing = false;
  const handle = (work: (req: Request, res: Response) => unknown, status = 200) => async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    if (closing) { res.status(503).json({ error: 'Waymark is closing.' }); return; }
    if (deps.principalOf(req).kind === 'token' || !['GET', 'HEAD'].includes(req.method) && (notAPerson(req) || req.get(PERSON_HEADER) !== 'console')) {
      res.status(403).json({ error: 'Only a person at the console can do this.', code: 'ACCESS_DENIED' }); return;
    }
    try {
      const result = await work(req, res);
      if (!res.headersSent && !res.destroyed) res.status(status).type('json').send(scrub(JSON.stringify(result)));
    } catch (error) {
      if (res.headersSent || res.destroyed) return;
      const problem = error instanceof AssistantError ? error : error instanceof WaymarkError ? new AssistantError(409, error.message, error.code)
        : error instanceof z.ZodError ? new AssistantError(400, 'Check ' + error.issues.map(i => i.path.join('.')).join(', ') + '.')
        : new AssistantError(500, 'Waymark could not complete this operation.');
      res.status(problem.status).type('json').send(scrub(JSON.stringify({ error: problem.message, reason: problem.reason, test: problem.test,
        code: problem.status === 409 ? 'CONFLICT' : problem.status === 404 ? 'NOT_FOUND' : problem.status === 500 ? 'INTERNAL' : 'USAGE' })));
    }
  };
  const id = (req: Request) => String(req.params.id);

  app.get('/api/assistant', handle(async () => {
    const plans = deps.plans(), sites = new Set(plans.flatMap(p => p.url && URL.canParse(p.url) ? [new URL(p.url).hostname] : []));
    const facts = { accounts: Object.keys(config.profiles ?? {}).length + 1, automations: registry.installed().filter(item => item.kind === 'automation').length,
      schedules: plans.length, failing: plans.filter(p => p.last?.status === 'failed').length, sites: [...sites], clients: deps.clients() };
    return { ...connections.list(), ...await store.find(), providers: catalog(language), facts };
  }));
  app.get('/api/assistant/local', handle(() => connections.local()));
  app.post('/api/assistant/connections/recognise', handle(req => connections.recognise(nonempty.parse(req.body?.text))));
  app.post('/api/assistant/connections/test', handle(req => connections.connect(req.body, false)));
  app.post('/api/assistant/connections', handle(req => connections.connect(req.body, true)));
  app.patch('/api/assistant/connections/:id', handle(req => connections.patch(id(req), req.body)));
  app.delete('/api/assistant/connections/:id', handle(req => connections.remove(id(req))));
  app.post('/api/assistant/connections/:id/restore', handle(req => connections.restore(id(req))));
  app.post('/api/assistant/current', handle(req => connections.select(nonempty.parse(req.body?.connection), nonempty.optional().parse(req.body?.model))));
  mountConversations(app, assistant, connections, handle);
  return { conversations: store, running: () => assistant.running(), close: async () => { closing = true; decisions.close(); connections.close(); await assistant.close(); } };
}

type Handler = (work: (req: Request, res: Response) => unknown, status?: number) => (req: Request, res: Response) => Promise<void>;

function checked(body: unknown) {
  const data = message.parse(body);
  if (privateText(data.text) || data.place && scrub(JSON.stringify(data.place)) !== JSON.stringify(data.place)) {
    throw new AssistantError(400, 'Use provider setup or sign in inside a tab. Do not send a secret in chat.', 'SECRET_IN_MESSAGE');
  }
  return data;
}

function mountConversations(app: Express, assistant: Assistant, connections: Connections, handle: Handler) {
  const { store } = assistant;
  const id = (req: Request) => String(req.params.id);
  const talk = (work: (one: Conversation, req: Request, res: Response) => unknown, status = 200) => handle(async (req, res) => {
    const one = await store.open(id(req));
    if (!one) throw notFound();
    return work(one, req, res);
  }, status);
  app.get('/api/assistant/conversations', handle((req, res) => {
    // The next letter of a word gives up the search for the ones before.
    const gone = new AbortController();
    res.once('close', () => gone.abort());
    return store.find(z.object({ q: z.string().optional(), before: z.string().optional() }).parse(req.query), gone.signal);
  }));
  app.post('/api/assistant/conversations', handle(async req => {
    const input = checked(req.body);
    if (!connections.ready(input.connection ?? null, input.model ?? null)) throw noConnection();
    await connections.renew(input.connection ?? null);
    const one = await assistant.start(input);
    return { conversation: publicOf(one), seq: one.seq };
  }, 201));
  app.get('/api/assistant/conversations/:id', talk((one, req, res) => since(store, one, req, res)));
  app.post('/api/assistant/conversations/:id/messages', talk(async (one, req) => {
    const { text, place } = checked(req.body);
    if (!assistant.working(one.id)) await connections.renew(one.connection);
    if (one.state === 'waiting' && assistant.asks(one)) throw new AssistantError(409, 'Answer the open question first.', 'QUESTION_OPEN');
    return { seq: assistant.say(one, text, place) };
  }, 202));
  app.post('/api/assistant/conversations/:id/stop', talk(async one => ({ seq: await assistant.stop(one) })));
  app.post('/api/assistant/conversations/:id/again', talk(async one => {
    await connections.renew(one.connection);
    if (!['stopped', 'trouble'].includes(one.state)) throw new AssistantError(409, 'This turn is not interrupted.');
    return { seq: assistant.again(one) };
  }, 202));
  app.post('/api/assistant/conversations/:id/answer', talk(async (one, req) => {
    // Strict: a part of the person's answer that is not understood must not be left out of what is then done.
    const { part, decision, values } = z.strictObject({ part: nonempty, decision: z.enum(['allow', 'refuse']), values: z.strictObject({ text: z.string() }).optional() }).parse(req.body);
    if (!one.parts.some(p => p.kind === 'asks' && p.id === part && p.state === 'open')) throw new AssistantError(409, 'This was decided already.');
    return { part: await assistant.answer(one, part, decision, { values }) };
  }));
  app.patch('/api/assistant/conversations/:id', talk((one, req) => {
    const { title, connection, model } = selection.extend({ title: nonempty.optional() }).parse(req.body);
    if (title && privateText(title)) throw new AssistantError(400, 'A title cannot contain a secret.');
    if (connection || model) {
      if (assistant.working(one.id) || one.state === 'waiting') throw new AssistantError(409, 'Stop the running turn before switching providers.', 'BUSY');
      const ready = connections.ready(connection ?? one.connection, model ?? null);
      if (!ready) throw noConnection();
      assistant.use(one, ready.id, ready.model);
    }
    if (title) { one.title = title; one.named = true; }
    store.changed(one, true);
    return { conversation: publicOf(one) };
  }));
  app.delete('/api/assistant/conversations/:id', talk(async one => { await assistant.stop(one); return store.remove(one.id); }));
  app.post('/api/assistant/conversations/:id/restore', handle(async req => {
    const one = await store.restore(id(req));
    if (!one) throw notFound();
    return { conversation: publicOf(one) };
  }));
  app.get('/api/assistant/conversations/:id/parts/:part', talk(async (one, req) => {
    const part = one.parts.find(p => p.id === req.params.part);
    if (!part) throw notFound();
    const full = await store.whole(one.id, part.id);
    return full ? { ...part, ...full, whole: true } : part;
  }));
  app.get('/api/assistant/conversations/:id/export', talk((one, req, res) => {
    const json = req.query.format === 'json';
    const data = json ? JSON.stringify({ conversation: publicOf(one), parts: one.parts }, null, 2)
      : ['# ' + one.title, ...one.parts.map(p => p.kind === 'said' ? '## ' + p.by + '\n\n' + p.text : '~~~json\n' + JSON.stringify(p) + '\n~~~')].join('\n\n');
    res.attachment(one.id + (json ? '.json' : '.md')).send(scrub(data));
  }));
}
