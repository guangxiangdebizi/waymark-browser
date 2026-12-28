import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { movedTo, sameWaymark } from '../src/tasks/clientAddress.js';
import { clientTargets, clients, connectClient } from '../src/tasks/clients.js';
import type { TaskStore } from '../src/tasks/TaskStore.js';
import { accessServer } from './fixtures/accessServer.js';
import { removeDir } from './fixtures/removeDir.js';

// #49: a client whose file names another Waymark, one that is gone perhaps, is not connected to this one. The console says
// where it is registered and moves it when asked, and changes nothing else in that file.

const HERE = 'http://127.0.0.1:9561/mcp?profile=extended', OLD = 'http://127.0.0.1:9510/mcp';
const none = { ordered: () => [] } as unknown as TaskStore;

function home(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'waymark-registered-'));
  t.after(() => removeDir(dir));
  const targets = clientTargets(dir, {}, 'linux'), pathOf = (kind: string) => targets.find(target => target.kind === kind)!.path;
  return {
    targets, pathOf, read: (kind: string) => readFileSync(pathOf(kind), 'utf8'),
    write(kind: string, text: string) { mkdirSync(dirname(pathOf(kind)), { recursive: true }); writeFileSync(pathOf(kind), text); },
    client: (kind: string, mcp = HERE) => clients(none, mcp, targets).find(client => client.kind === kind)!
  };
}

const FILES: Record<string, string> = {
  'claude-code': `{"numStartups":3,"mcpServers":{"waymark":{"type":"http","url":"${OLD}?agent=me&profile=core","headers":{"X-Mine":"1"}},"other":{"url":"${OLD}"}},"history":["${OLD}"]}`,
  codex: `# ${OLD}\r\n[mcp_servers.waymark]\r\nstartup = 5 # ${OLD}\r\nurl = "${OLD}"\r\n\r\n[mcp_servers.other]\r\nurl = "${OLD}"\r\n`,
  cursor: `\uFEFF{\n  // mine\n  "mcpServers": { "waymark": { "url": "${OLD}" }, }\n}`,
  vscode: `{ "servers": { "waymark": { "type": "http", "url": "${OLD}" } } }`,
  workbuddy: JSON.stringify({ mcpServers: { waymark: { command: 'waymark', args: ['mcp', '--url', OLD, '--profile', 'extended'] } } }, null, 4),
  'claude-desktop': `{"mcpServers":{"waymark":{"command":"C:\\\\w\\\\waymark.exe","args":["mcp","--url=${OLD}"]}}}`
};

test('a client registered at another Waymark is not shown as connected to this one', t => {
  const { write, client } = home(t);
  for (const [kind, text] of Object.entries(FILES)) {
    write(kind, text);
    const { configured, connected, elsewhere } = client(kind);
    assert.deepEqual({ configured, connected, elsewhere }, { configured: false, connected: false, elsewhere: OLD }, kind);
    const same = client(kind, OLD + '?profile=extended');
    assert.deepEqual([same.configured, 'elsewhere' in same], [true, false], kind);
  }
});

test('connecting such a client changes nothing until the person asks for the move, and then only the address', t => {
  const { write, read, client, targets, pathOf } = home(t);
  for (const [kind, text] of Object.entries(FILES)) {
    write(kind, text);
    assert.deepEqual(connectClient(kind, HERE, targets), { ok: true, changed: false, path: pathOf(kind), backup: null, elsewhere: OLD }, kind);
    assert.equal(read(kind), text, kind);
    const moved = connectClient(kind, HERE, targets, false, true);
    assert.equal(moved.changed, true, kind);
    assert.equal(readFileSync(moved.backup!, 'utf8'), text, kind);
    // The comment, the history and the other server hold the same address and stay.
    const at = text.search(kind === 'codex' ? /(?<=\nurl = ")/ : /(?<="url": ?"|--url[=",\s]+)http/);
    assert.equal(read(kind), text.slice(0, at) + text.slice(at).replace(':9510', ':9561'), kind);
    assert.equal(client(kind).connected, true, kind);
    assert.equal(connectClient(kind, HERE, targets, false, true).changed, false, `${kind}: there is nothing left to move`);
  }
});

test('an entry without an address of its own, or with one that cannot be read, stays as it is', t => {
  const { write, client, targets } = home(t);
  for (const entry of ['{"command":"waymark","args":["mcp"]}', '{"url":"${env:WAYMARK}/mcp"}', '{"url":"http://127.0.0.1:${PORT}/mcp"}', '{"url":"http://localhost:9561/mcp"}', '{"url":"http://[::1]:9561/mcp/"}']) {
    write('cursor', `{"mcpServers":{"waymark":${entry}}}`);
    assert.deepEqual([client('cursor').configured, client('cursor').elsewhere, connectClient('cursor', HERE, targets, false, true).changed], [true, undefined, false], entry);
  }
  write('codex', `mcp_servers.waymark = { url = "${OLD}" }\n`);
  assert.equal(client('codex').configured, true);
});

test('where tokens are required, a moved address becomes the bridge, which finds the token of this Waymark', t => {
  const { write, read, targets } = home(t);
  write('cursor', `{"mcpServers":{"waymark":{"url":"${OLD}?profile=core","headers":{"Authorization":"Bearer of the other one"}}}}`);
  connectClient('cursor', HERE, targets, true, true);
  assert.deepEqual(JSON.parse(read('cursor')).mcpServers.waymark, { command: 'waymark', args: ['mcp', '--url', 'http://127.0.0.1:9561/mcp', '--profile', 'core'] });
  write('workbuddy', FILES.workbuddy);
  connectClient('workbuddy', HERE, targets, true, true);
  assert.equal(read('workbuddy'), FILES.workbuddy.replace(':9510', ':9561'));
  write('codex', FILES.codex);
  assert.throws(() => connectClient('codex', HERE, targets, true, true), /codex mcp remove waymark/);
  assert.equal(read('codex'), FILES.codex);
});

test('addresses: every name of this computer is one, and only host and port move', () => {
  for (const [one, two, same] of [[OLD, 'http://localhost:9510/mcp', true], [OLD, 'http://[::1]:9510', true], [OLD, 'http://0.0.0.0:9510/mcp', true], [OLD, HERE, false], ['http://10.0.0.5:9510/mcp', OLD, false], ['http://127.0.0.1/mcp', 'http://127.0.0.1:80/mcp', true], ['${X}/mcp', OLD, true]] as const) assert.equal(sameWaymark(one, two), same, `${one} ${two}`);
  assert.equal(movedTo(`--url=${OLD}?a=http://127.0.0.1:1/`, HERE), '--url=http://127.0.0.1:9561/mcp?a=http://127.0.0.1:1/');
});

test('the console asks over its own route: told first, moved when it says so', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'waymark-registered-'));
  const before = Object.fromEntries(['HOME', 'USERPROFILE', 'APPDATA', 'XDG_CONFIG_HOME', 'CODEX_HOME'].map(name => [name, process.env[name]]));
  Object.assign(process.env, { HOME: dir, USERPROFILE: dir, APPDATA: join(dir, 'AppData'), XDG_CONFIG_HOME: join(dir, '.config'), CODEX_HOME: join(dir, '.codex') });
  const s = await accessServer({});
  try {
    const file = join(dir, '.cursor', 'mcp.json');
    mkdirSync(dirname(file)); writeFileSync(file, JSON.stringify({ mcpServers: { waymark: { url: 'http://127.0.0.1:9/mcp' } } }));
    const cursor = async () => (await s.send('/api/clients')).body.clients.find((client: { kind: string }) => client.kind === 'cursor');
    assert.equal((await cursor()).elsewhere, 'http://127.0.0.1:9/mcp');
    assert.equal((await s.send('/api/summary')).body.connected.some((client: { kind: string }) => client.kind === 'cursor'), false);
    const told = (await s.send('/api/clients/cursor/connect', { body: {} })).body;
    assert.deepEqual([told.changed, told.elsewhere], [false, 'http://127.0.0.1:9/mcp']);
    assert.match(told.message, /registers the Waymark at http:\/\/127\.0\.0\.1:9\/mcp\. Nothing was changed/);
    assert.equal(readdirSync(dirname(file)).length, 1);
    assert.equal((await s.send('/api/clients/cursor/connect', { body: { move: true } })).body.changed, true);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).mcpServers.waymark.url, `${s.base}/mcp`);
    assert.deepEqual([(await cursor()).connected, (await cursor()).elsewhere], [true, undefined]);
  } finally {
    await s.close();
    for (const [name, value] of Object.entries(before)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    removeDir(dir);
  }
});

test('an empty or disabled entry is not a connection and an attempted move cannot overwrite it', t => {
  const { write, read, client, targets } = home(t);
  for (const { kind, field } of targets) {
    for (const [issue, text] of [
      ['invalid', field === 'toml' ? '[mcp_servers.waymark]\nstartup_timeout_sec = 10\n' : JSON.stringify({ [field]: { waymark: {} } })],
      ['disabled', field === 'toml' ? `[mcp_servers.waymark]\nenabled = false\nurl = "${OLD}"\n`
        : JSON.stringify({ [field]: { waymark: { disabled: true, url: OLD } } })]
    ]) {
      write(kind, text);
      const status = client(kind);
      assert.deepEqual([status.setupIssue, status.configured, status.connected, status.elsewhere], [issue, false, false, undefined], kind);
      assert.throws(() => connectClient(kind, HERE, targets, false, true), /no file changed/i);
      assert.equal(read(kind), text);
    }
  }
});

test('broken JSON and incomplete registrations are reported without modifying the original file', t => {
  const { write, read, client, targets } = home(t);
  for (const text of ['{"mcpServers":', '{"mcpServers":[]}', '{"mcpServers":{"waymark":null}}',
    '{"mcpServers":{"waymark":{"url":""}}}', '{"mcpServers":{"waymark":{"command":"waymark","args":["mcp","--url"]}}}']) {
    write('cursor', text);
    assert.equal(client('cursor').setupIssue, 'invalid');
    assert.throws(() => connectClient('cursor', HERE, targets), /no file changed/i);
    assert.equal(read('cursor'), text);
  }
});

test('Codex bridge moves the live argument, not a commented-out address or a fallback of another server', t => {
  const { write, read, client, targets } = home(t);
  const text = `[mcp_servers."waymark"]\r\n# args = ["mcp", "--url", "${HERE}"]\r\ncommand = "waymark"\r\nargs = [\r\n  "mcp", "--url", "${OLD}#use",\r\n]\r\n[mcp_servers.second]\r\nurl = "${OLD}"\r\n`;
  write('codex', text);
  assert.equal(client('codex').elsewhere, OLD);
  const result = connectClient('codex', HERE, targets, false, true);
  assert.equal(readFileSync(result.backup!, 'utf8'), text);
  assert.equal(read('codex'), text.replace(':9510/mcp#use', ':9561/mcp#use'));
  assert.equal(client('codex').configured, true);
  assert.equal(connectClient('codex', HERE, targets).changed, false);
});
