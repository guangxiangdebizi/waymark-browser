'use strict';
// Waymark from Node.js, with nothing but what Node.js brings. The same meaning as `WaymarkClient` in Python
// (cli/src/waymark_browser/sdk.py): one call is one request, and no failed action is ever repeated.
const http = require('node:http');
const https = require('node:https');
const { identityHeaders, isIssuer, isLoopback, locate, masterToken, version } = require('./discover.cjs');
const { errorOf, ...errors } = require('./errors.cjs');

const PROTOCOL_VERSION = '2025-03-26';
const END_MARKER = '\n[END_UNTRUSTED_PAGE_CONTENT';
/** Waymark closes a connection that was quiet for 5 s. One that was quiet for longer than this is not used again. */
const IDLE_MS = 3_000;

/** JSON-RPC messages of a JSON or event-stream answer. */
function messagesOf(body, type) {
  if (!body.trim()) return [];
  if (!type.includes('text/event-stream')) { const data = JSON.parse(body); return Array.isArray(data) ? data : [data]; }
  const messages = [];
  let chunk = [];
  // Only CR, LF and CRLF end a line of an event stream; page text may hold U+2028 and the like.
  for (const line of [...body.split(/\r\n|\r|\n/), '']) {
    if (line.startsWith('data:')) chunk.push(line.slice(line[5] === ' ' ? 6 : 5));
    else if (!line && chunk.length) {
      try { messages.push(JSON.parse(chunk.join('\n'))); } catch { /* not a message */ }
      chunk = [];
    }
  }
  return messages;
}

/** The value a tool returned, without the envelope that marks page content; what it refused is thrown. */
function valueOf(result) {
  const text = result?.content?.find(item => item.type === 'text')?.text ?? '';
  const start = text.indexOf('\n'), end = text.lastIndexOf(END_MARKER);
  let value = text.startsWith('[UNTRUSTED_PAGE_CONTENT') && start >= 0 && start < end ? text.slice(start + 1, end) : text;
  try { value = JSON.parse(value); } catch { /* plain text */ }
  if (result?.isError) throw value && typeof value === 'object' ? errorOf(String(value.error), value.code, value) : errorOf(String(value));
  return value;
}

function refusalOf(status, body) {
  let message = body, data;
  try {
    const answer = JSON.parse(body), said = answer.error;
    // Who may do this: /mcp answers in JSON-RPC, everything else with error and code.
    data = said && typeof said === 'object' ? said.data : answer;
    message = (said && typeof said === 'object' ? said.message : said) || body;
  } catch { /* not JSON */ }
  return errorOf(`HTTP ${status}: ${message}`, data?.code, data);
}

const defined = object => Object.fromEntries(Object.entries(object ?? {}).filter(([, value]) => value !== undefined));

// What the app gives a call that says nothing about its time, and how much longer a client waits than a call may take:
// with 120 s for both, the client left a moment before the answer that says how far the call had got.
const APP_MS = 120_000, MARGIN_MS = 30_000, USUAL_MS = APP_MS + MARGIN_MS, SCROLL_MS = 4_000;
/** How long a tool call wants to work by its own arguments, as in src/mcp/pipeline.ts; undefined when no longer than usual. */
function patience(tool, args, usual) {
  // A shorter limit is the caller's own word and stays.
  if (usual < APP_MS) return undefined;
  const asked = [args.timeoutMs, args.timeout, args.ms, args.budgetMs, args.readinessMs, args.deadlineMs, args.deadlineAt - Date.now(), args.readyWhen?.timeoutMs, args.expect?.timeoutMs, args.for === 'time' ? Number(args.value) : 0, tool === 'read' ? args.scrolls * SCROLL_MS : 0];
  const longest = Math.max(0, ...asked.filter(Number.isFinite));
  return longest + MARGIN_MS > usual ? Math.min(longest + MARGIN_MS, 2 ** 31 - 1) : undefined;
}

class WaymarkClient {
  #token; #authorized = false; #proving; #agent; #busy = 0; #quietSince = 0; #nextId = 1;

  constructor(options = {}) {
    if (typeof options === 'string') options = { url: options };
    const { url, agent, session, window, timeoutMs = USUAL_MS, token } = options;
    if (!(timeoutMs > 0)) throw new TypeError('timeoutMs is a number of milliseconds above 0');
    this.headers = identityHeaders({ agent, session, window });
    this.url = locate(url, this.headers['X-Waymark-Session']);
    this.timeoutMs = timeoutMs;
    // Sent only after this address has proved that it made it.
    this.#token = token || process.env.WAYMARK_TOKEN || undefined;
  }

  /** Calls any tool, also those without a method here; `tools()` lists them. */
  async call(tool, args = {}, options) { return valueOf(await this.#rpc('tools/call', { name: tool, arguments: defined(args) }, { timeoutMs: patience(tool, args, this.timeoutMs), ...options })); }
  async tools(options) { return (await this.#rpc('tools/list', {}, options)).tools ?? []; }

  tabs(args, options) { return this.call('tabs', args, options); }
  open(url, args, options) { return this.call('tabs', { ...args, action: 'new', url }, options); }
  closeTab(page, options) { return this.call('tabs', { action: 'close', page }, options); }
  navigate(args, options) { return this.call('navigate', typeof args === 'string' ? { url: args } : args, options); }
  snapshot(args, options) { return this.call('snapshot', args, options); }
  read(args, options) { return this.call('read', args, options); }
  act(args, options) { return this.call('act', args, options); }
  batch(args, options) { return this.call('batch', Array.isArray(args) ? { steps: args } : args, options); }
  profiles(args, options) { return this.call('profiles', args, options); }
  authStatus(args, options) { return this.call('auth_status', typeof args === 'string' || Array.isArray(args) ? { sites: args } : args, options); }

  /** The JSON API of the console: GET without a body, POST with one. */
  async api(path, body, options) {
    const { text } = await this.#request(body === undefined ? 'GET' : 'POST', '/api/' + String(path).replace(/^\/+/, ''), body, {}, options);
    return text ? JSON.parse(text) : undefined;
  }
  /**
   * A DevTools address of a signed-in profile for another program: Playwright, Puppeteer, Stagehand (#106). It ends with
   * `end()` or `await using`, and by itself when its time is over or its client has been gone for half a minute.
   */
  async cdpLease(profile = 'default', { ttlSeconds = 3600, task, ...options } = {}) {
    const local = { 'X-Waymark-Local-Settings': '1' };
    const lease = JSON.parse((await this.#request('POST', `/api/profiles/${encodeURIComponent(profile)}/cdp-lease`, defined({ ttlSeconds, task }), local, options)).text);
    let ended;
    // A Waymark that is gone has ended it already.
    const end = () => ended ??= this.#request('DELETE', `/api/cdp-lease/${lease.id}`, {}, local).then(() => undefined, error => { if (!(error instanceof errors.WaymarkError)) throw error; });
    return { ...lease, end, [Symbol.asyncDispose]: end };
  }

  /** What /health says, or undefined where no Waymark answers. */
  async health(options) {
    try { const data = JSON.parse((await this.#request('GET', '/health', undefined, {}, options)).text); return data?.ok ? data : undefined; }
    catch (error) { if (error instanceof errors.WaymarkError || error instanceof SyntaxError) return undefined; throw error; }
  }

  /** Closes the connections; the task and its tabs stay. A later call opens a new one. */
  async close() { this.#agent?.destroy(); this.#agent = undefined; }
  async [Symbol.asyncDispose]() { await this.close(); }

  async #rpc(method, params, options) {
    const id = this.#nextId++;
    const headers = { Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': PROTOCOL_VERSION, 'X-Waymark-Stateless': '1' };
    const { text, type } = await this.#request('POST', '/mcp', { jsonrpc: '2.0', id, method, params }, headers, options);
    let messages;
    try { messages = messagesOf(text, type); } catch { throw errorOf(`The program at ${this.url} did not answer as Waymark does. Check the address.`); }
    const reply = messages.find(message => message?.id === id);
    if (!reply) throw errorOf(`No response to ${method}`);
    if (reply.error) throw errorOf(reply.error.message ?? JSON.stringify(reply.error), reply.error.data?.code, reply.error.data);
    return reply.result;
  }

  async #request(method, path, body, headers, options) {
    if (this.#token && !this.#authorized && !path.startsWith('/health')) await this.#authorize(this.#token, options);
    try { return await this.#send(method, path, body, headers, options); }
    catch (error) {
      // Refused before anything read the request, so sending it again repeats nothing.
      const token = error.code === 'TOKEN_REQUIRED' && !this.#authorized && isLoopback(this.url) ? masterToken(this.url) : undefined;
      if (!token) throw error;
      await this.#authorize(token, options);
      return await this.#send(method, path, body, headers, options);
    }
  }

  /** Calls made side by side wait for one proof. */
  async #authorize(token, options) {
    this.#proving ??= isIssuer(token, this.url, async path => (await this.#send('GET', path, undefined, {}, options)).text).finally(() => { this.#proving = undefined; });
    if (!await this.#proving) throw errorOf(`The program at ${this.url} is not the Waymark that made this token, so the token was not sent. Check url and WAYMARK_TOKEN.`, 'TOKEN_INVALID');
    this.#token = token;
    this.#authorized = true;
  }

  #connection() {
    if (this.#agent && !this.#busy && performance.now() - this.#quietSince > IDLE_MS) void this.close();
    const { Agent } = this.url.startsWith('https:') ? https : http;
    // A proxy of the environment must not carry calls to this computer. For other addresses it applies, where Node.js can.
    return this.#agent ??= new Agent({ keepAlive: true, ...(isLoopback(this.url) ? {} : { proxyEnv: process.env }) });
  }

  #send(method, path, body, headers, { signal, timeoutMs = this.timeoutMs } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(signal.reason); return; }
      const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const target = this.url + path;
      let connected = false, timer;
      const request = (target.startsWith('https:') ? https : http).request(target, {
        method, agent: this.#connection(),
        headers: { ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}), ...this.headers, ...headers, ...(this.#authorized ? { Authorization: `Bearer ${this.#token}` } : {}) }
      });
      this.#busy++;
      const end = (settle, value) => {
        if (timer === undefined) return;
        clearTimeout(timer);
        timer = undefined;
        signal?.removeEventListener('abort', aborted);
        this.#busy--;
        this.#quietSince = performance.now();
        settle(value);
      };
      const stop = error => { end(reject, error); request.destroy(); };
      const aborted = () => stop(signal.reason);
      // Bounds the whole call, also an answer that keeps trickling in.
      timer = setTimeout(() => stop(errorOf(`No complete answer from Waymark within ${timeoutMs} ms (${path.split('?')[0]}).`, 'TIMEOUT', { timeoutMs, dispatched: connected ? 'unknown' : 'none' })), timeoutMs);
      signal?.addEventListener('abort', aborted, { once: true });
      const lost = error => end(reject, connected
        ? errorOf(`The connection to Waymark at ${this.url} broke (${error.message}). The call may have taken effect: look before repeating it.`, 'CONNECTION_LOST', { dispatched: 'unknown' })
        : errorOf(`Waymark is not reachable at ${this.url} (${error.code ?? error.message}).`, 'NOT_RUNNING', { dispatched: 'none' }));
      request.on('error', lost);
      request.on('socket', socket => { if (request.reusedSocket || !socket.connecting) connected = true; else socket.once(target.startsWith('https:') ? 'secureConnect' : 'connect', () => { connected = true; }); });
      request.on('response', response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('error', lost);
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (response.statusCode >= 300) end(reject, refusalOf(response.statusCode, text));
          else end(resolve, { text, type: response.headers['content-type'] ?? '' });
        });
      });
      request.end(data);
    });
  }
}

module.exports = { WaymarkClient, ...errors, version };
