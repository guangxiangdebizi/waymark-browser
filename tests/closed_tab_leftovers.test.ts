import assert from 'node:assert/strict';
import test from 'node:test';
import { parkSingleTab } from '../src/browser/hygiene/TabEvictor.js';
import type { RuntimeState } from '../src/browser/session/RuntimeState.js';
import { waymarkHarness } from './fixtures/waymarkServer.js';

// A Waymark runs for weeks and opens a new tab for every task, and the number of a tab is never given again. What stays
// under the number of a closed one is never used and never freed: until 0.41.0 that was all its last snapshot had named.

/** Every map, set and name reachable from `root` that still has something under `number`. */
function keptUnder(root: object, number: number): string[] {
  const kept: string[] = [], seen = new Set<object>(), named = new RegExp(`(?<!\\d)${number}(?!\\d)`);
  const about = (key: unknown) => key === number || typeof key === 'string' && named.test(key);
  const queue: Array<[object, string]> = [[root, 'runtime']];
  for (let next = queue.shift(); next; next = queue.shift()) {
    const [item, path] = next, type = item.constructor?.name ?? '';
    // Not Waymark's own: Playwright's objects, sockets, buffers and timers.
    if (seen.has(item) || '_connection' in item || /^(Buffer|Uint8Array|Socket|Server|Timeout|Immediate|AsyncLocalStorage)$/.test(type)) continue;
    seen.add(item);
    const inner: Array<[unknown, unknown]> = item instanceof Map ? [...item] : item instanceof Set ? [...item].map(value => [value, value]) : Object.entries(item);
    for (const [key, value] of inner) {
      if (about(key)) kept.push(path);
      if (value && typeof value === 'object') queue.push([value, `${path}.${typeof key === 'object' ? '*' : key}`]);
    }
  }
  return [...new Set(kept)].sort();
}

const PAGE = `<title>Form</title><input aria-label="Name"><button onclick="document.title = 'sent'">Send</button><button onclick="alert('sure?')">Ask</button><button onclick="window.open('/two')">Open</button>
  <iframe srcdoc="<button>Inside</button>"></iframe>${Array.from({ length: 30 }, (_, i) => `<a href="/${i}">Link ${i}</a>`).join(' ')}`;

test('nothing is kept under the number of a closed tab but the note of its end', { timeout: 120_000 }, async t => {
  const h = await waymarkHarness({ '/': PAGE, '/two': '<title>Two</title><button onclick="window.close()">Done</button>' });
  t.after(() => h.close());
  // Numbers that nothing else has: no process, port or line of a page.
  const s = (h.runtime as unknown as { s: RuntimeState }).s, first = s.nextPageId = 7_700_001;
  const agent = await h.agent('weeks');
  const call = async (tool: string, args: Record<string, unknown>) => { const reply = await agent.call(tool, args); assert.ok(reply.ok, reply.text); return reply; };
  const work = async (page: number) => {
    const { text } = await call('snapshot', { page }), ref = (name: string) => new RegExp(`\\[ref=(e\\d+)\\][^[]*${name}`).exec(text)![1];
    await call('act', { page, kind: 'fill', ref: ref('Name'), text: 'Ada' });
    for (const name of ['Send', 'Ask', 'Open']) await call('act', { page, kind: 'click', ref: ref(name), ...(name === 'Ask' ? { onDialog: 'accept' } : {}) });
    await call('act', { page, kind: 'guide', ref: ref('Name'), text: 'here' });
    await call('read', { page });
    await call('screenshot', { page });
    await call('navigate', { page, url: `${h.base}/two` });
    await call('snapshot', { page });
  };
  assert.equal((await call('tabs', { action: 'new', url: `${h.base}/` })).data.id, first);
  await work(first);
  assert.ok(keptUnder(h.runtime, first).length > 10, 'the walk finds what an open tab has');
  const popup = [...s.pages.keys()].find(id => id !== first)!;
  await agent.call('act', { page: popup, kind: 'click', text: 'Done' }); // it closes itself
  await call('tabs', { action: 'close', page: first });

  const parked = (await call('tabs', { action: 'new', url: `${h.base}/` })).data.id;
  await call('snapshot', { page: parked });
  assert.ok(await parkSingleTab(s, parked, undefined, () => true));
  assert.ok(keptUnder(h.runtime, parked).includes('runtime.s.refNumbers.last'), 'a parked tab comes back under its number, and its refs go on from there');
  assert.equal((await h.api('/api/tabs/close', { ids: [parked] })).body.done.length, 1);

  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(s.pages.size, 0);
  for (const page of [first, popup, parked]) assert.deepEqual(keptUnder(h.runtime, page), ['runtime.s.tombstones'], `tab ${page}`);
  assert.equal(s.snapshotHashes.size, 0, 'nor anything of its snapshots');
});

test('an agent hears that its parked tab was closed, and by whom', { timeout: 120_000 }, async t => {
  const h = await waymarkHarness({ '/': '<title>Draft</title><p>text</p>' });
  t.after(() => h.close());
  const { s } = h.runtime as unknown as { s: RuntimeState }, agent = await h.agent('sleeper');
  const page = (await agent.call('tabs', { action: 'new', url: `${h.base}/` })).data.id as number;
  assert.ok(await parkSingleTab(s, page, undefined, () => true));
  assert.equal((await h.api('/api/tabs/close', { ids: [page] })).status, 200);
  const gone = await agent.call('read', { page });
  assert.equal(gone.ok, false);
  assert.match(gone.text, /PAGE_CLOSED/);
  assert.match(gone.text, /was closed by the user/);
});
