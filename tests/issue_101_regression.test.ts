import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import test, { after, before } from 'node:test';
import { runAs, type Actor } from '../src/audit/Actor.js';
import type { ActInput } from '../src/browser/BrowserRuntime.js';
import { perceptionHarness, refOf, type PerceptionHarness } from './fixtures/perception.js';

const WATCH = `<script>window.moves = 0; window.untrusted = 0; window.keys = 0;
  for (const type of ['mousemove', 'mousedown', 'mouseup', 'click', 'keydown', 'input']) document.addEventListener(type, e => { if (!e.isTrusted) untrusted++; if (type === 'mousemove') moves++; if (type === 'keydown') keys++; }, true);</script>`;
const agent = { agent: 'a101', source: 'declared', transport: 'mcp-http', session: 'a101' } as Actor;
let h: PerceptionHarness, slow: Server;
before(async () => {
  slow = createServer((req, res) => {
    const late = Number(new URL(req.url!, 'http://x').searchParams.get('ms') ?? 0);
    setTimeout(() => {
      res.writeHead(200, { 'content-type': req.url!.startsWith('/data') ? 'text/plain' : 'text/html', 'access-control-allow-origin': '*' });
      res.end(req.url!.startsWith('/data') ? 'loaded' : '<!doctype html><title>Next</title><h1>Next page</h1><button>Go on</button>');
    }, late);
  });
  await new Promise<void>(done => slow.listen(0, '127.0.0.1', done));
  const site = `http://127.0.0.1:${(slow.address() as { port: number }).port}`;
  h = await perceptionHarness({
    '/form': `<title>Form</title><body>${WATCH}<label>Name <input id="name"></label><button id="go" onclick="document.title = 'Sent'">Send</button></body>`,
    '/slow': `<title>Here</title><body><button onclick="location.href='${site}/next?ms=900'">Leave</button><button onclick="fetch('${site}/data?ms=280').then(r => r.text()).then(t => { document.getElementById('out').textContent = t; document.getElementById('late').hidden = false; })">Load</button><p id="out">empty</p><button id="late" hidden>Buy now</button></body>`,
    '/picker': '<title>Files</title><body><input type="file" id="f" style="position:absolute;left:-999px"><button onclick="setTimeout(() => document.getElementById(\'f\').click(), 120)">Choose a file</button></body>'
  }, config => { config.browser.settleMs = 250; config.browser.inputRules = undefined; });
});
after(async () => { await h.close(); slow.closeAllConnections(); slow.close(); });
const rules = (tier?: 'standard_web') => { h.runtime.getConfig().browser.inputRules = tier ? [{ origin: h.base, tier }] : undefined; };
const act = (input: ActInput) => runAs(agent, () => h.runtime.act(input)) as Promise<{ after: { url: string; title: string }; changes?: { navigated?: boolean; snapshot?: string; added?: string[] }; fileChooserOpen?: boolean }>;

test('#101: the target of an act is looked at once, and once more only after a person has been asked', async () => {
  const { id } = await h.open('/form'), text = (await h.runtime.snapshot(id)).text;
  const { observation } = h.runtime.guards, probe = observation.probeTargetFacts.bind(observation);
  let probes = 0;
  observation.probeTargetFacts = async (...given) => { probes++; return await probe(...given); };
  try {
    await act({ page: id, kind: 'click', ref: refOf(text, /"Send"/) });
    assert.equal(probes, 1);
    probes = 0;
    await act({ page: id, kind: 'fill', fields: [{ ref: refOf(text, /"Name"/), value: 'Ada' }] });
    assert.equal(probes, 1);
  } finally { observation.probeTargetFacts = probe; }
});

test('#101: a click whose next page is slow is reported with that page', async () => {
  const { id } = await h.open('/slow'), text = (await h.runtime.snapshot(id)).text;
  const reply = await act({ page: id, kind: 'click', ref: refOf(text, /"Leave"/) });
  assert.match(reply.after.url, /\/next/);
  assert.equal(reply.changes?.navigated, true);
  assert.match(reply.changes?.snapshot ?? '', /Go on/);
});

test('#101: what a click loads is in its reply', async () => {
  const { id } = await h.open('/slow'), text = (await h.runtime.snapshot(id)).text;
  const reply = await act({ page: id, kind: 'click', ref: refOf(text, /"Load"/) });
  assert.match(reply.changes?.added?.join('\n') ?? '', /"Buy now"/);
});

test('#101: a file picker that opens a little later is still handed to the caller', async () => {
  const { id } = await h.open('/picker'), text = (await h.runtime.snapshot(id)).text;
  assert.equal((await act({ page: id, kind: 'click', ref: refOf(text, /"Choose a file"/) })).fileChooserOpen, true);
});

test('#101: input on a page of this machine is brisk and trusted; the owner can have it human there', async () => {
  const seen = async () => {
    const { id, page } = await h.open('/form'), text = (await h.runtime.snapshot(id)).text, start = Date.now();
    await act({ page: id, kind: 'fill', fields: [{ ref: refOf(text, /"Name"/), value: 'Ada Lovelace' }] });
    await act({ page: id, kind: 'click', ref: refOf(text, /"Send"/) });
    const state = await page.evaluate('({ moves, untrusted, keys, name: document.getElementById("name").value, title: document.title })') as { moves: number; untrusted: number; keys: number; name: string; title: string };
    assert.deepEqual([state.name, state.title, state.untrusted], ['Ada Lovelace', 'Sent', 0]);
    return { ...state, ms: Date.now() - start };
  };
  rules();
  const brisk = await seen();
  rules('standard_web');
  try {
    const human = await seen();
    assert.ok(brisk.moves <= 4, `${brisk.moves} pointer moves for two clicks`);
    assert.ok(human.moves >= 12 && human.keys >= 12, `human: ${human.moves} moves, ${human.keys} keys`);
    assert.ok(brisk.ms < human.ms, `${brisk.ms} ms against ${human.ms} ms`);
  } finally { rules(); }
});
