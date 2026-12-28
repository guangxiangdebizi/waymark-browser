'use strict';
// Which Waymark to talk to and as whom: the rules of the command line (cli/src/waymark_browser/identity.py, routing.py,
// access.py), so that a program and the CLI beside it are the same agent in the same task. tests/npm_sdk.test.ts
// compares the two.
const { createHash, createHmac, randomBytes, timingSafeEqual } = require('node:crypto');
const { existsSync, readFileSync, statSync } = require('node:fs');
const { BlockList, isIP } = require('node:net');
const { homedir, hostname } = require('node:os');
const { join } = require('node:path');
const { isatty } = require('node:tty');
const { version } = require('../package.json');
const { WaymarkError } = require('./errors.cjs');

const DEFAULT_URL = 'http://127.0.0.1:9510';
const MARKERS = [
  ['claude-code', ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID'], []],
  ['codex', ['CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'CODEX_MANAGED_BY_NPM'], []],
  ['workbuddy', [], ['WORKBUDDY_']],
  ['codebuddy', [], ['CODEBUDDY_']],
  ['gemini-cli', ['GEMINI_CLI'], []],
  ['cursor', ['CURSOR_AGENT'], []],
  ['opencode', ['OPENCODE'], ['OPENCODE_']],
  ['qwen-code', ['QWEN_CODE'], []]
];
const SESSIONS = [['claude-code', 'CLAUDE_CODE_SESSION_ID'], ['codex', 'CODEX_THREAD_ID'], ['codex', 'CODEX_SESSION_ID'], ['cursor', 'CURSOR_CONVERSATION_ID']];

/** Text that fits into a header: control characters dropped, what is not ASCII percent-encoded. */
function ascii(value, limit = 120) {
  if (!value) return undefined;
  const text = [...[...String(value).toWellFormed()].filter(ch => ch.codePointAt(0) >= 32 && ch !== '\x7f').join('').trim()].slice(0, limit);
  return text.map(ch => ch.codePointAt(0) < 127 && ch !== '%' ? ch : encodeURIComponent(ch)).join('') || undefined;
}

function identityHeaders({ agent, session, window }, env = process.env, interactive = isatty(0)) {
  const headers = { 'X-Waymark-Client': `cli/${version}` };
  let found = ascii(agent || env.WAYMARK_AGENT, 60), source = 'declared';
  if (!found) {
    source = 'env';
    if (env.AI_AGENT) found = ascii(env.AI_AGENT.split('_')[0], 60);
    else found = MARKERS.find(([, exact, prefixes]) => exact.some(name => env[name]) || Object.keys(env).some(key => prefixes.some(prefix => key.startsWith(prefix))))?.[0];
    if (!found && interactive) { found = 'human'; source = 'tty'; }
  }
  if (found) Object.assign(headers, { 'X-Waymark-Agent': found, 'X-Waymark-Agent-Source': source });
  const declared = ascii(session || env.WAYMARK_SESSION), own = found && SESSIONS.find(([name, key]) => name === found && env[key]);
  if (declared) Object.assign(headers, { 'X-Waymark-Session': declared, 'X-Waymark-Session-Source': 'declared' });
  else if (own) Object.assign(headers, { 'X-Waymark-Session': `${own[0]}-${ascii(env[own[1]], 40)}`, 'X-Waymark-Session-Source': 'env' });
  else headers['X-Waymark-Session'] = `terminal-${process.ppid}`;
  // Who started this program, and a mark of the computer its number belongs to (src/core/callers.ts).
  headers['X-Waymark-Process'] = `${process.ppid}@${['win32', 'darwin'].includes(process.platform) ? process.platform : 'linux'}/${createHash('sha256').update(hostname().toLowerCase()).digest('hex').slice(0, 12)}`;
  const pane = ascii(window || env.WAYMARK_WINDOW);
  if (pane) headers['X-Waymark-Window'] = pane;
  return headers;
}

/** The port that a side-by-side rollout gave this session (docs/rollout-routing.md), or undefined where there is none. */
function routedPort(session, home = homedir()) {
  const ledger = join(home, '.waymark', 'rollout.sqlite');
  if (!existsSync(ledger)) return undefined;
  const pin = createHash('sha256').update([...session].slice(0, 160).join('')).digest('hex');
  let db, port;
  try {
    db = new (require('node:sqlite').DatabaseSync)(ledger);
    db.exec('PRAGMA busy_timeout=5000');
    db.exec('BEGIN IMMEDIATE');
    port = db.prepare('SELECT port FROM pins WHERE session=?').get(pin)?.port;
    if (port === undefined) {
      port = db.prepare('SELECT port FROM current WHERE id=1').get()?.port;
      if (validPort(port)) db.prepare('INSERT INTO pins(session,port) VALUES (?,?)').run(pin, port);
    }
    db.exec('COMMIT');
  } catch (error) {
    throw new WaymarkError(`Cannot read the Waymark route in ${ledger} (${error.message}). Check the deployment, or pass url.`, 'USAGE');
  } finally { db?.close(); }
  if (!validPort(port)) throw new WaymarkError('Invalid Waymark rollout port. Check the deployment, or pass url.', 'USAGE');
  return port;
}
const validPort = port => Number.isInteger(port) && port >= 1 && port <= 65535;

/** The base address: the one given, WAYMARK_URL, the one of a rollout, or the default. */
function locate(url, session, env = process.env) {
  let given = url || env.WAYMARK_URL;
  if (!given && !env.WAYMARK_HOME) { const port = routedPort(session); if (port) given = `http://127.0.0.1:${port}`; }
  // The console shows the address with what a client asks for in it (?profile=extended), and people pass it on whole.
  const base = (given || DEFAULT_URL).split(/[?#]/, 1)[0].replace(/\/+$/, '').replace(/\/mcp$/, '');
  let parsed;
  try { parsed = new URL(base); } catch { /* refused below */ }
  if (!parsed || !/^https?:$/.test(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password) throw new TypeError('Use an HTTP(S) Waymark base URL without credentials');
  return base;
}

const loopback = new BlockList();
loopback.addSubnet('127.0.0.0', 8);
loopback.addAddress('::1', 'ipv6');
function isLoopback(url) {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  return host === 'localhost' || host.endsWith('.localhost') || (isIP(host) > 0 && loopback.check(host, isIP(host) === 6 ? 'ipv6' : 'ipv4'));
}

const TOKEN = /^wmk_([a-z0-9]{8,16})_[A-Za-z0-9_-]{43}$/;
/** The master token of the Waymark of this computer at this address, from the file only its owner can read. */
function masterToken(url, env = process.env) {
  const path = join(env.WAYMARK_HOME || join(homedir(), '.waymark'), 'access', `${new URL(url).port || 80}.token`);
  try {
    // Readable by others: the app replaces such a file and accepts the new token only.
    if (process.platform !== 'win32' && statSync(path).mode & 0o077) return undefined;
    const token = readFileSync(path, 'utf8').trim();
    return TOKEN.test(token) ? token : undefined;
  } catch { return undefined; }
}

/** Whether the program at url made this token. Another one that took the port cannot answer, and never sees the token. */
async function isIssuer(token, url, get) {
  const id = TOKEN.exec(token)?.[1];
  if (!id) return false;
  const challenge = randomBytes(24).toString('base64url');
  let given;
  try { given = JSON.parse(await get(`/health?challenge=${challenge}&token=${id}`))?.proof; } catch (error) { if (error instanceof SyntaxError) return false; throw error; }
  const proof = createHmac('sha256', createHash('sha256').update(token).digest()).update(`waymark-health-v1\n${new URL(url).host}\n${challenge}`).digest('hex');
  return typeof given === 'string' && given.length === proof.length && timingSafeEqual(Buffer.from(given), Buffer.from(proof));
}

module.exports = { identityHeaders, isIssuer, isLoopback, locate, masterToken, routedPort, version };
