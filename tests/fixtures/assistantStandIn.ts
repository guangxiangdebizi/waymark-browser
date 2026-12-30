import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http';
import { providersFor, type Provider } from '../../src/assistant/providers.js';
import { forProvider, recognise, type Found } from '../../src/assistant/recognise/index.js';
import { freeLoopbackPort } from './freePort.js';

/**
 * The assistant's routes (docs/assistant.md) answered from a script, in front of a real Waymark: everything else goes on to
 * that one. For what a model stand-in cannot bring about at will: every kind of trouble, a question of every kind, an
 * answer that is cut in the middle, a thousand parts. `stories` says what happens on which words of the person. What was
 * pasted is read by the real recogniser; what the provider thinks of it stands in the key: `wrong`, `empty`, `abroad`.
 */
type Json = Record<string, any>;
export interface Telling {
  /** What the person said last. */
  words: string;
  say(text: string, pace?: number): Promise<void>;
  think(text: string): Promise<void>;
  call(tool: string, action: string | null, about: Json, more?: Json): Promise<void>;
  ask(part: Json): Promise<'allowed' | 'refused' | 'gone'>;
  trouble(reason: string, message: string, helps: Json[], more?: Json): never;
  /** The core waits by itself for so long, as after a refusal for going too fast. */
  pause(reason: string, ms: number): Promise<void>;
  note(code: string, values?: Json): void;
  wait(ms: number): Promise<void>;
}
export type Story = (tell: Telling) => Promise<void>;
export interface StandIn { url: string; state: State; stories: [RegExp, Story][]; /** Ends every connection and answers nothing for so long: Waymark is starting again. */ away(ms: number): Promise<void>; close(): Promise<void> }
interface Talk { conversation: Json; parts: Json[]; seq: number; waiters: Set<() => void>; stopped: boolean; running: boolean; /** Said while it was at work, and taken up after that. */ more: string[]; answers: Map<string, (state: 'allowed' | 'refused' | 'gone') => void>; earlier?: Json[] }
interface State { /** Another one after each start of Waymark. */ epoch: string; connections: Json[]; current: Json | null; talks: Map<string, Talk>; removed: Map<string, unknown>; facts: Json; local: Json[]; said: Json[] }

/** As GET /api/assistant gives them: no names of models, and nothing for a page where there is none. */
export const PROVIDERS: Json[] = providersFor('zh-CN').map((one: Provider) => ({ id: one.id, name: one.name, api: one.api, baseUrl: one.openai ?? one.anthropic, models: [], keyPage: one.keyPage ?? null, creditPage: one.creditPage ?? null, region: one.region, key: one.region !== 'local' }));
const MODELS: Json[] = [{ id: 'smart-4', context: 256_000, tools: true }, { id: 'quick-4', context: 128_000, tools: true }, { id: 'talk-1', tools: false }];

const now = () => new Date().toISOString(), sleep = (ms: number) => new Promise<void>(done => setTimeout(done, ms));
class Stopped extends Error {}
class Refusal extends Error { constructor(readonly status: number, readonly body: Json) { super(String(body.error)); } }
const publicOf = ({ key, ...rest }: Json): Json => ({ ...rest, keyEnd: key && key.length >= 12 ? key.slice(-4) : undefined });

const shown = (one: Found, pick: number): Json => ({ pick, provider: one.provider, name: one.name, api: one.api, baseUrl: one.baseUrl, model: one.model, keyEnd: one.key && one.key.length >= 12 ? one.key.slice(-4) : undefined, headers: Object.keys(one.headers), from: one.from, sure: one.sure, missing: one.missing, ...(one.keyName ? { keyName: one.keyName } : {}), ...(one.masked ? { masked: true } : {}) });
function recognised(found: Found[]): Json {
  const between = found.length === 1 ? found[0].between : [];
  return { found: found.map(shown), asks: between.length ? { about: 'provider', between: between.map(({ id, name }) => ({ provider: id, name })) } : null, ...(found.length ? {} : { reason: 'NOTHING_FOUND' }) };
}

export async function assistantStandIn(waymark: string, stories: [RegExp, Story][] = [], language = 'zh-CN'): Promise<StandIn> {
  const providers = providersFor(language).map(({ id }) => PROVIDERS.find(provider => provider.id === id)!);
  const upstream = new URL(waymark), port = await freeLoopbackPort(), tickets = new Map<string, Found[]>(), streams = new Set<ServerResponse>();
  const state: State = { epoch: 'first', connections: [], current: null, talks: new Map(), removed: new Map(), local: [], said: [], facts: { accounts: 1, automations: 0, schedules: 0, failing: 0, sites: [], clients: 0 } };
  let count = 0, gone = false;
  const id = (prefix: string) => `${prefix}_${(++count).toString(36).padStart(3, '0')}`;
  const emit = (talk: Talk) => { for (const stream of streams) stream.write(`event: assistant\ndata: ${JSON.stringify({ id: talk.conversation.id, seq: talk.seq, state: talk.conversation.state })}\n\n`); };
  const heard = (talk: Talk) => { talk.conversation.updatedAt = now(); for (const waiter of [...talk.waiters]) waiter(); };
  const put = (talk: Talk, part: Json): Json => { part.seq = ++talk.seq; const at = talk.parts.findIndex(item => item.id === part.id); if (at < 0) talk.parts.push(part); else talk.parts[at] = part; heard(talk); return part; };
  const become = (talk: Talk, value: string) => { talk.conversation.state = value; talk.seq++; heard(talk); emit(talk); };
  const part = (talk: Talk, kind: string, more: Json): Json => ({ id: id('p'), turn: talk.conversation.turn, at: now(), kind, ...more });

  function tellingOf(talk: Talk, words: string): Telling {
    const wait = async (ms: number) => { for (let left = ms; left > 0; left -= 25) { if (talk.stopped) throw new Stopped(); await sleep(Math.min(25, left)); } if (talk.stopped) throw new Stopped(); };
    const growing = async (kind: string, more: Json, text: string, pace: number) => {
      const own = part(talk, kind, { ...more, text: '', done: false });
      for (let at = 0; at < text.length; at += 6) { own.text = text.slice(0, at + 6); put(talk, { ...own }); await wait(pace); }
      put(talk, { ...own, text, done: true });
    };
    return {
      words, wait,
      say: (text, pace = 12) => growing('said', { by: 'assistant' }, text, pace), think: text => growing('thought', {}, text, 10),
      async call(tool, action, about, { ms = 60, things = [], input = {}, output = '', failed, whole = true } = {}) {
        const own = part(talk, 'did', { tool, action, state: 'running', about, input, things: [] });
        put(talk, own);
        try { await wait(ms); } catch (error) { put(talk, { ...own, state: 'stopped' }); throw error; }
        put(talk, { ...own, state: failed ? 'failed' : 'done', ms, output, whole, things, ...(failed ? { error: failed } : {}) });
      },
      async ask(more) {
        const own = part(talk, 'asks', { state: 'open', always: false, until: null, request: id('req'), ...more });
        put(talk, own);
        become(talk, 'waiting');
        const decided = await new Promise<'allowed' | 'refused' | 'gone'>(done => talk.answers.set(own.id, done));
        put(talk, { ...own, state: decided });
        become(talk, 'working');
        return decided;
      },
      trouble(reason, message, helps, more = {}) { throw Object.assign(new Error(reason), { trouble: { reason, message, helps, provider: 'deepseek', ...more } }); },
      async pause(reason, ms) { talk.conversation.pause = { reason, until: new Date(Date.now() + ms).toISOString() }; talk.seq++; heard(talk); try { await wait(ms); } finally { delete talk.conversation.pause; talk.seq++; heard(talk); } },
      note(code, values = {}) { put(talk, part(talk, 'note', { code, values })); }
    };
  }
  async function run(talk: Talk, words: string) {
    talk.stopped = false;
    talk.running = true;
    talk.conversation.turn++;
    become(talk, 'working');
    const [, story] = stories.find(([fits]) => fits.test(words)) ?? [undefined, async (tell: Telling) => { await tell.say('OK.'); }];
    try { await story(tellingOf(talk, words)); Object.assign(talk.conversation.usage, { input: talk.conversation.usage.input + 6200, output: talk.conversation.usage.output + 310, calls: talk.conversation.usage.calls + 3 }); become(talk, 'idle'); }
    catch (error) {
      const { trouble } = error as { trouble?: Json };
      if (error instanceof Stopped) { put(talk, part(talk, 'note', { code: 'stopped', values: {} })); become(talk, 'stopped'); }
      else if (trouble) { put(talk, part(talk, 'trouble', trouble)); become(talk, 'trouble'); } else throw error;
    } finally { talk.running = false; const next = talk.more.shift(); if (next) void run(talk, next); }
  }
  function begin(text: string, place: Json | undefined): Talk {
    const talk: Talk = { conversation: { id: id('c'), title: text.slice(0, 40), state: 'idle', connection: state.current!.connection, model: state.current!.model, createdAt: now(), updatedAt: now(), usage: { input: 0, output: 0, calls: 0, cost: null }, room: 0.04, turn: 1 }, parts: [], seq: 0, waiters: new Set(), stopped: false, running: false, more: [], answers: new Map() };
    state.talks.set(talk.conversation.id, talk);
    put(talk, { ...part(talk, 'said', { by: 'person', text, ...(place ? { place } : {}), done: true }) });
    void run(talk, text);
    return talk;
  }
  function tested(connection: Json): Json {
    const who = connection.name ?? 'DeepSeek', own = PROVIDERS.find(item => item.id === connection.provider), { keyPage } = own ?? {};
    if (/wrong/.test(connection.key ?? '')) return { ok: false, reason: 'KEY_REFUSED', message: `${who}: Authentication Fails, Your api key: ****${connection.key.slice(-4)} is invalid (401)`, helps: [{ do: 'open', what: 'keys', href: keyPage }, { do: 'edit' }] };
    if (/empty/.test(connection.key ?? '')) return { ok: false, reason: 'NO_CREDIT', message: `${who}: Insufficient Balance (402)`, helps: [{ do: 'open', what: 'credit', href: own?.creditPage ?? keyPage }] };
    if (/abroad/.test(connection.key ?? '')) return { ok: false, reason: 'NOT_SERVED_HERE', message: `${who}: Country, region, or territory not supported (403)`, helps: [{ do: 'edit' }, { do: 'model' }] };
    if (/\/page\b/.test(connection.baseUrl ?? '')) return { ok: false, reason: 'WRONG_ADDRESS', message: `${connection.baseUrl} answers with a web page.`, helps: [{ do: 'edit' }] };
    if (/:9\b/.test(connection.baseUrl ?? '')) return { ok: false, reason: 'NOT_REACHED', message: `connect ECONNREFUSED ${connection.baseUrl}`, helps: [{ do: 'again' }, { do: 'edit' }] };
    const model = connection.model ?? MODELS[0].id;
    return { ok: true, ms: 240, api: connection.api, baseUrl: connection.baseUrl, model, tools: !/talk/.test(model), models: MODELS };
  }
  const asked = (body: Json): Json => {
    if (body.id) return { ...state.connections.find(item => item.id === body.id), ...body };
    const one = tickets.get(body.ticket)?.[body.pick ?? 0], settled = one && body.provider ? forProvider(one, body.provider) : one, own = PROVIDERS.find(item => item.id === (settled?.provider ?? body.provider));
    return { name: body.name || own?.name || settled?.name || 'Own', provider: own?.id ?? 'other', api: settled?.api ?? 'openai-chat', baseUrl: body.baseUrl ?? settled?.baseUrl, model: body.model ?? settled?.model, key: body.key ?? settled?.key, headers: Object.keys(settled?.headers ?? {}) };
  };

  async function answer(method: string, path: string[], query: URLSearchParams, body: Json, res: ServerResponse): Promise<[number, unknown] | undefined> {
    const [area, which, verb, more] = path, talk = area === 'conversations' && which ? state.talks.get(which) : undefined;
    const rowOf = ({ conversation, seq }: Talk) => ({ id: conversation.id, title: conversation.title, state: conversation.state, updatedAt: conversation.updatedAt, seq, unread: Boolean(conversation.unread) });
    const list = () => [...state.talks.values()].sort((a, b) => b.conversation.updatedAt.localeCompare(a.conversation.updatedAt)).map(rowOf);
    if (!area) return [200, { connections: state.connections.map(publicOf), current: state.current, providers, conversations: list().slice(0, 30), facts: state.facts }];
    if (area === 'local') return [200, { found: state.local }];
    if (area === 'current') { state.current = { connection: body.connection, model: body.model }; return [200, { current: state.current }]; }
    if (area === 'connections') {
      if (which === 'recognise') { const found = recognise(String(body.text)), ticket = id('r'); tickets.set(ticket, found); return [200, { ticket, until: new Date(Date.now() + 600_000).toISOString(), ...recognised(found) }]; }
      if (which === 'test') { await sleep(250); return [200, body.listOnly ? { models: MODELS } : tested(asked(body))]; }
      if (!which) {
        const connection = { id: id('k'), ...asked(body), works: !body.untested, testedAt: now(), local: /127\.0\.0\.1/.test(String(asked(body).baseUrl)) }, test = body.untested ? undefined : tested(connection);
        await sleep(300);
        if (test && !test.ok) return [409, { error: test.message, code: 'CONFLICT', test }];
        connection.model ??= test?.model ?? '';
        const previous = state.connections.find(item => item.id === connection.id);
        if (previous) Object.assign(previous, connection); else state.connections.push(connection);
        if (!previous || state.current?.connection === connection.id) state.current = { connection: connection.id, model: connection.model! };
        return [200, { connection: publicOf(connection), test }];
      }
      const own = state.connections.find(item => item.id === which);
      if (verb === 'restore') { const [kept, current] = state.removed.get(which) as [Json, Json]; state.connections.push(kept); state.current ??= current; return [200, { connection: publicOf(kept) }]; }
      if (!own) return [404, { error: 'Unknown connection' }];
      if (method === 'PATCH') { Object.assign(own, body); return [200, { connection: publicOf(own) }]; }
      if (method === 'DELETE') { state.removed.set(which, [own, state.current]); state.connections = state.connections.filter(item => item !== own); if (state.current?.connection === which) state.current = state.connections[0] ? { connection: state.connections[0].id, model: state.connections[0].model } : null; return [200, { restore: which }]; }
    }
    if (area === 'conversations' && !which) {
      if (method === 'GET') { const q = (query.get('q') ?? '').toLowerCase(); return [200, { conversations: list().filter(({ id: one, title }) => !q || title.toLowerCase().includes(q) || state.talks.get(one)!.parts.some(({ text }) => text?.toLowerCase().includes(q))) }]; }
      if (!state.current) return [409, { error: 'No model is connected.', code: 'CONFLICT', reason: 'NO_CONNECTION' }];
      state.said.push(body);
      const made = begin(String(body.text), body.place);
      return [201, { conversation: made.conversation, seq: made.seq }];
    }
    if (verb === 'restore' && state.removed.has(which)) { state.talks.set(which, state.removed.get(which) as Talk); state.removed.delete(which); return [200, { ok: true }]; }
    if (!talk) return [404, { error: 'Unknown conversation' }];
    if (!verb && method === 'PATCH') { Object.assign(talk.conversation, body); talk.seq++; heard(talk); return [200, { conversation: talk.conversation }]; }
    if (!verb && method === 'DELETE') { state.removed.set(which, talk); state.talks.delete(which); return [200, { restore: which, until: now() }]; }
    if (!verb) {
      if (query.has('until')) return [200, { conversation: talk.conversation, parts: talk.earlier ?? [], earlier: false, seq: talk.seq }];
      const after = Number(query.get('after')) || 0;
      talk.conversation.unread = false;
      // The words of a story come faster than somebody can read: they are let out at most every 80 ms, as the core does.
      if (talk.seq <= after && query.get('wait')) await new Promise<void>(done => { const timer = setTimeout(end, Number(query.get('wait')) * 1000); function end() { clearTimeout(timer); talk!.waiters.delete(end); done(); } talk!.waiters.add(end); res.once('close', end); });
      await sleep(after ? 40 : 0);
      return [200, { conversation: talk.conversation, parts: talk.parts.filter(({ seq }) => seq > after), seq: talk.seq, epoch: state.epoch, ...(after ? {} : { earlier: Boolean(talk.earlier) }) }];
    }
    if (verb === 'parts') return [200, { ...talk.parts.find(item => item.id === more), whole: true, output: 'The whole of it, from beginning to end.' }];
    if (verb === 'messages') { state.said.push(body); put(talk, part(talk, 'said', { by: 'person', text: body.text, ...(body.place ? { place: body.place } : {}), done: true })); if (talk.running) talk.more.push(String(body.text)); else void run(talk, String(body.text)); return [202, { seq: talk.seq }]; }
    if (verb === 'stop') { talk.stopped = true; for (const [, done] of talk.answers) done('gone'); return [200, { seq: talk.seq }]; }
    if (verb === 'again') { const last = talk.parts.findLast(({ kind, by }) => kind === 'said' && by === 'person')!; void run(talk, `again: ${last.text}`); return [202, { seq: talk.seq }]; }
    if (verb === 'answer') { const own = talk.parts.find(item => item.id === body.part); if (own?.state !== 'open') return [409, { error: 'This was decided already.' }]; talk.answers.get(body.part)?.(body.decision === 'allow' ? 'allowed' : 'refused'); await sleep(20); return [200, { part: talk.parts.find(item => item.id === body.part) }]; }
    throw new Refusal(404, { error: `Nothing at ${method} ${path.join('/')}` });
  }

  const readAll = async (req: IncomingMessage) => { const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk as Buffer); return Buffer.concat(chunks); };
  const server = createServer((req, res) => void (async () => {
    if (gone) { req.socket.destroy(); return; }
    const url = new URL(req.url ?? '/', 'http://stand-in'), body = await readAll(req);
    if (/^\/api\/assistant(?:\/|$)/.test(url.pathname)) {
      const path = url.pathname.split('/').slice(3).map(decodeURIComponent).filter(Boolean);
      if (path[2] === 'export') { res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8', 'content-disposition': 'attachment; filename="conversation.md"' }).end('# A conversation\n'); return; }
      try { const [status, said] = await answer(req.method ?? 'GET', path, url.searchParams, body.length ? JSON.parse(body.toString()) as Json : {}, res) ?? [404, { error: 'not found' }]; if (!res.destroyed) res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(said)); }
      catch (error) { const known = error instanceof Refusal; res.writeHead(known ? error.status : 500, { 'content-type': 'application/json' }).end(JSON.stringify(known ? error.body : { error: String(error) })); }
      return;
    }
    const own = `http://127.0.0.1:${port}`, headers = Object.fromEntries(Object.entries(req.headers).map(([name, value]) => [name, typeof value === 'string' ? value.replace(own, upstream.origin) : value]));
    const onward = request({ host: upstream.hostname, port: upstream.port, method: req.method, path: req.url, headers: { ...headers, host: upstream.host } }, from => {
      res.writeHead(from.statusCode ?? 502, from.headers);
      if (url.pathname === '/api/events') { streams.add(res); res.once('close', () => { streams.delete(res); onward.destroy(); }); }
      from.pipe(res);
    });
    onward.on('error', () => res.destroy());
    onward.end(body);
  })());
  await new Promise<void>(done => server.listen(port, '127.0.0.1', done));
  return {
    url: `http://127.0.0.1:${port}`, state, stories,
    async away(ms) { gone = true; server.closeAllConnections(); await sleep(ms); gone = false; },
    async close() { for (const talk of state.talks.values()) { talk.stopped = true; for (const [, done] of talk.answers) done('gone'); } server.closeAllConnections(); await new Promise(done => server.close(done)); }
  };
}
