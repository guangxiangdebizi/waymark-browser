// Loaded before everything else in each Node and Electron process of a Waymark under test (NODE_OPTIONS=--require): writes
// down every connection it opens and every name it asks for, whoever does it and with whatever module, and has each
// Chromium it starts keep its own network log. Read by exitWatch.ts.
const { createHook } = require('node:async_hooks');
const { appendFileSync, existsSync, readFileSync } = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');
const { join } = require('node:path');
const { isMainThread, threadId } = require('node:worker_threads');

const folder = process.env.EXIT_WATCH, file = join(folder, `node-${process.pid}-${threadId}.jsonl`);
const note = entry => appendFileSync(file, `${JSON.stringify(entry)}\n`);
// The handles below all of net, tls, http, fetch, WebSocket and dns.
const KINDS = { TCPCONNECTWRAP: 'connect', GETADDRINFOREQWRAP: 'lookup', QUERYWRAP: 'lookup', UDPSENDWRAP: 'udp' };
createHook({
  init(_id, type, _trigger, resource) {
    const kind = KINDS[type];
    if (!kind) return;
    const { address, port, hostname } = resource ?? {};
    note({ kind, host: address ?? hostname, port, by: new Error().stack.split('\n').slice(2).filter(line => !line.includes('node:internal')).slice(0, 8).map(line => line.trim()) });
  }
}).enable();

const cp = require('node:child_process');
let browsers = 0;
for (const name of ['spawn', 'execFile']) {
  const start = cp[name];
  cp[name] = (program, args, ...rest) => {
    if (Array.isArray(args) && args.some(arg => String(arg).startsWith('--user-data-dir='))) {
      const log = join(folder, `net-${process.pid}-${threadId}-${++browsers}.json`);
      note({ kind: 'browser', program: String(program).split(/[\\/]/).at(-1), log });
      args = [`--log-net-log=${log}`, ...args];
    }
    return start.call(cp, program, args, ...rest);
  };
}
syncBuiltinESMExports();

// The proof that the watch is not blind: what a careless line in this process would do.
if (isMainThread && !process.argv.some(arg => /keeperEntry|exitGuardEntry/.test(arg))) {
  const wish = join(folder, 'trap.txt');
  const timer = setInterval(() => {
    if (!existsSync(wish)) return;
    clearInterval(timer);
    const { node, pages, nobody } = JSON.parse(readFileSync(wish, 'utf8'));
    void fetch(node).catch(() => undefined);
    if (!process.versions.electron) return;
    // From here, because the policy of a page would stop its request first.
    const { session } = require('electron');
    void session.fromPartition('persist:waymark-ui').fetch(pages).catch(() => undefined);
    void session.defaultSession.fetch(nobody).catch(() => undefined);
  }, 250);
  timer.unref();
}
