import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { ASSISTANT_CONNECTIONS } from '../core/secrets/artifacts.js';
import { seenSecrets } from '../core/secrets/seenSecrets.js';
import type { SecretStore } from '../core/secrets/SecretStore.js';
import { secretIn } from '../ecosystem/secretText.js';
import { listModels, testConnection, type ModelInfo, type Tested } from './clients/models.js';
import { ModelError, withoutKeys } from './clients/problems.js';
import type { Ready } from './ports.js';
import { addressFor, provider, providersFor } from './providers.js';
import { forProvider, recognise, type Found } from './recognise/index.js';
import type { Connection, Fetch } from './types.js';

const id = (prefix: string) => prefix + '_' + randomBytes(12).toString('hex');
const TEN_MINUTES = 600_000;
const protocols = ['openai-chat', 'openai-responses', 'anthropic'] as const;
const protectedHeader = /^(?:authorization|proxy-.*|api-key|x-(?:api-key|goog-api-key|waymark-.*)|host|connection|origin|cookie|referer|content-.*|transfer-encoding|sec-.*|upgrade|te|trailer)$/i;
const nonempty = z.string().trim().min(1);
const settings = z.object({
  name: nonempty.optional(), baseUrl: nonempty.optional(), api: z.enum(protocols).optional(),
  model: nonempty.optional(), provider: nonempty.optional(), key: z.string().trim().optional(),
  headers: z.record(z.string(), z.string()).optional(), id: nonempty.optional(),
  ticket: z.string().optional(), pick: z.number().int().nonnegative().optional(), untested: z.boolean().optional(), listOnly: z.boolean().optional()
});
type Stored = Connection & { id: string; model: string; models: ModelInfo[]; works: boolean; testedAt?: string; removed?: string; tools?: boolean };
type Current = { connection: string; model: string };
type RecordFile = { version: 1; connections: Stored[]; current: Current | null };
type Ticket = { found: Found[]; until: number; timer: NodeJS.Timeout };

export class AssistantError extends Error {
  constructor(readonly status: number, message: string, readonly reason?: string, readonly test?: Tested) { super(message); }
}

const local = (url: URL) => /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(url.hostname);
const keyEnd = (key: string | null) => key && key.length >= 12 ? key.slice(-4) : undefined;
const publicOf = ({ id, model, api, provider, name, baseUrl, headers, key, works, testedAt }: Stored) =>
  ({ id, model, api, provider, name, baseUrl, headers: Object.keys(headers), keyEnd: keyEnd(key), works, testedAt, local: local(new URL(baseUrl)) });

function remember({ key, headers }: Pick<Connection, 'key' | 'headers'>): void {
  seenSecrets.note(key);
  for (const value of Object.values(headers)) seenSecrets.note(value);
}
export const scrub = (text: string) => withoutKeys(seenSecrets.scrub(text, () => '[hidden]'));
export function privateText(text: string): boolean {
  const kind = secretIn(text);
  return scrub(text) !== text || !!kind && !['a six-digit code', 'a long key or hash'].includes(kind);
}

export function catalog(language: string) {
  return providersFor(language).map(p => ({ id: p.id, name: p.name, api: p.api, baseUrl: addressFor(p, p.api),
    models: [], keyPage: p.keyPage ?? null, creditPage: p.creditPage ?? null, region: p.region, key: p.region !== 'local' }));
}

/** Never follow a provider redirect with the person's authentication headers or relay echoed credentials as history. */
export const fetchModel: Fetch = (url, init) => fetch(url, { ...init, body: init.body && scrub(init.body), redirect: 'error' });

/** A paste never goes to disk. The selected settings (including custom headers) go into one sealed artifact. */
export class Connections {
  private readonly tickets = new Map<string, Ticket>();
  private readonly shutdown = new AbortController();
  private loaded?: RecordFile;
  constructor(private readonly store: SecretStore, private readonly send: Fetch = fetchModel, private readonly inUse: (id: string) => boolean = () => false) {}
  private requireIdle(which: string) {
    if (this.inUse(which)) throw new AssistantError(409, 'Stop the running turn before changing this connection.');
  }
  private file(): string { return join(this.store.root, ASSISTANT_CONNECTIONS); }
  private read(): RecordFile {
    if (this.loaded) return this.loaded;
    const raw = this.store.read(this.file(), 'settings');
    const data: RecordFile = raw ? JSON.parse(raw) : { version: 1, connections: [], current: null };
    if (data.version !== 1 || !Array.isArray(data.connections)) throw new AssistantError(409, 'Cannot read these connections.');
    for (const item of data.connections) remember(item);
    return this.loaded = data;
  }
  private save(connection: Stored | undefined, current: Current | null): void {
    const data = this.read();
    const next = { ...data, current, connections: [...data.connections] };
    if (connection) {
      const ix = next.connections.findIndex(c => c.id === connection.id);
      if (ix >= 0) next.connections[ix] = connection;
      else next.connections.push(connection);
    }
    this.store.write(this.file(), 'settings', JSON.stringify(next));
    this.loaded = next;
  }
  private get(which: string, removed = false) {
    const item = this.read().connections.find(c => c.id === which && (removed || !c.removed));
    if (!item) throw new AssistantError(404, 'Unknown connection.', 'NO_CONNECTION');
    return item;
  }
  ready(which: string | null, model: string | null): Ready | undefined {
    const { current, connections } = this.read();
    const connection = connections.find(c => !c.removed && c.id === (which ?? current?.connection));
    if (!connection) return;
    const name = model || (current?.connection === connection.id ? current.model : connection.model);
    const { context, most, tools } = connection.models.find(m => m.id === name) ?? {};
    return { id: connection.id, model: name, connection, context, most, tools: tools ?? (connection.model === name ? connection.tools : undefined) };
  }
  list() {
    const { current, connections } = this.read();
    return { current, connections: connections.filter(c => !c.removed).map(publicOf) };
  }
  close(): void {
    this.shutdown.abort();
    for (const { timer } of this.tickets.values()) clearTimeout(timer);
    this.tickets.clear();
  }

  recognise(text: string) {
    const found = recognise(text), ticket = id('r'), until = Date.now() + TEN_MINUTES;
    for (const one of found) remember(one);
    const timer = setTimeout(() => this.tickets.delete(ticket), TEN_MINUTES).unref();
    this.tickets.set(ticket, { found, until, timer });
    const between = found.length === 1 ? found[0].between : [];
    return {
      ticket, until: new Date(until).toISOString(),
      found: found.map(({ key, headers, between: _between, models: _models, ...shown }, pick) => ({ ...shown, pick, keyEnd: keyEnd(key), headers: Object.keys(headers) })),
      asks: between.length ? { about: 'provider', between: between.map(({ id, name }) => ({ provider: id, name })) } : null,
      ...!found.length && { reason: 'NOTHING_FOUND' }
    };
  }

  private draft(input: z.infer<typeof settings>, old?: Stored) {
    const ticket = input.ticket ? this.tickets.get(input.ticket) : undefined;
    if (input.ticket && (!ticket || ticket.until <= Date.now())) throw new AssistantError(410, 'Paste the settings again.', 'EXPIRED');
    const from = ticket?.found[input.pick ?? 0];
    if (ticket && !from) throw new AssistantError(400, 'Select one provider.');
    if (from?.between.length && !input.provider && !input.baseUrl) throw new AssistantError(400, 'Which provider issued this key?');
    const chosen = from && input.provider ? forProvider(from, input.provider) : from;
    const seed = old ?? chosen;
    const identity = input.provider ?? seed?.provider ?? 'other', own = provider(identity);
    const api = input.api ?? seed?.api ?? own?.api ?? 'openai-chat';
    const address = input.baseUrl ?? seed?.baseUrl ?? (own && addressFor(own, api));
    if (!address || !URL.canParse(address)) throw new AssistantError(400, 'Enter the provider address.');
    const url = new URL(address);
    if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' && !(url.protocol === 'http:' && local(url)))) {
      throw new AssistantError(400, 'Use an HTTPS provider or local model address, without credentials or query parameters.');
    }
    const original = old?.baseUrl ?? from?.baseUrl;
    const changed = original && new URL(original).origin !== url.origin;
    if (changed && seed && (seed.key || Object.keys(seed.headers).length) && !input.key) throw new AssistantError(409, 'Enter the key again for a different provider address.');
    const key = input.key || (!changed && seed?.key) || null;
    const headers = input.headers ?? (changed ? {} : seed?.headers ?? {});
    if (key && (key.length < 6 || /[^\x21-\x7e]/.test(key))) throw new AssistantError(400, 'Enter a complete provider key.');
    if (!key && !local(url) && !Object.keys(headers).length) throw new AssistantError(400, 'Enter the provider key.');
    if (Object.entries(headers).some(([name, value]) => !/^[\w-]+$/.test(name) || protectedHeader.test(name) || /[\r\n]/.test(value))) {
      throw new AssistantError(400, 'Unsupported provider headers.');
    }
    remember({ key, headers });
    const model = input.model ?? seed?.model ?? null, name = input.name || seed?.name || own?.name || url.host;
    const visible = [name, address, identity, model, ...Object.keys(headers)].join('\n');
    if (scrub(visible) !== visible) {
      throw new AssistantError(400, 'Do not put a key in the connection name, model or address.');
    }
    const connection: Connection = { api, baseUrl: url.href.replace(/\/+$/, ''), key, headers, name, provider: identity };
    return { connection, model, sure: input.api !== undefined || chosen?.sure !== false };
  }

  async connect(body: unknown, save: boolean) {
    const input = settings.parse(body);
    const old = input.id ? this.get(input.id) : undefined;
    if (input.listOnly) {
      if (save || !old) throw new AssistantError(400, 'Choose a saved connection.');
      if (old.models.length) return { models: old.models };
      try { return { models: await listModels(old, this.send, this.shutdown.signal) }; }
      catch (error) {
        if (error instanceof ModelError) throw new AssistantError(409, error.message, error.reason);
        throw error;
      }
    }
    if (save && old) this.requireIdle(old.id);
    const { connection, model, sure } = this.draft(input, old);
    const test = save && input.untested ? undefined : await testConnection({ ...connection, sure }, model, this.send, this.shutdown.signal);
    if (!save) {
      if (old && old === this.get(old.id) && !input.baseUrl && !input.key && !input.headers && !input.model && test) {
        this.save({ ...old, works: test.ok, testedAt: new Date().toISOString(), ...test.ok && { tools: test.tools, models: test.models } }, this.read().current);
      }
      return test;
    }
    if (test && !test.ok) throw new AssistantError(409, test.message, test.reason, test);
    if (old && old !== this.get(old.id)) throw new AssistantError(409, 'The connection changed while it was being tested.');
    // A new turn may have started while the provider was being tested.
    if (old) this.requireIdle(old.id);
    if (!model && !test) throw new AssistantError(400, 'Name a model or test the connection.');
    const entry: Stored = { ...connection, id: old?.id ?? id('k'), model: test?.model ?? model!, works: !!test, models: test?.models ?? [],
      ...test && { testedAt: new Date().toISOString(), tools: test.tools, api: test.api, baseUrl: test.baseUrl } };
    const { current } = this.read();
    this.save(entry, old && current?.connection !== old.id ? current : { connection: entry.id, model: entry.model });
    if (input.ticket) { clearTimeout(this.tickets.get(input.ticket)?.timer); this.tickets.delete(input.ticket); }
    return { connection: publicOf(entry), test };
  }
  patch(which: string, body: unknown) {
    this.requireIdle(which);
    const old = this.get(which), { connection, model } = this.draft(settings.parse(body), old);
    const entry = { ...connection, id: which, model: model!, works: false, models: [] };
    const { current } = this.read();
    this.save(entry, current?.connection === which ? { connection: which, model: entry.model } : current);
    return { connection: publicOf(entry) };
  }
  select(which: string, model?: string) {
    const entry = this.get(which);
    const current = { connection: which, model: model ?? entry.model };
    this.save(undefined, current);
    return { current };
  }
  remove(which: string) {
    const entry = this.get(which), { connections, current } = this.read(), other = connections.find(c => !c.removed && c !== entry);
    this.save({ ...entry, removed: new Date().toISOString() }, current?.connection === which ? other ? { connection: other.id, model: other.model } : null : current);
    return { restore: '/api/assistant/connections/' + which + '/restore' };
  }
  restore(which: string) {
    const { removed: _removed, ...entry } = this.get(which, true);
    this.save(entry, this.read().current ?? { connection: which, model: entry.model });
    return { connection: publicOf(entry) };
  }
  async local() {
    const found = await Promise.all(catalog('en').filter(p => p.region === 'local' && p.baseUrl).map(async p => {
      const baseUrl = p.baseUrl!;
      if (!local(new URL(baseUrl))) return;
      const models = await listModels({ api: p.api, provider: p.id, name: p.name, key: null, baseUrl, headers: {} }, this.send, this.shutdown.signal, 2000).catch(() => []);
      if (models.length) return { provider: p.id, name: p.name, baseUrl, models };
    }));
    return { found: found.filter(Boolean) };
  }
}
