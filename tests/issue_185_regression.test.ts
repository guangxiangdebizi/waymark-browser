import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { connectionOptions, type Actor } from '../src/audit/Actor.js';
import { summarizeArgs } from '../src/mcp/pipeline.js';
import { budgetFor, KeptReplies } from '../src/mcp/replyBudget.js';
import { createMcpServer } from '../src/mcp/server.js';
import type { ToolProfile } from '../src/mcp/toolProfiles.js';
import { perceptionHarness, refLines, refOf, type PerceptionHarness } from './fixtures/perception.js';

type Reply = Record<string, any>;
let h: PerceptionHarness;
before(async () => {
  h = await perceptionHarness({
    '/long': `<title>Long</title><body><h1>Rows</h1>${Array.from({ length: 1500 }, (_, i) => `<div style="height:30px"><button>Row number ${i}</button><p>Paragraph ${i} says something of its own.</p></div>`).join('')}<button id="end">The very last</button></body>`,
    '/small': '<title>Small</title><body><button onclick="location.href=\'/long\'">Go to the long page</button><input aria-label="Name"></body>'
  }, config => { config.browser.allowPageScripts = true; });
});
after(async () => { await h.close(); });

/** A client of the real MCP server, with the length of each answer as the model gets it. */
async function connect(profile: ToolProfile, extra: Partial<Actor> = {}) {
  const actor = { agent: 'a185', source: 'declared', transport: 'mcp-http', session: `a185-${profile}`, ...extra } as Actor;
  const server = createMcpServer(h.runtime, {} as never, { toolProfile: { profile }, actor: () => actor }), client = new Client({ name: 'test', version: '1' });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  return {
    close: () => client.close(),
    async call(name: string, args: Reply): Promise<{ reply: Reply; chars: number; failed: boolean }> {
      const result = await client.callTool({ name, arguments: args }) as { content: Array<{ text: string }>; isError?: boolean }, { text } = result.content[0];
      return { reply: JSON.parse(text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n[END_'))), chars: text.length, failed: Boolean(result.isError) };
    }
  };
}

test('#185: every reply of a small profile fits its budget, says what is missing, and has a way to the rest', async () => {
  const mcp = await connect('extended'), { id } = await h.open('/long');
  try {
    const { reply: first, chars } = await mcp.call('snapshot', { page: id });
    assert.ok(chars <= 24_000, `${chars} characters`);
    assert.equal(first.refs, undefined);
    assert.deepEqual([first.refCount, first.leftOut.total], [first.leftOut.listed, 1501]);
    assert.match(first.leftOut.leftOut, /^\d+ button in the page$/);
    // A control outside the returned part: one further call, by name or by going on.
    assert.doesNotMatch(first.text, /The very last/);
    const found = await mcp.call('grep', { page: id, pattern: 'The very last' });
    const ref = /ref=(e\d+)/.exec(JSON.stringify(found.reply))![1];
    assert.equal((await mcp.call('act', { page: id, kind: 'hover', ref })).reply.ok, true);
    const all = new Set(refLines(first.text));
    for (let rest = first.leftOut.rest as string | undefined; rest;) {
      const part = await mcp.call('snapshot', { page: id, rest });
      assert.ok(part.chars <= 24_000);
      for (const line of refLines(part.reply.text)) all.add(line);
      rest = part.reply.leftOut?.rest;
    }
    assert.equal(all.size, 1501);

    let text = '', offset = 0;
    for (let more = true; more;) {
      const part = await mcp.call('read', { page: id, offset });
      assert.ok(part.chars <= 24_000, `${part.chars} characters`);
      text += part.reply.text;
      more = part.reply.truncated;
      offset = part.reply.nextOffset;
    }
    assert.equal(text, (await h.runtime.read(id, 1_000_000)).text);

    const list = await mcp.call('evaluate', { page: id, expression: `[...document.querySelectorAll('p')].map(p => ({ text: p.textContent }))`, maxChars: 500_000 });
    assert.ok(list.chars <= 24_000 && list.reply.leftOut[0].total === 1500, JSON.stringify(list.reply.leftOut));
    const items = [...list.reply[list.reply.leftOut[0].field]];
    for (let rest = list.reply.leftOut[0].rest as string | undefined; rest;) {
      const part = await mcp.call('read', { rest });
      assert.ok(part.chars <= 24_000);
      items.push(...part.reply.items);
      rest = part.reply.leftOut?.[0].rest;
    }
    assert.deepEqual([items.length, items[1499].text], [1500, 'Paragraph 1499 says something of its own.']);
  } finally { await mcp.close(); }
});

test('#185: the page an act leads to comes in part as well, with a handle to go on', async () => {
  const mcp = await connect('core'), { id } = await h.open('/small');
  try {
    const { reply: snapshot } = await mcp.call('snapshot', { page: id });
    const act = await mcp.call('act', { page: id, kind: 'click', ref: refOf(snapshot.text, /Go to the long page/) });
    assert.ok(act.chars <= 24_000, `${act.chars} characters`);
    assert.equal(act.reply.changes.navigated, true);
    const next = await mcp.call('snapshot', { page: id, rest: act.reply.changes.leftOut.rest });
    assert.match(next.reply.text, /Row number/);
  } finally { await mcp.close(); }
});

test('#185: detail and the connection set the length; the full list of tools keeps replies as they were', async () => {
  const { id } = await h.open('/long'), core = await connect('core'), wide = await connect('core', { session: 'wide', replyBudget: 60_000 }), full = await connect('full');
  try {
    const brief = await core.call('snapshot', { page: id, detail: 'brief' }), whole = await core.call('snapshot', { page: id, detail: 'full' });
    assert.ok(brief.chars <= 6_000);
    assert.deepEqual([refLines(whole.reply.text).length, whole.reply.leftOut], [1501, undefined]);
    assert.equal(whole.reply.replaces, brief.reply.id, 'an earlier list of the same page that can be dropped');
    const more = await wide.call('snapshot', { page: id });
    assert.ok(more.chars > 24_000 && more.chars <= 60_000);
    const old = await full.call('snapshot', { page: id });
    assert.equal(Object.keys(old.reply.refs).length, 1501);
    assert.equal(refLines(old.reply.text).length, 1501);
  } finally { await Promise.all([core.close(), wide.close(), full.close()]); }
  assert.deepEqual([connectionOptions({}, { budget: '9000' }), connectionOptions({ 'x-waymark-budget': 'off' }), connectionOptions({}, { budget: '10' }), connectionOptions({}, { budget: 'much' })],
    [{ replyBudget: 9000 }, { replyBudget: Infinity }, { replyBudget: 2000 }, {}]);
  assert.deepEqual([budgetFor('core', {}), budgetFor('full', {}), budgetFor('full', { replyBudget: 5000 }), budgetFor('core', { replyBudget: 5000 }, 'brief'), budgetFor('core', {}, 'full')], [24_000, Infinity, 5000, 5000, Infinity]);
});

test('#185: when not everything fits, what is new comes before what was there', async () => {
  const { id, page } = await h.open('/long');
  await h.runtime.snapshot(id);
  await page.evaluate(`document.getElementById('end').insertAdjacentHTML('beforebegin', '<button>Just appeared</button>')`);
  const next = await h.runtime.snapshot(id, { maxElements: 40 }), names = refLines(next.text).join('\n');
  assert.match(names, /"Just appeared"/);
  assert.match(names, /"Row number 0"/);
  assert.doesNotMatch(names, /"The very last"/);
});

test('#185: any reply is cut at its longest list or text; the parts together are the whole', () => {
  const kept = new KeptReplies(), rows = Array.from({ length: 400 }, (_, n) => ({ n, text: 'x'.repeat(n % 90) }));
  const reply = { ok: true, url: 'https://example.com/', groups: { mine: rows, other: [1, 2, 3] }, log: '行"\n'.repeat(4000), base64: 'A'.repeat(500) };
  const cut = kept.fit(reply, 8_000, 'me') as Reply;
  assert.ok(JSON.stringify(cut).length <= 8_000, String(JSON.stringify(cut).length));
  assert.deepEqual([cut.base64, cut.groups.other, reply.groups.mine.length], [reply.base64, [1, 2, 3], 400]);
  assert.deepEqual(cut.leftOut.map((item: Reply) => item.field).sort(), ['groups.mine', 'log']);
  for (const { field, rest, total } of cut.leftOut as Array<{ field: string; rest: string; total: number }>) {
    const head = field === 'log' ? cut.log : cut.groups.mine;
    let whole = head;
    for (let next: string | undefined = rest; next;) {
      const part = kept.rest(next, 'me', 3_000) as Reply;
      whole = typeof whole === 'string' ? whole + part.text : [...whole, ...part.items];
      next = part.leftOut?.[0].rest;
    }
    assert.equal(whole.length, total);
    assert.deepEqual(whole, field === 'log' ? reply.log : rows);
  }
  const { rest } = cut.leftOut[0];
  assert.throws(() => kept.rest(rest, 'someone else', 100), { code: 'SNAPSHOT_STALE' });
  assert.throws(() => kept.rest('nonsense', 'me', 100), { code: 'USAGE' });
  assert.equal(kept.fit(reply, Infinity, 'me'), reply);
});

test('#185: the ledger has the names of the options a call used, and not what they were', () => {
  const noted = summarizeArgs('snapshot', { page: 3, since: 'last', detail: 'brief', scope: 'viewport', newThing: 'secret' });
  assert.deepEqual(noted, { page: 3, since: true, detail: 'brief', scope: 'viewport', options: ['newThing'] });
});

test('#185: a page text that is cut once more says where it really ends', () => {
  const text = 'Line of text.\n'.repeat(400), page = { offset: 1000, text, totalLength: 90_000, truncated: true, nextOffset: 1000 + text.length, evidence: 'e'.repeat(800) };
  const reply = new KeptReplies().fit(page, 4_000, 'me') as typeof page & { leftOut?: unknown };
  assert.ok(reply.text.length < text.length && JSON.stringify(reply).length <= 4_000);
  assert.equal(reply.nextOffset, 1000 + reply.text.length);
  assert.equal(reply.leftOut, undefined, 'one way to go on, not two');
});
