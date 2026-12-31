import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, request, type IncomingMessage } from 'node:http';
import net, { type AddressInfo, type Server, type Socket } from 'node:net';
import { join, resolve } from 'node:path';

/**
 * Everything a Waymark opens to anywhere (#510): the connections and lookups of its Node and Electron processes
 * (exitWatch.cjs), and those of every Chromium it runs, out of the network log the browser itself keeps. For a lab in
 * which each account has a proxy on this computer, the rule is short: nothing leaves this computer, nobody is asked for
 * a name, and nobody but the proxy comes to the site.
 */
export interface Exit { who: string; what: 'connection' | 'lookup' | 'datagram'; to: string; why: string }
/** A request of a browser and the way it took: `DIRECT`, or `PROXY host:port` in the words of Chromium. */
export interface Asked { who: string; url: string; way: string }

const NEAR = /^(?:127\.\d+\.\d+\.\d+|::1|::ffff:127\..*|0\.0\.0\.0|localhost|.*\.localhost)$/i;
const isNear = (host: string) => NEAR.test(host.replace(/^\[|\]$/g, ''));
const apart = (address: string) => { const at = address.lastIndexOf(':'); return { host: address.slice(0, at).replace(/^\[|\]$/g, ''), port: Number(address.slice(at + 1)) }; };

interface NetEvent { type: number; source: { id: number }; params?: Record<string, any> }
interface Found { what: Exit['what']; host: string; port: number; to: string; why: string }

/** One network log. A browser that was ended leaves it without its end, so it is read line by line. */
export function readNetLog(path: string): { found: Found[]; asked: Array<Omit<Asked, 'who'>> } {
  const [first, ...lines] = readFileSync(path, 'utf8').split('\n');
  const { constants } = JSON.parse(`${first.replace(/,\s*$/, '')}}`) as { constants: { logEventTypes: Record<string, number> } };
  const names = new Map(Object.entries(constants.logEventTypes).map(([name, id]) => [id, name]));
  const events = lines.flatMap(line => { try { return [JSON.parse(line.replace(/(?:,|\]\}?,?)\s*$/, '')) as NetEvent]; } catch { return []; } }).filter(({ source }) => source);
  // From a socket to the request it was opened for: whoever is started for another names it.
  const url = new Map<number, string>(), near = new Map<number, Set<number>>(), way = new Map<number, string>(), datagrams = new Map<number, string>();
  const tie = (a: number, b: number) => { for (const [from, to] of [[a, b], [b, a]]) near.set(from, (near.get(from) ?? new Set()).add(to)); };
  const opened: Array<Omit<Found, 'why'> & { source: number }> = [];
  for (const { type, source: { id }, params = {} } of events) {
    if (params.source_dependency) tie(id, params.source_dependency.id);
    if (typeof params.url === 'string' && !url.has(id)) url.set(id, params.url);
    switch (names.get(type)) {
      case 'PROXY_RESOLUTION_SERVICE_RESOLVED_PROXY_LIST': way.set(id, String(params.proxy_info ?? params.pac_string ?? '')); break;
      case 'TCP_CONNECT_ATTEMPT': if (params.address) opened.push({ what: 'connection', to: params.address, ...apart(params.address), source: id }); break;
      // A job is a question that nothing at hand could answer. What goes to a name server by itself has no job (WebRTC).
      case 'HOST_RESOLVER_MANAGER_JOB': case 'DNS_TRANSACTION': {
        const asked = String(params.host ?? params.hostname ?? '').replace(/^\w+:\/\//, '').replace(/^(?:_\d+\.)?_https\.|:\d+$|\.$/g, '');
        if (asked) opened.push({ what: 'lookup', to: asked, host: asked, port: 0, source: id });
        break;
      }
      case 'UDP_CONNECT': if (params.address) datagrams.set(id, params.address); break;
      // Connected without a word is how Chromium finds out whether there is a line for IPv6.
      case 'UDP_BYTES_SENT': { const to = params.address ?? datagrams.get(id) ?? '?:0'; opened.push({ what: 'datagram', to, ...apart(to), source: id }); break; }
    }
  }
  const reason = (id: number): string | undefined => {
    const seen = new Set([id]);
    for (let round = [id]; round.length && seen.size < 400;) {
      const named = round.map(one => url.get(one)).find(Boolean);
      if (named) return named;
      round = round.flatMap(one => [...near.get(one) ?? []]).filter(one => !seen.has(one) && seen.add(one));
    }
    return undefined;
  };
  return {
    found: opened.map(({ source, ...item }) => ({ ...item, why: reason(source) ?? 'for no request' })),
    asked: [...way].flatMap(([id, taken]) => { const wanted = reason(id); return wanted && /^(?:https?|wss?):/.test(wanted) ? [{ url: wanted, way: taken }] : []; })
  };
}

interface Note { kind: 'connect' | 'lookup' | 'udp' | 'browser'; host?: string; port?: number; by?: string[]; program?: string; log?: string }

export class ExitWatch {
  private readonly guarded = new Set<number>();
  constructor(readonly folder: string) { mkdirSync(folder, { recursive: true }); }
  /** For the process of Waymark, and all it starts. */
  env(run: string): Record<string, string> {
    const folder = join(this.folder, run);
    mkdirSync(folder, { recursive: true });
    return { EXIT_WATCH: folder, NODE_OPTIONS: `--require=${resolve('tests/fixtures/exitWatch.cjs').replaceAll('\\', '/')}` };
  }
  /** Switches for the desktop app, which is a Chromium itself. */
  args(run: string): string[] { return [`--log-net-log=${join(this.folder, run, 'net-window.json')}`]; }
  /** A port on this computer that only the proxy of the lab may come to. */
  guard(port: number): void { this.guarded.add(port); }
  /** Has the process of Waymark ask the careless way: by itself, in the session of the window's own pages, and in the default one. */
  trap(run: string, wishes: { node: string; pages: string; nobody: string }): void { writeFileSync(join(this.folder, run, 'trap.txt'), JSON.stringify(wishes)); }

  private files(run: string, kind: 'node' | 'net'): string[] { const folder = join(this.folder, run); return readdirSync(folder).filter(name => name.startsWith(`${kind}-`)).map(name => join(folder, name)); }
  private notes(run: string): Note[] { return this.files(run, 'node').flatMap(path => readFileSync(path, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as Note)); }
  private logs(run: string) {
    const started = this.notes(run).filter(({ kind }) => kind === 'browser');
    return this.files(run, 'net').map(path => ({ who: started.find(({ log }) => log && resolve(log) === resolve(path))?.program ?? 'the window', ...readNetLog(path) }));
  }

  /** What left this computer, asked for a name, or came to the site past the proxy. */
  outside(run: string): Exit[] {
    const past = ({ what, host, port }: Omit<Found, 'to' | 'why'>) => !isNear(host) || what === 'connection' && this.guarded.has(port);
    const words = { connect: 'connection', lookup: 'lookup', udp: 'datagram' } as const;
    const node = this.notes(run).flatMap(({ kind, host = '?', port = 0, by = [] }) => kind === 'browser' ? [] : [{ what: words[kind], host, port, to: port ? `${host}:${port}` : host, why: by.slice(0, 4).join(' < ') || 'inside Node' }]);
    return [{ who: 'Node', found: node }, ...this.logs(run)].flatMap(({ who, found }) => found.filter(past).map(({ what, to, why }) => ({ who, what, to, why })));
  }
  /** What the browsers asked for beyond this computer, and which way it went. */
  asked(run: string): Asked[] { return this.logs(run).flatMap(({ who, asked }) => asked.filter(({ url }) => !isNear(new URL(url).hostname)).map(item => ({ who, ...item }))); }
  /** How much there was to look at. */
  size(run: string): { node: number; browsers: Record<string, number> } {
    const browsers: Record<string, number> = {};
    for (const { who, found } of this.logs(run)) browsers[who] = (browsers[who] ?? 0) + found.length;
    return { node: this.notes(run).filter(({ kind }) => kind !== 'browser').length, browsers };
  }
}

/** One line for each kind of exit, with how often it happened. */
export function told(exits: Exit[]): string[] {
  const seen = new Map<string, number>();
  for (const { who, what, to, why } of exits) { const line = `${who}: ${what} ${to} (${why})`; seen.set(line, (seen.get(line) ?? 0) + 1); }
  return [...seen].map(([line, times]) => `${times} x ${line}`);
}

/** The names with `word` in them that any program asked Windows for lately: Python, a helper, the system itself. A name that does not exist stays there for minutes, too. */
export function lookedUpByWindows(word: string): string[] {
  if (process.platform !== 'win32') return [];
  const printed = execFileSync('ipconfig', ['/displaydns'], { encoding: 'latin1', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  return [...new Set(printed.match(/[\w.-]+/g)?.filter(name => name.includes(word)))];
}

// ------------------------------------------------------------------------------------------------------------- the lab
/** A proxy for HTTP and one for SOCKS5 with a login. Only they know where the names lead; any other name is noted and refused. */
export async function labProxy(names: Record<string, number>) {
  const passed: Array<{ by: 'http' | 'socks5'; host: string; port: number; known: boolean }> = [], servers: Server[] = [], sent = new Set<number>();
  const portOf = (host: string) => Object.entries(names).find(([name]) => host === name || host.endsWith(`.${name}`))?.[1];
  const listen = async (server: Server) => { servers.push(server); await new Promise<void>(done => server.listen(0, '127.0.0.1', done)); return (server.address() as AddressInfo).port; };
  const http = createServer((asked, answer) => {
    const { hostname, port, pathname, search } = new URL(asked.url!), lead = portOf(hostname);
    passed.push({ by: 'http', host: hostname, port: Number(port || 80), known: lead !== undefined });
    if (lead === undefined) { answer.writeHead(502).end(); return; }
    const onward = request({ host: '127.0.0.1', port: lead, path: pathname + search, method: asked.method, headers: asked.headers, agent: false }, reply => { answer.writeHead(reply.statusCode!, reply.headers); reply.pipe(answer); });
    onward.on('error', () => answer.destroy()).on('socket', socket => { socket.once('connect', () => { sent.add(socket.localPort!); }); });
    asked.pipe(onward);
  });
  const join = (client: Socket, lead: number, ready: () => void) => {
    const site = net.connect({ host: '127.0.0.1', port: lead }, () => { sent.add(site.localPort!); ready(); site.pipe(client); client.pipe(site); });
    site.on('error', () => client.destroy()); client.on('error', () => site.destroy()); client.on('close', () => site.destroy());
  };
  http.on('connect', (asked: IncomingMessage, client: Socket) => {
    const { host, port } = apart(asked.url!), lead = portOf(host);
    passed.push({ by: 'http', host, port, known: lead !== undefined });
    client.on('error', () => undefined);
    if (lead === undefined) { client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); return; }
    join(client, lead, () => client.write('HTTP/1.1 200 OK\r\n\r\n'));
  });
  const socks = net.createServer(client => {
    let step = 0, buffer = Buffer.alloc(0);
    client.on('error', () => undefined);
    const read = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (step === 0 && buffer.length >= 2 && buffer.length >= 2 + buffer[1]) { buffer = buffer.subarray(2 + buffer[1]); step = 1; client.write(Buffer.from([5, 2])); }
      if (step === 1 && buffer.length >= 2 && buffer.length >= 3 + buffer[1] && buffer.length >= 3 + buffer[1] + buffer[2 + buffer[1]]) { buffer = buffer.subarray(3 + buffer[1] + buffer[2 + buffer[1]]); step = 2; client.write(Buffer.from([1, 0])); }
      if (step === 2 && buffer.length >= 5) {
        const named = buffer[3] === 3, size = named ? buffer[4] + 1 : buffer[3] === 1 ? 4 : 16;
        if (buffer.length < 4 + size + 2) return;
        const host = named ? buffer.subarray(5, 4 + size).toString('latin1') : [...buffer.subarray(4, 4 + size)].join('.'), port = buffer.readUInt16BE(4 + size), lead = portOf(host);
        client.off('data', read); client.pause();
        passed.push({ by: 'socks5', host, port, known: lead !== undefined });
        if (lead === undefined) { client.end(Buffer.from([5, 4, 0, 1, 0, 0, 0, 0, 0, 0])); return; }
        join(client, lead, () => { client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])); client.resume(); });
      }
    };
    client.on('data', read);
  });
  const [httpPort, socksPort] = [await listen(http), await listen(socks)];
  return {
    http: `http://127.0.0.1:${httpPort}`, socks: `socks5://account:Kestrel-9@127.0.0.1:${socksPort}`,
    /** Whom they were asked for, and the ports from which they came to the site. */
    passed, sent,
    close() { for (const server of servers) { (server as { closeAllConnections?(): void }).closeAllConnections?.(); server.close(); } }
  };
}
