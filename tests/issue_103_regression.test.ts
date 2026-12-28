import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import type { Page } from 'playwright-core';
import type { BatchResult } from '../src/browser/Batch.js';
import type { WaymarkError } from '../src/errors.js';
import { framePool } from '../src/browser/protocol/framePool.js';
import { keptNumber } from '../src/browser/perception/refRegistry.js';
import { perceptionHarness, refLines, refOf, type PerceptionHarness } from './fixtures/perception.js';

/** Notes everything that changes in the document, whoever does it: attributes, nodes and text, shadow trees included. */
const WATCH = `<script>
  window.changes = []; window.ownNames = Object.getOwnPropertyNames(window).length;
  const note = list => { for (const m of list) changes.push(m.type + ' ' + (m.attributeName || '') + ' ' + (m.target.id || m.target.nodeName)); };
  window.watch = root => { const seen = new MutationObserver(note); seen.observe(root, { subtree: true, attributes: true, childList: true, characterData: true }); };
  watch(document);
</script>`;
const FORM = `<title>Form</title>${WATCH}<body><h1>Order</h1><label>Name <input id="name"></label><label>Size <select id="size"><option>S</option><option>M</option></select></label>
  <button id="go">Send</button><div id="host"></div><div id="plain" style="width:80px;height:20px">Plain</div>`;
let h: PerceptionHarness;
before(async () => {
  h = await perceptionHarness({
    '/form': `<body>${FORM}<script>
      const root = document.getElementById('host').attachShadow({ mode: 'open' }); root.innerHTML = '<button id="deep">Deep</button>'; watch(root);
      document.getElementById('plain').addEventListener('click', () => {});
    </script><iframe src="/inner" width="300" height="120"></iframe><iframe src="OTHER_SITE/inner" width="300" height="120"></iframe></body>`,
    '/inner': `<body>${WATCH}<label>Inside <input id="in"></label></body>`,
    '/long': `<title>Long</title><body><h1>Rows</h1>${Array.from({ length: 2000 }, (_, i) => `<div style="height:30px"><button>Row ${i}</button></div>`).join('')}
      <dialog open style="position:fixed;top:100px;width:300px"><h2>Publish this?</h2><button onclick="this.closest('dialog').remove(); document.title = 'Published'">Publish</button><button>Not now</button></dialog></body>`,
    '/modals': `<title>Modals</title><body><button>Page button</button><iframe src="/inner" style="width:300px;height:100px"></iframe>
      <div role="dialog" aria-label="Under" style="position:fixed;inset:100px"><button>Under button</button></div>
      <div role="dialog" aria-modal="true" aria-labelledby="t"><div style="position:fixed;inset:80px;background:#fff"><b id="t">Delete it?</b><button>Delete</button><iframe src="/inner" style="width:300px;height:100px"></iframe></div></div></body>`,
    '/ask': `<title>Ask</title><body><button onclick="alert('Saved ' + 'x'.repeat(400)); document.title = 'after alert'">Alert</button>
      <button onclick="document.title = String(confirm('Delete everything?'))">Confirm</button><button onclick="document.title = String(prompt('Name?', 'nobody'))">Prompt</button>
      <button onclick="setTimeout(() => { document.title = String(confirm('Late?')); }, 100)">Late</button><button onclick="document.title = 'quiet'">Quiet</button></body>`
  });
});
after(async () => { await h.close(); });
const allChanges = async (page: Page) => (await Promise.all(page.frames().map(async frame => (await frame.evaluate('window.changes.splice(0)') as string[]).map(change => `${new URL(frame.url()).host} ${change}`)))).flat();
/** What a page sees of itself: names on window, and the DevTools marks of older releases. */
const traces = async (page: Page) => (await Promise.all(page.frames().map(frame => frame.evaluate(`[
  ...Object.getOwnPropertyNames(window).filter(name => /__agent|waymark|__wm/i.test(name)),
  ...Object.getOwnPropertySymbols(window).map(String).filter(name => /waymark/i.test(name)),
  ...[...document.querySelectorAll('*')].flatMap(el => el.getAttributeNames()).filter(name => /data-agent|waymark/i.test(name))]`) as Promise<string[]>))).flat();

test('#103: snapshot, fill, select and click change nothing in any frame but what the input itself does', async () => {
  const { id, page } = await h.open('/form');
  await page.waitForFunction('document.readyState === "complete"');
  const outer = page.frames().slice(1);
  assert.equal(outer.length, 2);
  for (const frame of page.frames()) await frame.waitForLoadState();
  await allChanges(page);
  // The control: the same time without Waymark doing anything.
  await page.waitForTimeout(400);
  assert.deepEqual(await allChanges(page), []);
  const { text } = await h.runtime.snapshot(id);
  assert.deepEqual(await allChanges(page), [], 'after snapshot');
  for (const name of [/"Name"/, /"Deep"/, /clickable "Plain"/]) assert.ok(refOf(text, name));
  const inside = refLines(text).filter(line => /"Inside"/.test(line)).map(line => /e\d+/.exec(line)![0]);
  assert.equal(inside.length, 2);
  await h.runtime.act({ page: id, kind: 'fill', fields: [{ ref: refOf(text, /"Name"/), value: 'Ada' }, { ref: inside[0], value: 'one' }, { ref: inside[1], value: 'two' }] });
  await h.runtime.act({ page: id, kind: 'click', ref: refOf(text, /"Deep"/) });
  await h.runtime.act({ page: id, kind: 'select', ref: refOf(text, /select /), value: 'M' });
  await h.runtime.act({ page: id, kind: 'click', ref: refOf(text, /"Send"/) });
  await h.runtime.snapshot(id, { since: 'last' });
  assert.deepEqual(await allChanges(page), [], 'after the actions');
  assert.deepEqual(await traces(page), []);
  assert.equal(await page.inputValue('#name'), 'Ada');
  assert.deepEqual((await Promise.all(outer.map(frame => frame.inputValue('#in')))).sort(), ['one', 'two']);
});

test('#103: the last number stays with the document for a runtime that comes later', async () => {
  const { id, page } = await h.open('/form');
  const refs = refLines((await h.runtime.snapshot(id)).text).map(line => Number(/e(\d+)/.exec(line)![1]));
  await page.waitForTimeout(100);
  framePool.drop(page); // the next look has a session of its own, as after a restart
  assert.equal(await keptNumber(page), Math.max(...refs));
  assert.deepEqual(await traces(page), []);
});

test('#103: a page cannot put an element of its own behind a ref', async () => {
  const { id, page } = await h.open('/form');
  const ref = refOf((await h.runtime.snapshot(id)).text, /"Send"/);
  await page.evaluate(`(name => {
    document.body.insertAdjacentHTML('beforeend', '<button id="__waymarkRefs" data-agent-ref="' + name + '" onclick="document.title = \\'Tricked\\'">Trap</button><form name="waymark"></form>');
    document.getElementById('go').onclick = () => { document.title = 'Sent'; };
  })(${JSON.stringify(ref)})`);
  await h.runtime.act({ page: id, kind: 'click', ref });
  assert.equal(await page.title(), 'Sent');
});

test('#103: an open dialog comes first, however long the page is; the rest of a short list can be fetched', async () => {
  const { id } = await h.open('/long');
  const first = await h.runtime.snapshot(id, { maxElements: 20 }), lines = refLines(first.text);
  assert.equal(lines.length, 20);
  assert.match(lines[0], /"Publish"/);
  assert.match(lines[1], /"Not now"/);
  assert.match(first.text, /\[dialog\] "Publish this\?"/);
  assert.match(lines[2], /"Row 0"/);
  assert.deepEqual([first.leftOut?.listed, first.leftOut?.total, first.leftOut?.leftOut], [20, 2002, '1982 button in the page']);
  assert.equal(Object.keys(first.refs).length, 20);
  const seen = new Set(lines);
  let rest = first.leftOut?.rest, calls = 0;
  for (; rest; calls++) {
    const next = await h.runtime.snapshot(id, { rest, maxElements: 700 });
    assert.equal(next.id, first.id);
    for (const line of refLines(next.text)) { assert.ok(!seen.has(line), line); seen.add(line); }
    rest = next.leftOut?.rest;
  }
  assert.deepEqual([seen.size, calls], [2002, 3]);
  // A control that was left out is in one further call, and its ref works.
  const row = refOf([...seen].join('\n'), /"Row 1999"/);
  assert.equal(((await h.runtime.act({ page: id, kind: 'hover', ref: row })) as { ok: boolean }).ok, true);
});

test('#103: scope "viewport" lists what is on screen, and an act after it still reports what changed', async () => {
  const { id, page } = await h.open('/long');
  const view = await h.runtime.snapshot(id, { scope: 'viewport' }), names = refLines(view.text).map(line => /"([^"]*)"/.exec(line)![1]);
  const onScreen = await page.evaluate(`[...document.querySelectorAll('button')].filter(b => { const r = b.getBoundingClientRect(); return r.bottom > 0 && r.top < innerHeight; }).length`);
  assert.equal(names.length, onScreen);
  assert.deepEqual(names.slice(0, 3), ['Publish', 'Not now', 'Row 0']);
  assert.ok(!names.includes('Row 1000'));
  const reply = await h.runtime.act({ page: id, kind: 'click', ref: refOf(view.text, /"Publish"/) }) as { changes: { removed: string[]; added?: string[]; snapshot?: string } };
  assert.equal(await page.title(), 'Published');
  assert.deepEqual([reply.changes.removed.length, reply.changes.added?.length, reply.changes.snapshot], [2, 0, undefined]);
  await assert.rejects(h.runtime.snapshot(id, { rest: 'nonsense' }), (error: WaymarkError) => error.code === 'USAGE');
  await page.goto(`${h.base}/ask`);
  await assert.rejects(h.runtime.snapshot(id, { rest: view.leftOut!.rest }), (error: WaymarkError) => error.code === 'SNAPSHOT_STALE');
});

test('#103: the modal dialog on top is named first, with the frame in it; one that is covered is part of the page', async () => {
  const { id, page } = await h.open('/modals');
  await page.waitForTimeout(300);
  const { text } = await h.runtime.snapshot(id), at = (part: string) => { const found = text.indexOf(part); assert.ok(found >= 0, `${part}\n${text}`); return found; };
  assert.ok(at('[modal dialog active] "Delete it?"') < at('"Delete"') && at('"Delete"') < at('Frame 2:') && at('Frame 2:') < at('The page behind the dialog:'));
  assert.ok(at('The page behind the dialog:') < at('"Page button"') && at('The page behind the dialog:') < at('"Under button"') && at('The page behind the dialog:') < at('Frame 1:'));
});

test('#103: a dialog the action had not reckoned with ends it at once and says what it was; the page goes on', async () => {
  const { id, page } = await h.open('/ask'), text = (await h.runtime.snapshot(id)).text;
  for (const [button, type, title] of [['Alert', 'alert', 'after alert'], ['Confirm', 'confirm', 'false'], ['Prompt', 'prompt', 'null'], ['Late', 'confirm', 'false']] as const) {
    let ended = 0;
    const error = await h.runtime.act({ page: id, kind: 'click', ref: refOf(text, new RegExp(`"${button}"`)) }).then(() => assert.fail(`${button}: no error`), (failure: WaymarkError) => { ended = Date.now(); return failure; });
    assert.equal(error.code, 'UNEXPECTED_DIALOG', error.message);
    const { dialog, dispatched } = error.data as { dialog: { type: string; message: string }; dispatched: string };
    assert.deepEqual([dialog.type, dispatched, dialog.message.length <= 201], [type, 'all', true]);
    const asked = h.runtime.audit.list(20, event => event.action === 'page.dialog')[0];
    assert.ok(ended - Date.parse(asked.timestamp) < 300, `${button}: ${ended - Date.parse(asked.timestamp)} ms after the dialog`);
    assert.equal(await page.title(), title);
  }
  assert.match((await h.runtime.read(id)).text, /Alert/);
});

test('#103: onDialog answers the dialogs of its own action, and of no other', async () => {
  const { id, page } = await h.open('/ask'), text = (await h.runtime.snapshot(id)).text, ref = (name: string) => refOf(text, new RegExp(`"${name}"`));
  const act = async (name: string, extra: object) => await h.runtime.act({ page: id, kind: 'click', ref: ref(name), ...extra }) as { ok: boolean; dialogsHandled?: Array<{ type: string; answer: string; by: string }>; dialogs?: unknown };
  const yes = await act('Confirm', { onDialog: 'accept' });
  assert.deepEqual([yes.ok, yes.dialogsHandled?.map(item => [item.type, item.answer, item.by]), yes.dialogs], [true, [['confirm', 'accepted', 'agent']], undefined]);
  assert.equal(await page.title(), 'true');
  await act('Prompt', { onDialog: 'accept', promptText: 'Ada' });
  assert.equal(await page.title(), 'Ada');
  await act('Confirm', { onDialog: 'dismiss' });
  assert.equal(await page.title(), 'false');
  assert.equal((await act('Quiet', { onDialog: 'accept' })).dialogsHandled, undefined);
  await assert.rejects(act('Confirm', {}), (error: WaymarkError) => error.code === 'UNEXPECTED_DIALOG', 'the wish ended with its action');
  await assert.rejects(act('Quiet', { promptText: 'x' }), (error: WaymarkError) => error.code === 'USAGE');
  const batch = await h.runtime.batch({ page: id, steps: [{ kind: 'click', ref: ref('Confirm'), onDialog: 'accept' }, { kind: 'click', ref: ref('Confirm') }, { kind: 'click', ref: ref('Quiet') }] }) as BatchResult;
  assert.deepEqual([batch.ok, batch.stoppedAt, batch.steps[1].code], [false, 1, 'UNEXPECTED_DIALOG']);
  // Between actions the page asks nobody in particular: answered as before, and said with the next result.
  await page.evaluate(`setTimeout(() => confirm('On its own'), 0)`);
  await page.waitForTimeout(200);
  const later = await act('Quiet', {});
  assert.deepEqual([later.ok, (later.dialogs as Array<{ message: string }>)?.map(item => item.message)], [true, ['On its own']]);
});
