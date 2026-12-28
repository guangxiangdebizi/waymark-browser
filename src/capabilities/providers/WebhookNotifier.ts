import { lookup } from 'node:dns/promises';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { runtimeBuildInfo } from '../../core/buildInfo.js';
import { channelProblem, type Delivery, type Notice, type NotificationChannel } from '../../core/notifications.js';
import type { CapabilityManifest } from '../../core/options.js';
import { isPrivateAddress } from '../../core/privateAddress.js';
import type { Notifier } from '../notifier.js';
import { formatOf, type WebhookFormat, type WebhookRequest } from '../webhookFormats.js';

export interface Address { address: string; family: number }
export type Resolve = (host: string) => Promise<Address[]>;
const TIMEOUT_MS = 10_000, REPLY_LIMIT = 64 * 1024;

interface Reply { status: number; body: string }
class NotSent extends Error {}

/**
 * One POST to exactly the addresses that were checked: the name is resolved once, before, so it cannot answer with
 * another address when the connection is made. A redirect is an answer like any other and is not followed.
 */
function post({ url, headers, body }: WebhookRequest, addresses: Address[], signal: AbortSignal): Promise<Reply> {
  const pinned: LookupFunction = (_host, options, done) => options.all ? done(null, addresses) : done(null, addresses[0].address, addresses[0].family);
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    let connected = false;
    const request = send(url, {
      method: 'POST', lookup: pinned, signal, agent: false,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'User-Agent': `Waymark/${runtimeBuildInfo().version}`, ...headers }
    }, (response: IncomingMessage) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => { if ((size += chunk.length) <= REPLY_LIMIT) chunks.push(chunk); });
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      response.on('error', reject);
    });
    request.on('socket', socket => { socket.once(url.protocol === 'https:' ? 'secureConnect' : 'connect', () => { connected = true; }); });
    request.on('error', error => { reject(connected ? error : new NotSent(error.message)); });
    request.end(body);
  });
}

/** What the answer says about the message. Only the service's own code and words are kept, and little of them. */
function judge({ status, body }: Reply, { result, label }: WebhookFormat): Delivery {
  if (status >= 300 && status < 400) return { ok: false, status, error: `${label} answered with a redirect, which is not followed. Use the address it leads to, if that is the right one.` };
  let reply: Record<string, unknown> | undefined;
  try { const parsed: unknown = JSON.parse(body); if (parsed && typeof parsed === 'object') reply = parsed as Record<string, unknown>; } catch { /* plain text */ }
  // Whatever the service is: one that speaks of an error in a body with HTTP 200 did not take the message.
  const { field, ok, message } = result ?? { field: 'errcode', ok: 0, message: 'errmsg' };
  const code = reply?.[field], said = String(reply?.[message] ?? '').replace(/\s+/g, ' ').slice(0, 160);
  if (status < 200 || status >= 300) return { ok: false, status, ...(code === undefined ? {} : { code: String(code) }), error: `${label} answered HTTP ${status}${said ? `: ${said}` : ''}`, again: status === 429 || status >= 500 };
  if (code === undefined ? Boolean(result) : code !== ok) return { ok: false, status, ...(code === undefined ? {} : { code: String(code) }), error: code === undefined ? `${label} did not say that it took the message. Check the address.` : `${label} refused the message (${field} ${String(code)}${said ? `: ${said}` : ''})` };
  return { ok: true, status };
}

const failure = (error: unknown): Delivery => {
  const reason = error instanceof Error ? error.message : String(error);
  if (error instanceof NotSent) return { ok: false, error: `Could not connect: ${reason}`, again: true };
  return { ok: false, error: (error as Error)?.name === 'AbortError' || (error as Error)?.name === 'TimeoutError' ? `No answer within ${TIMEOUT_MS / 1000} s; the message may have arrived` : `The connection broke (${reason}); the message may have arrived` };
};

/** Sends notices to webhooks. Without a channel in the settings it sends nothing to anybody. */
export class WebhookNotifier implements Notifier {
  readonly manifest: CapabilityManifest = {
    id: 'notifier.webhook', version: '1.0.0', kind: 'notification', runtime: 'node', dataEgress: 'remote',
    description: 'Sends events that need a person to the channels in notifications.channels, as metadata only. Off until a channel is set.'
  };
  constructor(private readonly resolve: Resolve = host => lookup(host, { all: true, verbatim: true }), private readonly now = Date.now) {}

  async invoke({ notice, channel }: { notice: Notice; channel: NotificationChannel }): Promise<Delivery> { return await this.notify(notice, channel); }

  async notify(notice: Notice, channel: NotificationChannel, signal?: AbortSignal): Promise<Delivery> {
    const wrong = channelProblem(channel);
    if (wrong) return { ok: false, error: wrong };
    const format = formatOf(channel), request = format.request(notice, { url: new URL(channel.url), secret: channel.secret, now: this.now() });
    const host = request.url.hostname.replace(/^\[|\]$/g, ''), family = isIP(host);
    let addresses: Address[];
    try { addresses = family ? [{ address: host, family }] : await this.resolve(host); }
    catch (error) { return { ok: false, error: `The name of the server is not known (${(error as NodeJS.ErrnoException).code ?? 'DNS error'})`, again: true }; }
    if (!addresses.length) return { ok: false, error: 'The name of the server has no address', again: true };
    if (!channel.allowPrivateHosts && addresses.some(({ address }) => isPrivateAddress(address))) {
      return { ok: false, code: 'PRIVATE_ADDRESS', error: 'The address leads to this computer or its own network, so nothing was sent. If the server is yours, set allowPrivateHosts for this channel.' };
    }
    const limit = AbortSignal.timeout(TIMEOUT_MS);
    try { return judge(await post(request, addresses, signal ? AbortSignal.any([signal, limit]) : limit), format); }
    catch (error) { return failure(error); }
  }
}
