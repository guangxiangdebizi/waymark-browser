import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { Socket } from 'node:net';
import type { ShardLedger } from '../ledger.js';
import type { ProviderMeter, RetryPolicy } from '../meter.js';
import { ProviderError, type ModelProvider, type ModelReply, type ModelRequest, type TranscriptItem } from '../providers/types.js';
import type { FrameChannel } from './frames.js';
import { SITE_BODY_MAX, SITE_REQUEST_HEADERS, SITE_RESPONSE_HEADERS, type Message } from './schema.js';

/**
 * Executor-side shims (review r7 §4 item 2). The agent loop keeps its own code (runAgent); what it calls for a model
 * turn, a ledger row and the site goes through the channel instead:
 * - RemoteMeter.sendWithRetry sends only the tool results that are new since the last turn. The coordinator holds the
 *   whole transcript (with provider state such as reasoning text, which never comes here), builds the request from its
 *   fixed template (system prompt, the arm's tools, model, sampling, retry policy, clock) and meters it.
 * - RemoteLedger.write hands one row to the coordinator; rows and site requests travel on one ordered stream, so the
 *   dispatch row of an action always reaches the coordinator before any write that action causes.
 * - The site forwarder is a loopback HTTP server inside the executor (inside a container with --network none it is the
 *   only thing the browser can reach): each request becomes one site.request; upgrades (WebSocket) and CONNECT are
 *   refused here and never leave.
 */

/** The provider the agent loop is handed: a label only; it never sends anything itself. */
export function remoteProvider(): ModelProvider {
  const refuse = (): never => { throw new Error('the executor does not send model requests; the coordinator does'); };
  return { kind: 'scripted', model: 'coordinator', synthetic: false, encode: refuse, send: refuse, decode: refuse, extractUsage: refuse };
}

type Turn = { reply: ModelReply; request_id: string; duration_ms: number; late: boolean; requests: number; waitedMs: number; backoffMs: number };

export class RemoteMeter {
  private seen = 0;

  constructor(private readonly channel: FrameChannel) {}

  async sendWithRetry(_provider: ModelProvider, request: ModelRequest, ctx: { turn: number }, _policy: RetryPolicy, _clock?: unknown): Promise<Turn> {
    const items = request.transcript.slice(this.seen).filter((item): item is Extract<TranscriptItem, { role: 'tool' }> => item.role === 'tool');
    this.seen = request.transcript.length;
    const reply = await this.channel.request({ type: 'model.turn', turn: ctx.turn, items: items.map(i => ({ role: 'tool', callId: i.callId, name: i.name, content: i.content })) }) as Message & ModelReplyFrame;
    if (reply.type !== 'model.reply') throw new Error(`the coordinator answered a model turn with ${reply.type}`);
    if (!reply.ok || !reply.reply) {
      const failure = reply.failure ?? { kind: 'network' as const, message: 'no reply', retryable: false };
      throw Object.assign(new ProviderError(failure.kind, failure.message, null, failure.retryable), { request_id: reply.request_id, requests: reply.requests, waitedMs: reply.waited_ms, backoffMs: reply.backoff_ms });
    }
    // The assistant turn the loop will append now; the next delta starts after it.
    this.seen += 1;
    const r = reply.reply;
    return {
      reply: { text: r.text, toolCalls: r.tool_calls.map(c => ({ id: c.id, name: c.name, argumentsText: c.arguments_text })), finish: r.finish, meta: { response_id: null, model_reported: null, system_fingerprint: null, service_tier: null, created_at: null, finish_detail: null } },
      request_id: reply.request_id ?? '', duration_ms: reply.duration_ms ?? 0, late: Boolean(reply.late), requests: reply.requests, waitedMs: reply.waited_ms, backoffMs: reply.backoff_ms
    };
  }

  /** The agent loop's type: runAgent takes a ProviderMeter; this shim has the one method it calls. */
  asMeter(): ProviderMeter { return this as unknown as ProviderMeter; }
}

interface ModelReplyFrame {
  ok: boolean; requests: number; waited_ms: number; backoff_ms: number; request_id?: string; duration_ms?: number; late?: boolean;
  reply?: { text: string; tool_calls: Array<{ id: string; name: string; arguments_text: string }>; finish: ModelReply['finish'] };
  failure?: { kind: ProviderError['kind']; message: string; retryable: boolean };
}

export class RemoteLedger {
  readonly dir = '(coordinator)';
  constructor(private readonly channel: FrameChannel) {}
  readonly fence = (_where: string) => undefined;

  write(file: string, row: object, durable = false): void {
    if (file !== 'actions' && file !== 'observations') throw new Error(`the executor does not write ${file}.jsonl`);
    this.channel.send({ type: 'ledger.rows', file, durable, rows: [row] });
  }

  asLedger(): ShardLedger { return this as unknown as ShardLedger; }
}

export interface Forwarder { origin: string; refused: string[]; close(): Promise<void> }

const readBody = (req: IncomingMessage, max: number) => new Promise<Buffer | null>((resolve, reject) => {
  const chunks: Buffer[] = [];
  let size = 0;
  req.on('data', (chunk: Buffer) => { size += chunk.length; if (size <= max) chunks.push(chunk); });
  req.on('end', () => resolve(size > max ? null : Buffer.concat(chunks)));
  req.on('error', reject);
});

/** The loopback forwarder: the only site address the executor's browser is given. */
export async function startForwarder(channel: FrameChannel): Promise<Forwarder> {
  const refused: string[] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((req, res) => {
    void (async () => {
      const method = req.method ?? 'GET';
      if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') { refused.push(`method ${method}`); res.writeHead(405).end(); return; }
      const body = await readBody(req, SITE_BODY_MAX);
      if (body === null) { refused.push('body too large'); res.writeHead(413).end(); return; }
      const headers: Record<string, string> = {};
      for (const name of SITE_REQUEST_HEADERS) { const v = req.headers[name]; if (typeof v === 'string' && v) headers[name] = v.slice(0, 512); }
      try {
        const reply = await channel.request({ type: 'site.request', method, path: req.url ?? '/', headers, body_b64: body.length ? body.toString('base64') : null }) as Message & { status: number; headers: Record<string, string>; body_b64: string };
        const out: Record<string, string> = {};
        for (const name of SITE_RESPONSE_HEADERS) if (reply.headers[name]) out[name] = reply.headers[name];
        res.writeHead(reply.status, out).end(method === 'HEAD' ? undefined : Buffer.from(reply.body_b64, 'base64'));
      } catch { if (!res.headersSent) res.writeHead(502).end(); }
    })();
  });
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  server.on('upgrade', (_req, socket) => { refused.push('upgrade'); socket.destroy(); });
  server.on('connect', (_req, socket) => { refused.push('connect'); socket.destroy(); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return {
    origin, refused,
    close: async () => { for (const s of sockets) s.destroy(); await new Promise<void>(resolve => server.close(() => resolve())); }
  };
}
