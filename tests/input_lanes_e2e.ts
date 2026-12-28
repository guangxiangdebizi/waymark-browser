import { desktopEnv } from '../src/app/desktopEnv.js';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import electron from 'electron';
import { removeDir } from './fixtures/removeDir.js';

// Agents acting at the same time, each in its own hidden tab of the desktop app (one input lane per tab).
//  1. Issue #5: two tabs are filled at once, and each gets its own text and nothing else.
//  2. A popup goes to the agent whose click opened it, however many others act meanwhile.
//  3. The pointer does not stop on its way, in a click or a drag: a hidden tab paints once a second and must not be waited for at every move.

const data = mkdtempSync(join(tmpdir(), 'waymark-lanes-'));
const listen = (server: Server) => new Promise<number>(done => server.listen(0, '127.0.0.1', () => done((server.address() as { port: number }).port)));
const fixture = createServer((req, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(`<!doctype html><title>${req.url}</title><button>Count</button><p id="n">0</p><input aria-label="Name"><a href="/popup${req.url}" target="_blank">Open popup</a>
    <script>window.keys = []; window.moves = [];
    addEventListener('keydown', event => { keys.push([Date.now(), event.key]); });
    addEventListener('mousemove', () => { moves.push(Date.now()); n.textContent = moves.length; });</script>`);
});
const site = `http://127.0.0.1:${await listen(fixture)}`;
const probe = createServer();
const port = await listen(probe);
await new Promise(done => probe.close(done));
assert.notEqual(port, 9510);
const base = `http://127.0.0.1:${port}`, config = join(data, 'config.json');
writeFileSync(config, JSON.stringify({
  settingsFile: join(data, 'settings.json'), taskDirectory: join(data, 'tasks'), server: { host: '127.0.0.1', port }, audit: { directory: join(data, 'audit') },
  browser: { userDataDir: join(data, 'profile'), ambientMouse: { enabled: false }, inputRules: [{ origin: '*', tier: 'standard_web' }] }, challenge: { ocrPrewarm: 'off' }
}));

const app = spawn(electron as unknown as string, [resolve('dist/app/electron-main.js')], { env: { ...desktopEnv(), WAYMARK_CONFIG: config, WAYMARK_PORT: String(port), WAYMARK_INPROCESS: '1' }, stdio: 'ignore' });
const clients: Client[] = [];
try {
  for (const deadline = Date.now() + 60_000; !await fetch(base + '/health').then(r => r.ok, () => false);) { assert.ok(Date.now() < deadline, 'Electron did not start'); await sleep(200); }
  const agent = async (name: string) => {
    const client = new Client({ name, version: '1.0' });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
    const call = async (tool: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 120_000 });
      const text = (result.content as Array<{ text: string }>)[0].text;
      assert.ok(!result.isError, `${name}: ${text}`);
      return JSON.parse(text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n[END_UNTRUSTED')));
    };
    const { id: page } = await call('tabs', { action: 'new', url: `${site}/${name}` });
    const refs = Object.entries((await call('snapshot', { page })).refs) as Array<[string, { name: string }]>;
    const ref = (label: string) => refs.find(([, item]) => item.name === label)![0];
    return {
      name,
      click: (label: string) => call('act', { page, kind: 'click', ref: ref(label) }),
      drag: (label: string, dx: number) => call('act', { page, kind: 'drag', ref: ref(label), dx }),
      fill: (value: string) => call('act', { page, kind: 'fill', fields: [{ ref: ref('Name'), value }] }),
      eval: async (expression: string) => (await call('evaluate', { page, expression })).result
    };
  };
  const agents: Array<Awaited<ReturnType<typeof agent>>> = [];
  for (const name of ['ann', 'ben', 'cat', 'dan', 'eve']) agents.push(await agent(name));
  const [ann, ben, ...others] = agents;

  const filled = [[ann, 'dahhooberries01'], [ben, 'secondtabvalue99']] as const;
  await Promise.all(filled.map(([tab, value]) => tab.fill(value)));
  const typed: Array<Array<[number, string]>> = [];
  for (const [tab, value] of filled) {
    assert.equal(await tab.eval('document.querySelector("input").value'), value, `the text of ${tab.name}`);
    typed.push(await tab.eval('keys') as Array<[number, string]>);
  }
  for (const tab of others) assert.deepEqual(await tab.eval('[document.querySelector("input").value, keys.length]'), ['', 0], `${tab.name} got no keys`);
  const [a, b] = typed;
  assert.ok(a[0][0] < b.at(-1)![0] && b[0][0] < a.at(-1)![0], 'the two tabs were typed into at the same time');
  console.log('1. two tabs were filled at the same time, each with its own text');

  let working = true, acts = 0;
  const claimed: string[] = [], mine: string[] = [];
  const busy = others.map(async tab => { while (working) for (const result of [await tab.click('Count'), await tab.fill(`by ${tab.name}`)]) { acts++; for (const popup of result.opened ?? []) claimed.push(`${tab.name}: ${popup.url}`); } });
  await Promise.all([ann, ben].map(async tab => { for (let i = 0; i < 8; i++) for (const popup of (await tab.click('Open popup')).opened ?? []) mine.push(`${tab.name}: ${popup.url}`); }));
  working = false;
  await Promise.all(busy);
  assert.deepEqual(claimed, [], 'tabs that opened nothing were given popups');
  assert.deepEqual(mine.sort(), [...Array<string>(8).fill(`ann: ${site}/popup/ann`), ...Array<string>(8).fill(`ben: ${site}/popup/ben`)], 'every popup went to the tab that opened it');
  console.log(`2. 16 popups went to the tabs that opened them, while three others did ${acts} acts`);

  await ann.eval('moves.length = 0');
  const gaps: number[] = [];
  for (let i = 0; i < 4; i++) {
    await ann.click(i % 2 ? 'Open popup' : 'Count');
    const at = await ann.eval('moves.splice(0)') as number[];
    assert.ok(at.length >= 3, `a click moves the pointer, not ${at.length} times`);
    gaps.push(...at.slice(1).map((time, index) => time - at[index]));
  }
  assert.ok(Math.max(...gaps) < 600, `the pointer stopped on its way: ${gaps.join(' ')}`);
  const from = Date.now();
  await ann.drag('Count', 180);
  const took = Date.now() - from, dragged = await ann.eval('moves.splice(0)') as number[];
  assert.ok(dragged.length >= 20, `a drag moves the pointer, not ${dragged.length} times`);
  assert.ok(took < 20_000, `a drag in a hidden tab took ${took} ms`);
  console.log(`3. the pointer moves on in a hidden tab: at most ${Math.max(...gaps)} ms between two moves of a click; a drag takes ${(took / 1000).toFixed(1)} s`);
  console.log('INPUT LANES E2E PASS');
} finally {
  for (const client of clients) await client.close().catch(() => undefined);
  if (app.exitCode === null) { if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(app.pid), '/T', '/F'], { stdio: 'ignore' }); else app.kill('SIGKILL'); }
  fixture.closeAllConnections();
  fixture.close();
  await sleep(500);
  removeDir(data);
}
