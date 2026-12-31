import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { scanSource, scanTree } from '../scripts/check-arch-gates.mjs';
import { EXITS, idleExits, WAYS } from '../scripts/exit-gates.mjs';

const RULES = new Set(['exit-has-a-name', 'window-names-its-session']);
const found = (path: string, code: string) => scanSource(path, code).filter(({ rule }) => RULES.has(rule)).map(({ rule, line, message }) => `${rule} ${line} ${message.split(/: (?:this file|uiSession)/)[0]}`);

test('#510: a file that opens a connection or asks for a name has a line that says what and on whose route', () => {
  const ways: Record<string, string> = {
    'await fetch(address);': 'fetch', 'const get = input.fetch ?? fetch;': 'fetch', 'await globalThis.fetch(address);': 'globalThis.fetch',
    "import { request } from 'node:https';\nrequest(address);": 'request of node:https', "import http from 'node:http';\nhttp.get(address);": 'get of node:http',
    "import http from 'http';\nimport https from 'https';\n(secure ? https : http).request(address);": 'https', "import * as net from 'node:net';\nnet.connect(443, host);": 'connect of node:net',
    "import tls from 'node:tls';\ntls.connect({ host });": 'connect of node:tls', "import { lookup } from 'node:dns/promises';\nawait lookup(host);": 'lookup of node:dns/promises',
    "import { createSocket } from 'node:dgram';\ncreateSocket('udp4');": 'createSocket of node:dgram', "import { fetch as ask } from 'undici';\nask(address);": 'fetch of undici',
    "const { connect } = await import('node:net');": 'loads node:net', 'new WebSocket(address);': 'WebSocket', 'new EventSource(address);': 'EventSource', 'navigator.sendBeacon(address);': 'sendBeacon',
    "import { net } from 'electron';\nnet.request(address);": 'net.request of Electron', "import { net } from 'electron';\nnet.fetch(address);": 'net.fetch',
    "import { session } from 'electron';\nsession.fromPartition('x');": 'session.fromPartition', "import { session } from 'electron';\nsession.defaultSession.fetch(address);": 'session.defaultSession',
    'await context.request.get(address);': 'request.get of Playwright', 'await route.fetch();': 'route.fetch of Playwright',
    'await chromium.launchPersistentContext(folder);': 'launchPersistentContext of Playwright', 'spawn(program, [`--user-data-dir=${folder}`]);': 'starts a browser'
  };
  for (const [code, what] of Object.entries(ways)) {
    const lines = code.split('\n').length, [first, ...more] = found('src/browser/newRoad.ts', code);
    assert.ok(first?.startsWith('exit-has-a-name ') && first.endsWith(what) && !more.length, `${code}: ${first}`);
    assert.ok(Number(first.split(' ')[1]) <= lines);
    assert.deepEqual(found('src/browser/network/dial.ts', code), [], 'a file with a line may');
  }
  assert.match(scanSource('src/browser/newRoad.ts', 'await fetch(address);')[0].message, /ownRequests.*EXITS|EXITS.*ownRequests/s);
});

test('#510: listening, looking at an address, types and a way that is handed in open nothing', () => {
  for (const code of [
    "import { createServer, isIP } from 'node:net';\ncreateServer().listen(0); isIP(host);", "import http from 'node:http';\nhttp.createServer();", "import type { Socket } from 'node:net';", "import { type Socket } from 'node:net';",
    "import { IncomingMessage } from 'node:http';\nconst path = (asked: IncomingMessage) => asked.url;", "import net from 'node:net';\nlet socket: net.Socket;", "import { WebSocket, WebSocketServer } from 'ws';\nif (one.readyState === WebSocket.OPEN) one.send(text);",
    'export async function load(fetch: typeof globalThis.fetch) { return await fetch(address); }', 'function of(store) { const fetch = sessionFetch(store); return fetch(address); }', 'const { fetch } = ports; await fetch(address);',
    'interface Ports { fetch?: typeof fetch }', 'await this.ports.fetch(address);', "const kinds = { fetch: 'request' };", "import { fetch } from './ways.js';\nawait fetch(address);"
  ]) assert.deepEqual(found('src/browser/x.ts', code), [], code);
  assert.deepEqual(found('src/app/shell/page.js', "fetch('/api/tabs');"), [], 'a page of Waymark is held by its policy and its session');
  assert.equal(found('src/app/shellTargets.ts', 'fetch(address);').length, 1);
});

test('#510: a window that names no session is refused, whoever opens it', () => {
  assert.match(found('src/app/new.ts', "new BrowserWindow({ width: 300, webPreferences: { sandbox: true } });")[0], /^window-names-its-session 1 /);
  assert.match(found('src/app/new.ts', 'new WebContentsView();')[0], /^window-names-its-session/);
  assert.deepEqual(found('src/app/new.ts', 'new BrowserWindow({ webPreferences: { sandbox: true, session: uiSession() } });'), []);
  assert.deepEqual(found('src/app/new.ts', 'new WebContentsView({ webContents: made });'), []);
});

test('#510: an Electron import alias or a literal property key does not change the route', () => {
  for (const code of [
    "import { net as remote } from 'electron'; remote.fetch(address);",
    "import * as electron from 'electron'; electron.net.request(address);",
    "import { session as sessions } from 'electron'; sessions.fromPartition('x');",
    "globalThis['fetch'](address);"
  ]) assert.match(found('src/app/new.ts', code)[0], /^exit-has-a-name /, code);
});

test('#510: the window names a session in webPreferences, not in a label or a comment', () => {
  for (const code of [
    "new BrowserWindow({ title: 'session' });",
    'new BrowserWindow({ webPreferences: { /* session */ sandbox: true } });',
    'new BrowserWindow({ webContents: made });',
    'new BrowserWindow({ webPreferences: { session: undefined } });',
    'new BrowserWindow({ webPreferences: { session, ...unknown } });',
    "import { BrowserWindow as Popup } from 'electron'; new Popup({});",
    "import * as electron from 'electron'; new electron.WebContentsView({});"
  ]) assert.match(found('src/app/new.ts', code)[0], /^window-names-its-session /, code);
  assert.deepEqual(found('src/app/new.ts', 'new BrowserWindow({ webPreferences: { ...defaults, session } });'), []);
});

test('#510: the source passes, and every line of the list is needed, has a reason and one of the ways', () => {
  assert.deepEqual(scanTree('src').filter(({ rule }) => RULES.has(rule)), []);
  assert.deepEqual(idleExits((path: string) => readFileSync(path, 'utf8')), [], 'a file on the list that opens nothing: take it off, or it excuses what comes into it next');
  for (const [path, [way, what]] of Object.entries(EXITS) as Array<[string, [string, string]]>) assert.ok(WAYS.has(way) && what.length > 15, path);
});
