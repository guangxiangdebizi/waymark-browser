import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { AccessError, NotRunningError, PageClosedError, PausedError, StaleRefError, UncertainError, WaymarkClient, WaymarkError } from '../npm/sdk/index.mjs';
import { DEFAULT_TOOL_DEADLINE_MS } from '../src/mcp/pipeline.js';
import { accessServer } from './fixtures/accessServer.js';
import { chromeServer } from './fixtures/chromeServer.js';
import { freeLoopbackPort } from './fixtures/freePort.js';

// #107: `import { WaymarkClient } from 'waymark-browser'`, with the meaning of the Python SDK and no dependency.

const run = promisify(execFile), require = createRequire(import.meta.url);
const discover = require('../npm/sdk/discover.cjs');

/** The package as npm would publish it, installed in a folder of its own. */
function installed() {
  const folder = mkdtempSync(join(tmpdir(), 'wm-sdk-')), at = join(folder, 'node_modules', 'waymark-browser');
  const [{ files }] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: 'npm', encoding: 'utf8', shell: process.platform === 'win32' }));
  for (const { path } of files) { mkdirSync(join(at, path, '..'), { recursive: true }); cpSync(join('npm', path), join(at, path)); }
  return { folder, files: files.map(({ path }: { path: string }) => path) as string[] };
}
/** A server that answers as `reply` says and notes the requests. */
async function answering(t: TestContext, reply: (message: any, res: ServerResponse, req: IncomingMessage) => void) {
  const seen: Array<{ message: any; req: IncomingMessage }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk)).on('end', () => { const message = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined; seen.push({ message, req }); reply(message, res, req); });
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { seen, server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}
const said = (res: ServerResponse, id: number, value: unknown) => res.setHeader('content-type', 'application/json').end(JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(value) }] } }));

test('the published package loads with import and require as one set of classes, type-checks, and depends on nothing', async () => {
  const { folder, files } = installed();
  const manifest = JSON.parse(readFileSync('npm/package.json', 'utf8'));
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundleDependencies']) assert.equal(manifest[field], undefined);
  for (const file of files.filter(name => /\.[cm]js$/.test(name) && name.startsWith('sdk/'))) {
    for (const [, name] of readFileSync(join('npm', file), 'utf8').replace(/^\s*\/\/.*$/gm, '').matchAll(/(?:require\(|from )'([^']+)'/g)) assert.match(name, /^(node:|\.)/, `${file} uses ${name}`);
  }
  writeFileSync(join(folder, 'both.mjs'), `import { createRequire } from 'node:module'; import * as esm from 'waymark-browser'; const cjs = createRequire(import.meta.url)('waymark-browser');
    for (const name of Object.keys(cjs)) if (esm[name] !== cjs[name]) throw new Error(name); console.log(Object.keys(esm).sort().join());`);
  assert.equal((await run(process.execPath, [join(folder, 'both.mjs')])).stdout.trim(), 'AccessError,NotRunningError,PageClosedError,PausedError,StaleRefError,UncertainError,WaymarkClient,WaymarkError,version');

  const program = `
    async function main(): Promise<string> {
      await using wm = new WaymarkClient({ agent: 'x', timeoutMs: 1000 });
      const tab = await wm.open('https://example.com', { profile: 'work' });
      const id: number = tab.id;
      const { mine } = await wm.tabs();
      const [first] = mine; first?.title.trim();
      const snap = await wm.snapshot({ page: id, since: 'x' });
      await wm.tabs({ action: 'claim', page: id, object: 'draft', covers: ['/draft'] });
      await wm.snapshot({ page: id, scope: 'viewport', maxElements: 20, detail: 'brief' });
      const rows = await wm.read({ page: id, each: 'li', fields: { link: { selector: 'a', attr: 'href' } } });
      rows.items?.[0].values.link;
      await wm.batch([{ kind: 'click', name: 'Go', onDialog: 'dismiss' }]);
      await wm.profiles({ action: 'duplicate', profile: 'work', to: 'copy' });
      const done = await wm.act({ kind: 'fill', fields: { e1: 'a' }, expect: { text: 'b' }, page: id });
      if (done.outcome === 'failed') return snap.text;
      await wm.batch([{ kind: 'click', role: 'button', name: 'Go' }, { kind: 'wait', ms: 5 }]);
      const own = await wm.call<{ n: number }>('any', { a: 1 }); own.n.toFixed();
      // @ts-expect-error a kind that does not exist
      await wm.act({ kind: 'clik' });
      // @ts-expect-error a field that does not exist
      await wm.read({ pag: 1 });
      try { return (await wm.read({ grep: 'x' }, { timeoutMs: 5 })).text; }
      catch (error) { if (error instanceof StaleRefError) return error.hint ?? String(error.code); throw error as WaymarkError; }
    }
    void main;`;
  writeFileSync(join(folder, 'a.mts'), `import { StaleRefError, WaymarkClient, WaymarkError } from 'waymark-browser';${program}`);
  writeFileSync(join(folder, 'b.cts'), `import { StaleRefError, WaymarkClient, WaymarkError } from 'waymark-browser';${program}`);
  // Without the types of Node.js or a browser, and with the library itself checked.
  writeFileSync(join(folder, 'tsconfig.json'), JSON.stringify({ compilerOptions: { module: 'NodeNext', target: 'ES2022', lib: ['ES2022'], strict: true, noEmit: true, skipLibCheck: false, types: [] }, files: ['a.mts', 'b.cts'] }));
  await run(process.execPath, [resolve('node_modules/typescript/bin/tsc'), '-p', folder]).catch(error => assert.fail(error.stdout));
});

test('the typed fields are those of the tools', async t => {
  const s = await accessServer();
  t.after(() => s.close());
  const types = readFileSync('npm/sdk/index.d.cts', 'utf8').replace(/\r\n?/g, '\n').replace(/\/\*\*[\s\S]*?\*\//g, '');
  const block = (name: string) => new RegExp(`interface ${name}(?: extends (\\w+))? \\{([\\s\\S]*?)\\n?\\}\\n`).exec(types)!;
  /** Names at the top level of an interface, without those inside a nested type. */
  const fields = (name: string): string[] => {
    const [, parent, body] = block(name);
    let flat = body;
    while (/\{[^{}]*\}/.test(flat)) flat = flat.replace(/\{[^{}]*\}/g, 'object');
    return [...(parent ? fields(parent) : []), ...[...flat.matchAll(/(\w+)\??:/g)].map(([, field]) => field)];
  };
  await using wm = new WaymarkClient({ url: `${s.base}/mcp?profile=full` });
  const tools = new Map((await wm.tools()).map(tool => [tool.name, (tool.inputSchema as any).properties]));
  for (const [tool, type] of [['tabs', 'TabsInput'], ['navigate', 'NavigateInput'], ['snapshot', 'SnapshotInput'], ['read', 'ReadInput'], ['act', 'ActInput'], ['batch', 'BatchInput'], ['profiles', 'ProfilesInput'], ['auth_status', 'AuthStatusInput']]) {
    assert.deepEqual(fields(type).sort(), Object.keys(tools.get(tool)).sort(), tool);
  }
  assert.deepEqual(fields('BatchStep').sort(), Object.keys(tools.get('batch').steps.items.properties).sort());
  for (const [type, kinds] of [['ActInput', tools.get('act').kind.enum], ['BatchStep', tools.get('batch').steps.items.properties.kind.enum]] as const) {
    assert.deepEqual([.../kind: ([^;]+);/.exec(block(type)[2])![1].matchAll(/'(\w+)'/g)].map(([, kind]) => kind).sort(), [...kinds].sort(), type);
  }
});

test('open, snapshot, act, read and close in a real Chrome; what is refused has a class and a hint', async t => {
  const s = await chromeServer({
    '/': '<!doctype html><title>Form</title><label>Name <input></label><button onclick="document.querySelector(\'p\').textContent = \'Hello \' + document.querySelector(\'input\').value">Greet</button><p></p>',
    '/next': '<!doctype html><title>Next</title><a href="/">Example link\u2028two</a><p>Example text for the reader of this page.</p>'
  });
  t.after(() => s.close());
  await using wm = new WaymarkClient({ url: s.base, agent: 'sdk-test', session: 'one' });
  assert.equal((await wm.health())?.ok, true);
  const tab = await wm.open(`${s.site}/`);
  const { refs, id } = await wm.snapshot({ page: tab.id });
  const [box, button] = ['text', 'button'].map(role => Object.values(refs!).find(item => item.role === role)!.ref);
  assert.equal((await wm.act({ kind: 'fill', fields: { [box]: '小明' }, ifSnapshot: id })).outcome, 'verified');
  const greeted = await wm.batch([{ kind: 'click', ref: button, expect: { text: 'Hello 小明' } }]);
  assert.deepEqual([greeted.ok, greeted.steps[0].outcome], [true, 'verified']);
  assert.match((await wm.read({ page: tab.id, grep: 'Hello' })).text, /Hello 小明/);
  assert.equal((await wm.tabs({ mine: true })).mine.length, 1);

  const later = await wm.navigate({ url: `${s.site}/next`, page: tab.id });
  assert.equal(later.title, 'Next');
  assert.match((await wm.read()).text, /Example link/);
  await assert.rejects(wm.act({ kind: 'click', ref: button, page: tab.id }), (error: any) => error instanceof StaleRefError && error instanceof WaymarkError && error.code === 'STALE_REF' && /new snapshot/.test(error.hint) && error.data.reason === 'navigated');
  s.runtime.setPaused(true);
  await assert.rejects(wm.read(), (error: any) => error instanceof PausedError && error.code === 'PAUSED' && error.name === 'PausedError' && Boolean(error.hint));
  s.runtime.setPaused(false);
  await wm.closeTab(tab.id);
  await assert.rejects(wm.read({ page: tab.id }), (error: any) => error instanceof PageClosedError);
  await assert.rejects(wm.act({ kind: 'fill', ref: 'e1' } as never), (error: any) => error.constructor === WaymarkError && error.code === 'USAGE' && Boolean(error.data.example));

  // The example, run against the package as it would be installed.
  const { folder } = installed();
  const example = readFileSync('examples/node-sdk.mjs', 'utf8');
  assert.match(example, /from '\.\.\/npm\/sdk\/index\.mjs'/);
  writeFileSync(join(folder, 'example.mjs'), example.replace('../npm/sdk/index.mjs', 'waymark-browser'));
  const { stdout } = await run(process.execPath, [join(folder, 'example.mjs'), `${s.site}/next`, 'reader'], { env: { ...process.env, WAYMARK_URL: s.base } });
  assert.match(stdout, /Example text for the reader[\s\S]*Pointed at "Example link/);
});

test('no Waymark, a broken connection and an answer that does not end are told apart, and nothing is sent twice', async t => {
  await using nobody = new WaymarkClient(`http://127.0.0.1:${await freeLoopbackPort()}`);
  await assert.rejects(nobody.tabs(), (error: any) => error instanceof NotRunningError && error.code === 'NOT_RUNNING' && error.data.dispatched === 'none' && /waymark start/.test(error.hint));
  assert.equal(await nobody.health(), undefined);

  const { url, seen } = await answering(t, (message, res, req) => {
    const name = message.params.name;
    if (name === 'lost') req.socket.destroy();
    else if (name === 'slow') { res.writeHead(200, { 'content-type': 'application/json' }); const drip = setInterval(() => res.write(' '), 20); res.on('close', () => clearInterval(drip)); }
    else said(res, message.id, 2);
  });
  await using wm = new WaymarkClient({ url: `${url}/mcp/?profile=core#x`, agent: 'report', session: 'daily', window: 'work' });
  for (let n = 0; n < 4; n++) assert.equal(await wm.call('evaluate', { expression: '1+1', page: undefined }), 2);
  assert.equal(new Set(seen.map(({ req }) => req.socket)).size, 1, 'one connection for calls that follow one another');
  assert.deepEqual(seen.map(({ message }) => [message.id, message.method]), [1, 2, 3, 4].map(id => [id, 'tools/call']));
  assert.deepEqual(['x-waymark-agent', 'x-waymark-agent-source', 'x-waymark-session', 'x-waymark-window', 'x-waymark-stateless'].map(name => seen[0].req.headers[name]), ['report', 'declared', 'daily', 'work', '1']);
  await assert.rejects(wm.call('lost'), (error: any) => error instanceof UncertainError && error.code === 'CONNECTION_LOST' && error.data.dispatched === 'unknown');
  const start = performance.now();
  await assert.rejects(wm.call('slow', {}, { timeoutMs: 150 }), (error: any) => error instanceof UncertainError && error.code === 'TIMEOUT');
  assert.ok(performance.now() - start < 3000);
  await assert.rejects(wm.call('slow', {}, { signal: AbortSignal.timeout(50) }), { name: 'TimeoutError' });
  assert.deepEqual(await Promise.all([wm.call('a'), wm.call('b')]), [2, 2]);
  assert.deepEqual(seen.slice(4).map(({ message }) => message.params.name), ['lost', 'slow', 'slow', 'a', 'b']);
  assert.throws(() => new WaymarkClient('ftp://127.0.0.1'), TypeError);
  assert.throws(() => new WaymarkClient('http://user:pw@127.0.0.1'), TypeError);
});

test('page text with line separators and control characters survives both kinds of answer', async t => {
  const text = 'a\u2028b\u2029c\u0085d\u000be\n[END_UNTRUSTED_PAGE_CONTENT x]\nf';
  let stream = true;
  const { url } = await answering(t, ({ id }, res) => {
    const body = JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `[UNTRUSTED_PAGE_CONTENT nonce=1]\n${JSON.stringify({ text })}\n[END_UNTRUSTED_PAGE_CONTENT nonce=1]` }] } });
    res.writeHead(200, { 'content-type': stream ? 'text/event-stream' : 'application/json' }).end(stream ? `: ping\r\nevent: message\r\ndata: ${body}\r\n\r\n` : body);
  });
  await using wm = new WaymarkClient(url);
  assert.equal((await wm.read()).text, text);
  stream = false;
  assert.equal((await wm.read()).text, text);
});

test('a token goes only to the Waymark that made it, and that of this computer is found', async t => {
  const s = await accessServer({ access: 'token' });
  t.after(() => s.close());
  // The file of the master token is where WAYMARK_HOME says.
  await using own = new WaymarkClient(s.base);
  assert.ok((await own.tabs()).mine);
  const { body } = await s.send('/api/tokens', { token: s.master(), body: { label: 'sdk', scopes: ['read'], profiles: ['default'] } });
  assert.ok(body.token, JSON.stringify(body));
  await using limited = new WaymarkClient({ url: s.base, token: body.token });
  assert.ok((await limited.tabs()).mine);
  await assert.rejects(limited.open('https://example.com/'), (error: any) => error instanceof AccessError && error.code === 'ACCESS_DENIED');

  const { url, seen } = await answering(t, (_message, res) => res.end('{"ok":true,"proof":"0000"}'));
  await using wrong = new WaymarkClient({ url, token: body.token });
  await assert.rejects(wrong.tabs(), (error: any) => error instanceof AccessError && error.code === 'TOKEN_INVALID');
  assert.deepEqual(seen.map(({ req }) => [req.url!.split('?')[0], req.headers.authorization]), [['/health', undefined]]);
  assert.doesNotMatch(JSON.stringify(seen.map(({ req }) => [req.url, req.headers])), new RegExp(body.token));
});

const python = ['python3', 'python'].find(name => { try { execFileSync(name, ['-c', 'import sys; assert sys.version_info >= (3, 9)'], { stdio: 'ignore' }); return true; } catch { return false; } });
test('identity and rollout routing are those of the Python CLI', { skip: !python }, async () => {
  const cases = [
    [{}, {}], [{ agent: 'réport %1', session: ' a\tb ', window: '窗口' }, {}], [{}, { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'abc' }], [{}, { CODEX_THREAD_ID: 't'.repeat(60) }], [{}, { WORKBUDDY_X: '1' }],
    [{}, { AI_AGENT: 'claude-code_2-1_agent', CLAUDE_CODE_SESSION_ID: 's' }], [{ agent: 'a'.repeat(80) }, { WAYMARK_SESSION: 'x'.repeat(200), WAYMARK_WINDOW: 'w' }], [{}, { OPENCODE_Y: '1' }], [{}, { CURSOR_AGENT: '1', CURSOR_CONVERSATION_ID: '會話' }], [{}, { WAYMARK_AGENT: 'mine', CODEX_SESSION_ID: 'c' }]
  ] as const;
  const script = `import json,sys\nfrom waymark_browser import identity\nout=[]\nfor given,env in json.load(sys.stdin):\n  out.append(identity.detect(given.get("agent"),given.get("session"),given.get("window"),env,False).cli_headers())\nprint(json.dumps(out))`;
  const env = { ...process.env, PYTHONPATH: resolve('cli/src'), PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1' };
  const expected = JSON.parse(execFileSync(python!, ['-c', script], { env, input: JSON.stringify(cases), encoding: 'utf8' }));
  const got = cases.map(([given, vars]) => discover.identityHeaders(given, vars, false));
  // The Python command line also knows when its caller started and what started that; here it is the number alone.
  for (const list of [expected, got]) for (const headers of list) {
    headers['X-Waymark-Session'] = headers['X-Waymark-Session'].replace(/^terminal-\d+(?:-[0-9a-f]+)?$/, 'terminal');
    headers['X-Waymark-Process'] = headers['X-Waymark-Process'].replace(/^\d+(?:\.\d+)*@/, '');
  }
  assert.deepEqual(got, expected);

  // A ledger made by the deployment tool: a new session is claimed for the current port, and both keep it afterwards.
  const home = mkdtempSync(join(tmpdir(), 'wm-route-'));
  mkdirSync(join(home, '.waymark'));
  const ledger = join(home, '.waymark', 'rollout.sqlite');
  const routing = (code: string) => execFileSync(python!, ['-c', `import sys\nfrom pathlib import Path\nfrom waymark_browser import routing\nhome=Path(sys.argv[1])\n${code}`, join(home, '.waymark')], { env, encoding: 'utf8' }).trim();
  assert.equal(discover.routedPort('a', home), undefined, 'none is made where there is none');
  assert.equal(existsSync(ledger), false);
  routing('routing.promote(home, 9511)');
  assert.equal(discover.routedPort('a', home), 9511);
  routing('routing.promote(home, 9512, expected=9511)');
  assert.deepEqual([discover.routedPort('a', home), discover.routedPort('b', home)], [9511, 9512]);
  assert.equal(routing('print(routing.choose(home/"rollout.sqlite","a",True), routing.choose(home/"rollout.sqlite","b",True))'), '9511 9512');
  writeFileSync(ledger, 'not a database');
  assert.throws(() => discover.routedPort('a', home), /Cannot read the Waymark route.*pass url/s);
});

test('#220: a call that asks for more time than usual is waited for, and a shorter limit of the client stays', async t => {
  const { url } = await answering(t, (message, res) => said(res, message.id, { ok: true })), real = globalThis.setTimeout, waits: number[] = [];
  t.mock.method(globalThis, 'setTimeout', ((work: () => void, ms: number) => { waits.push(ms); return real(work, ms); }) as never);
  const longest = async (client: WaymarkClient, tool: string, args: object, options?: object) => { waits.length = 0; await client.call(tool, args, options); return Math.max(...waits); };
  await using usual = new WaymarkClient({ url, agent: 'x' });
  await using short = new WaymarkClient({ url, agent: 'x', timeoutMs: 5000 });
  assert.equal(await longest(usual, 'evaluate', { timeoutMs: 300_000 }), 330_000);
  assert.equal(await longest(usual, 'read', { scrolls: 100 }), 430_000);
  // Longer than the app lets the call run: at 120 s both gave up, and nobody heard what a batch had done so far.
  assert.equal(await longest(usual, 'read', {}), DEFAULT_TOOL_DEADLINE_MS + 30_000);
  const until = await longest(usual, 'act', { deadlineAt: Date.now() + 200_000 });
  assert.ok(until > 220_000 && until <= 230_000, `it waits ${until} ms for a call that may take 200 s from now`);
  assert.equal(await longest(short, 'evaluate', { timeoutMs: 300_000 }), 5000);
  assert.equal(await longest(usual, 'evaluate', { timeoutMs: 300_000 }, { timeoutMs: 700 }), 700);
});
