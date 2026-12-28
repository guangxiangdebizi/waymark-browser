import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { perceptionHarness, type PerceptionHarness } from './fixtures/perception.js';

// "Add cover" of an editor: the click asks the server first, then makes a file input that never enters the document and
// opens it. Before, the browser's own box opened after the reply: `upload` had nothing to complete, and in a window the
// box held up the page and kept the browser from closing.
const agent = { agent: 'codex', source: 'declared', transport: 'mcp-http', session: 'cover' } as Actor;
const COVER = (ms: number) => `<title>Cover</title><body><div id="go" role="button">Add cover</div><p id="said"></p><script>
  document.getElementById('go').addEventListener('click', () => setTimeout(() => {
    const input = document.createElement('input');
    input.type = 'file'; input.accept = 'image/*';
    input.onchange = () => { said.textContent = input.files[0].name; };
    input.click();
  }, ${ms}));</script></body>`;
const ASKS = (call: string, ms: number) => `<title>Asks</title><body><button id="go">Export</button><p id="said"></p><script>
  document.getElementById('go').addEventListener('click', () => setTimeout(async () => { try { await ${call}; } catch (error) { said.textContent = error.name; } }, ${ms}));</script></body>`;

let h: PerceptionHarness, cover: string;
before(async () => {
  h = await perceptionHarness({ '/': COVER(1200), '/save': ASKS('showSaveFilePicker()', 0), '/save-late': ASKS('showSaveFilePicker()', 1000), '/plain': '<title>Plain</title><body><button id="go">Go</button></body>' },
    config => { config.capabilities.pacing = 'action.pacing.off'; config.uploads = { ...config.uploads, allowedRoots: [join(config.audit.directory, '..')] }; });
  writeFileSync(cover = join(h.dir, 'cover.png'), 'png');
});
after(async () => { await h.close(); });

type Reply = { fileChooserOpen?: boolean; multiple?: boolean; fileWindow?: { answered: string }; outcome?: string };
const as = <T>(work: () => Promise<unknown>) => runAs(agent, work) as Promise<T>;
const click = (id: number) => as<Reply>(() => h.runtime.act({ page: id, kind: 'click', selector: '#go' }));
const look = (id: number) => as<Reply>(() => h.runtime.snapshot(id));

test('a file picker that opens after the reply is told of in the next one, once, and completed by upload', async () => {
  const { id, page } = await h.open('/');
  assert.equal((await click(id)).fileChooserOpen, undefined);
  await page.waitForTimeout(1500);
  assert.equal((await look(id)).fileChooserOpen, true);
  assert.equal((await look(id)).fileChooserOpen, undefined);
  await as(() => h.runtime.upload(id, undefined, [cover]));
  assert.equal(await page.locator('#said').textContent(), 'cover.png');
});

test('upload right after the click waits for the picker the click may still open', async () => {
  const { id, page } = await h.open('/');
  await click(id);
  await as(() => h.runtime.upload(id, undefined, [cover]));
  assert.equal(await page.locator('#said').textContent(), 'cover.png');
});

test('the next click, and an upload to the button itself, take over from the one before', async () => {
  const { id, page } = await h.open('/');
  await click(id);
  await click(id);
  await as(() => h.runtime.upload(id, undefined, [cover], { selector: '#go' }));
  assert.equal(await page.locator('#said').textContent(), 'cover.png');
});

test('without a click that could open one, upload says so at once', async () => {
  const { id } = await h.open('/plain'), begun = Date.now();
  await assert.rejects(as(() => h.runtime.upload(id, undefined, [cover])), /No file chooser is pending/);
  assert.ok(Date.now() - begun < 2000);
});

test('a page that asks the system for a place to save is answered as cancelled, and the reply says it', async () => {
  const now = await h.open('/save'), reply = await click(now.id);
  assert.equal(reply.fileWindow?.answered, 'cancelled');
  assert.equal(reply.outcome, 'observed');
  assert.equal((await look(now.id)).fileWindow, undefined, 'once');
  const later = await h.open('/save-late');
  assert.equal((await click(later.id)).fileWindow, undefined);
  await later.page.waitForTimeout(1200);
  assert.equal(await later.page.locator('#said').textContent(), 'AbortError', 'no box of the system is open');
  assert.equal((await look(later.id)).fileWindow?.answered, 'cancelled');
});
