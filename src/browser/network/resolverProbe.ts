import { randomInt } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import https from 'node:https';
import { connect, isIP, type Socket } from 'node:net';
import { connect as connectTls } from 'node:tls';

/**
 * One question to one approved resolver, over the transport its address names (#81): udp, tcp, tls or https. Never the
 * operating system's resolver: a resolver given by name is found through its bootstrap addresses, as the core finds it.
 *
 * `timeout` means the endpoint gave no answer at all (silence, a refused or cut connection, a name its bootstrap
 * addresses cannot find). `unknown` is an answer that names no address, or a failure that does not blame the endpoint.
 */
export type Verdict = 'answered' | 'timeout' | 'unknown';
export type CheckResolver = (host: string, server: string, signal: AbortSignal, bootstrap?: string[]) => Promise<Verdict>;

const PATIENCE = 900;
const TYPES = [1, 28] as const;
const DEFAULT_PORT: Record<string, number> = { 'tcp:': 53, 'tls:': 853, 'https:': 443 };
interface Lookup { verdict: Verdict; addresses: string[] }
class Unanswered extends Error {}

function question(host: string, type: number): Buffer {
  const head = Buffer.from([0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
  head.writeUInt16BE(randomInt(65536), 0);
  const name = host.split('.').map(label => Buffer.concat([Buffer.from([label.length]), Buffer.from(label, 'latin1')]));
  return Buffer.concat([head, ...name, Buffer.from([0, 0, type, 0, 1])]);
}

const skipName = (message: Buffer, at: number): number => {
  for (;;) {
    const length = message.readUInt8(at);
    if (length >= 0xc0) return at + 2;
    if (!length) return at + 1;
    at += length + 1;
  }
};

/** The addresses in the answer to `asked`; none for a negative answer. Throws when it is no answer to that question. */
export function answersOf(message: Buffer, asked: Buffer): string[] {
  if (message.length < 12 || message.readUInt16BE(0) !== asked.readUInt16BE(0) || !(message[2] & 0x80)) throw new Error('not the answer to this question');
  if (message[3] & 0x0f) return [];
  let at = 12;
  for (let left = message.readUInt16BE(4); left; left--) at = skipName(message, at) + 4;
  const found: string[] = [];
  for (let left = message.readUInt16BE(6); left; left--) {
    at = skipName(message, at);
    const type = message.readUInt16BE(at), size = message.readUInt16BE(at + 8), data = message.subarray(at + 10, at + 10 + size);
    if (type === 1 && data.length === 4) found.push([...data].join('.'));
    if (type === 28 && data.length === 16) found.push(Array.from({ length: 8 }, (_, i) => data.readUInt16BE(i * 2).toString(16)).join(':'));
    at += 10 + size;
  }
  return found;
}

/** Both questions over one stream, each message behind its two-byte length (RFC 7766). */
function overStream(open: () => Socket, ready: string, questions: Buffer[], signal: AbortSignal): Promise<Buffer[]> {
  return new Promise((resolve, reject) => {
    const socket = open(), answers: Buffer[] = [];
    let received = Buffer.alloc(0);
    const end = (error?: Error) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      socket.destroy();
      if (error) reject(error); else resolve(answers);
    };
    const cancel = () => end(new Error('cancelled'));
    const timer = setTimeout(() => end(new Unanswered()), PATIENCE);
    signal.addEventListener('abort', cancel, { once: true });
    socket.once(ready, () => socket.write(Buffer.concat(questions.flatMap(item => [Buffer.from([item.length >> 8, item.length & 0xff]), item]))));
    socket.once('error', (error: NodeJS.ErrnoException) => end(error.syscall ? new Unanswered() : error));
    socket.once('close', () => end(new Unanswered()));
    socket.on('data', (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      while (received.length >= 2 && received.length >= received.readUInt16BE(0) + 2) {
        const size = received.readUInt16BE(0);
        answers.push(received.subarray(2, size + 2));
        received = received.subarray(size + 2);
        if (answers.length === questions.length) { end(); return; }
      }
    });
  });
}

/** One question to a DNS-over-HTTPS resolver (RFC 8484), connected to `address` and checked against its own name. */
function overHttps(url: URL, address: string, message: Buffer, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const request = https.request({
      host: address, port: Number(url.port || 443), path: url.pathname, method: 'POST', agent: false, signal, ...(isIP(host) ? {} : { servername: host }),
      headers: { host: url.host, accept: 'application/dns-message', 'content-type': 'application/dns-message', 'content-length': message.length }
    }, response => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => { size += chunk.length; if (size > 65535) request.destroy(new Error('too long')); else chunks.push(chunk); });
      response.once('end', () => { clearTimeout(timer); if (response.statusCode === 200) resolve(Buffer.concat(chunks)); else reject(new Error(`HTTP ${response.statusCode}`)); });
    });
    const timer = setTimeout(() => request.destroy(new Unanswered()), PATIENCE);
    request.once('error', (error: NodeJS.ErrnoException) => { clearTimeout(timer); reject(error.syscall ? new Unanswered() : error); });
    request.end(message);
  });
}

async function overUdp(host: string, endpoint: string, signal: AbortSignal): Promise<Lookup> {
  // One private client per endpoint. Never install the returned address.
  const resolver = new Resolver({ timeout: PATIENCE, tries: 1 });
  resolver.setServers([endpoint]);
  const cancel = () => resolver.cancel();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const answers = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]);
    if (signal.aborted) return { verdict: 'unknown', addresses: [] };
    const addresses = answers.flatMap(result => result.status === 'fulfilled' ? result.value : []);
    if (addresses.length) return { verdict: 'answered', addresses };
    // NXDOMAIN, no data, refusal and provider errors are not transport timeouts.
    return { verdict: answers.every(r => r.status === 'rejected' && r.reason?.code === 'ETIMEOUT') ? 'timeout' : 'unknown', addresses };
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

async function ask(host: string, server: string, signal: AbortSignal, bootstrap: string[]): Promise<Lookup> {
  const url = new URL(server);
  const name = url.hostname.replace(/^\[|\]$/g, '');
  const none = (verdict: Verdict): Lookup => ({ verdict, addresses: [] });
  if (signal.aborted || url.port === '0') return none('unknown');
  let address = name;
  if (!isIP(name)) {
    // Bootstrap entries are addresses, so this looks up one name and goes no deeper.
    const found = await Promise.all(bootstrap.map(item => isIP(item) ? `udp://${isIP(item) === 6 ? `[${item}]` : item}` : item)
      .filter(item => isIP(new URL(item).hostname.replace(/^\[|\]$/g, ''))).map(item => ask(name, item, signal, []).catch(() => none('unknown'))));
    if (signal.aborted) return none('unknown');
    const first = found.flatMap(item => item.addresses)[0];
    if (!first) return none('timeout');
    address = first;
  }
  const port = Number(url.port || DEFAULT_PORT[url.protocol] || 53);
  if (url.protocol === 'udp:') return await overUdp(host, `${isIP(address) === 6 ? `[${address}]` : address}:${port}`, signal);
  const questions = TYPES.map(type => question(host, type));
  try {
    let messages: Buffer[];
    if (url.protocol === 'tcp:') messages = await overStream(() => connect({ host: address, port }), 'connect', questions, signal);
    else if (url.protocol === 'tls:') messages = await overStream(() => connectTls({ host: address, port, ...(isIP(name) ? {} : { servername: name }) }), 'secureConnect', questions, signal);
    else if (url.protocol === 'https:') messages = await Promise.all(questions.map(message => overHttps(url, address, message, signal)));
    else return none('unknown');
    // A stream may answer in any order.
    const addresses = messages.flatMap(message => { const asked = questions.find(item => message.length > 1 && item.readUInt16BE(0) === message.readUInt16BE(0)); return asked ? answersOf(message, asked) : []; });
    return { verdict: addresses.length ? 'answered' : 'unknown', addresses };
  } catch (error) {
    return none(!signal.aborted && error instanceof Unanswered ? 'timeout' : 'unknown');
  }
}

export const checkResolver: CheckResolver = async (host, server, signal, bootstrap = []) => (await ask(host, server, signal, bootstrap)).verdict;
