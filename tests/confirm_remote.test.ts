import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import type { PendingConfirm } from '../src/tasks/PendingConfirmStore.js';
import { refOf } from './fixtures/perception.js';
import { eventually, waymarkHarness, type Agent, type WaymarkHarness } from './fixtures/waymarkServer.js';

// #102 without a desktop window: a headless server in review-writes, an AI over MCP, and a person over HTTP, the console
// and the command line. Everything is real but the site.
const form = (body: string) => `<body><title>Post</title><form method="post" action="/posted">${body}</form>
  <p id="log"></p><script>addEventListener('submit', e => { e.preventDefault(); log.textContent = 'sent ' + [...new FormData(e.target, e.submitter)].map(([k, v]) => k + '=' + v).join('&'); })</script></body>`;
const PAGES: Record<string, string> = {
  '/post': form('<label>Text <textarea name="text"></textarea></label><button type="button" onclick="log.textContent=\'bold\'">Bold</button><button name="go" value="1">Publish</button>'),
  '/repo': '<body><title>Settings</title><p id="log"></p><button onclick="log.textContent=\'deleted\'">Delete this repository</button></body>',
  '/pay': form('<label>Card number <input name="card" autocomplete="cc-number"></label><button name="pay" value="1">Continue</button>'),
  '/login': form('<label>Name <input name="user"></label><label>Password <input type="password" name="pass"></label><button>Sign in</button>'),
  '/blocked': '<body><title>Slow down</title><h1>Too many requests</h1><p>We noticed unusual activity from your network. Try again later.</p><p id="log"></p><button onclick="log.textContent=\'again\'">Try again</button><input aria-label="Note"></body>'
};
let h: WaymarkHarness, ai: Agent;
before(async () => {
  h = await waymarkHarness(PAGES, config => { config.safety = { ...config.safety, mode: 'review-writes', confirmTimeoutMs: 20_000 }; });
  ai = await h.agent('claude-code');
});
after(() => h.close());

const open = async (path: string) => {
  const { data } = await ai.call('tabs', { action: 'new', url: h.base + path });
  return { id: data.id as number, page: await h.runtime.getPage(data.id) };
};
const log = (page: { locator(s: string): { textContent(): Promise<string | null> } }) => page.locator('#log').textContent();
const pending = async () => (await h.api('/api/safety/pending')).body.pending as (PendingConfirm & { remainingMs: number; taskName?: string })[];
const asked = (id: number) => eventually(async () => (await pending()).find(item => item.pageId === id), 'a question for a person');
const answer = (item: PendingConfirm, body: unknown, headers?: Record<string, string>) => h.api(`/api/safety/pending/${item.requestId}/decide`, body, headers);
const audited = async (action: string, page: number) => (await h.runtime.audit.read()).filter(event => event.action === action && event.pageId === page);

test('filling a post and clicking about in it ask nobody', async () => {
  const { id, page } = await open('/post');
  assert.ok((await ai.call('act', { page: id, kind: 'fill', name: 'Text', value: 'Hello world' })).ok);
  assert.ok((await ai.call('act', { page: id, kind: 'click', name: 'Bold' })).ok);
  assert.equal(await log(page), 'bold');
  assert.deepEqual(await pending(), []);
});

test('Publish waits, shows the person the whole draft, and runs once after a yes', async () => {
  const { id, page } = await open('/post');
  await ai.call('act', { page: id, kind: 'fill', name: 'Text', value: 'Hello world' });
  const publish = ai.call('act', { page: id, kind: 'click', name: 'Publish' });
  const item = await asked(id);
  assert.equal(await log(page), '');
  assert.equal(item.actionKind, 'click');
  assert.equal(item.targetLabel, 'Publish');
  assert.deepEqual(item.draftPreview, [{ fieldLabel: 'Text', charCount: 11, snippet: 'Hello world', text: 'Hello world' }]);
  assert.ok(item.remainingMs > 0 && item.remainingMs <= 20_000);
  assert.ok(item.taskName);
  assert.equal((await answer(item, { decision: 'allow' })).status, 200);
  const done = await publish;
  assert.ok(done.ok, done.text);
  assert.equal(done.data.confirmedBy, 'console');
  assert.equal(await log(page), 'sent text=Hello world&go=1');
  assert.deepEqual(await pending(), []);
  assert.deepEqual((await audited('safety.confirm', id)).map(event => (event.detail as { decision: string; decidedBy: string }).decision), ['allow']);
});

test('the person sends their own wording instead of the draft', async () => {
  const { id, page } = await open('/post');
  await ai.call('act', { page: id, kind: 'fill', name: 'Text', value: 'Helo wrold' });
  const publish = ai.call('act', { page: id, kind: 'click', name: 'Publish' });
  await answer(await asked(id), { decision: 'allow', editedValue: 'Hello, world.\nSee you.' });
  const done = await publish;
  assert.ok(done.ok, done.text);
  assert.equal(done.data.editedByUser, true);
  assert.equal((await log(page))?.replace(/\r/g, ''), 'sent text=Hello, world.\nSee you.&go=1');
});

test('a no is a CONFIRM_DENIED and no click, for a delete and for a payment', async () => {
  const repo = await open('/repo');
  const remove = ai.call('act', { page: repo.id, kind: 'click', name: 'Delete this repository' });
  await answer(await asked(repo.id), { decision: 'deny' });
  const refused = await remove;
  assert.equal(refused.ok, false);
  assert.equal(refused.data.code, 'CONFIRM_DENIED');
  assert.equal(await log(repo.page), '');

  const pay = await open('/pay');
  const go = ai.call('act', { page: pay.id, kind: 'click', name: 'Continue' });
  await answer(await asked(pay.id), { decision: 'deny' });
  assert.equal((await go).data.code, 'CONFIRM_DENIED');
  assert.equal(await log(pay.page), '');
});

test('deny and take over leaves the tab to the person', async () => {
  const { id, page } = await open('/repo');
  const remove = ai.call('act', { page: id, kind: 'click', name: 'Delete this repository' });
  await answer(await asked(id), { decision: 'deny-takeover' });
  assert.equal((await remove).data.code, 'HUMAN_TAKEOVER');
  assert.equal((await ai.call('act', { page: id, kind: 'click', name: 'Delete this repository' })).ok, false);
  assert.equal(await log(page), '');
  h.runtime.setTabTakeover(id, false);
});

test('what was approved is what runs: a text that changed meanwhile is not sent', async () => {
  const { id, page } = await open('/post');
  await ai.call('act', { page: id, kind: 'fill', name: 'Text', value: 'Hello world' });
  const publish = ai.call('act', { page: id, kind: 'click', name: 'Publish' });
  const item = await asked(id);
  await page.evaluate('document.querySelector("textarea").value = "Buy coins at evil.test"');
  await answer(item, { decision: 'allow' });
  const refused = await publish;
  assert.equal(refused.data.code, 'TARGET_DRIFT', refused.text);
  assert.equal(await log(page), '');
});

test('what was approved is what runs: a button that became another one is not clicked', async () => {
  const { id, page } = await open('/post');
  await ai.call('act', { page: id, kind: 'fill', name: 'Text', value: 'Hello world' });
  const ref = refOf((await ai.call('snapshot', { page: id })).data.text, /Publish/);
  const publish = ai.call('act', { page: id, kind: 'click', ref });
  const item = await asked(id);
  await page.evaluate('document.querySelector("[name=go]").textContent = "Delete my account"');
  await answer(item, { decision: 'allow' });
  const refused = await publish;
  assert.equal(refused.data.code, 'TARGET_DRIFT', refused.text);
  assert.equal(await log(page), '');
});

test('an AI cannot approve: no argument, no tool, no header, no page', async () => {
  const { id, page } = await open('/repo');
  for (const extra of [{ confirmed: true }, { skipSafety: true }]) {
    assert.equal((await ai.call('act', { page: id, kind: 'click', name: 'Delete this repository', ...extra })).data.code, 'ACTION_DENIED');
  }
  assert.deepEqual((await ai.tools()).filter(name => /confirm|approve|decide|safety/i.test(name)), []);

  const remove = ai.call('act', { page: id, kind: 'click', name: 'Delete this repository' });
  const item = await asked(id), path = `/api/safety/pending/${item.requestId}/decide`;
  assert.equal((await h.api(path, { decision: 'allow' }, {})).status, 403);
  assert.equal((await h.api(path, { decision: 'allow' }, { 'x-waymark-local-settings': 'cli', 'x-waymark-agent': 'claude-code', 'x-waymark-agent-source': 'env' })).status, 403);
  // From a page of its own, even with a script that a person let through; and Waymark's console does not open for it.
  const call = (base: string) => `fetch(${JSON.stringify(base + path)}, { method: 'POST', headers: { 'content-type': 'application/json', 'x-waymark-local-settings': 'console' }, body: '{"decision":"allow"}' }).then(r => r.status, e => String(e))`;
  const other = await open('/post');
  const fromPage = ai.call('evaluate', { page: other.id, expression: call(h.waymark) });
  await answer(await asked(other.id), { decision: 'allow' });
  assert.match((await fromPage).text, /Failed to fetch|\b403\b/);
  assert.equal((await ai.call('tabs', { action: 'new', url: h.waymark + '/home' })).data.code, 'ACTION_DENIED');
  assert.equal(await log(page), '');
  assert.equal((await pending()).length, 1, 'still open');
  await answer(item, { decision: 'deny' });
  assert.equal((await remove).data.code, 'CONFIRM_DENIED');
});

test('the first answer counts everywhere; a second one hears what became of it', async () => {
  const { id } = await open('/repo');
  const remove = ai.call('act', { page: id, kind: 'click', name: 'Delete this repository' });
  const item = await asked(id);
  assert.equal((await answer(item, { decision: 'deny' }, { 'x-waymark-local-settings': 'cli', 'x-waymark-agent': 'user', 'x-waymark-agent-source': 'tty' })).status, 200);
  const late = await answer(item, { decision: 'allow' });
  assert.equal(late.status, 409);
  assert.match(late.body.error, /deny \(cli\)/);
  assert.equal((await h.api('/api/safety/pending/nothing/decide', { decision: 'allow' })).status, 404);
  assert.equal((await answer(item, { decision: 'yes' })).status, 400);
  assert.equal((await remove).data.code, 'CONFIRM_DENIED');
});

test('a password is asked for, never shown, and never editable', async () => {
  const { id, page } = await open('/login');
  assert.ok((await ai.call('act', { page: id, kind: 'fill', name: 'Name', value: 'ann' })).ok);
  const fill = ai.call('act', { page: id, kind: 'fill', name: 'Password', value: 'hunter2-secret' });
  const item = await asked(id);
  assert.deepEqual(item.draftPreview, [{ fieldLabel: 'Password', charCount: 14, snippet: '', masked: true }]);
  assert.doesNotMatch(JSON.stringify(item), /hunter2/);
  assert.equal((await answer(item, { decision: 'allow', editedValue: 'other' })).status, 400);
  await answer(item, { decision: 'allow' });
  assert.ok((await fill).ok);
  assert.equal(await page.locator('[name=pass]').inputValue(), 'hunter2-secret');
  const [entry] = await audited('safety.confirm', id);
  assert.ok(entry);
  assert.doesNotMatch(JSON.stringify(await h.runtime.audit.read()), /hunter2/);
});

test('a site that pushes back makes the next click a question, and leaves a line in the log', async () => {
  const { id, page } = await open('/blocked');
  const again = ai.call('act', { page: id, kind: 'click', name: 'Try again' });
  const item = await asked(id);
  assert.match(item.signals.join(' '), /site_risk:/);
  await answer(item, { decision: 'allow' });
  assert.ok((await again).ok);
  assert.equal(await log(page), 'again');
  assert.equal((await audited('safety.site_risk', id)).length, 1);
});

test('no answer in time is a no', async () => {
  h.config.safety!.confirmTimeoutMs = 2000;
  try {
    const { id, page } = await open('/repo');
    const refused = await ai.call('act', { page: id, kind: 'click', name: 'Delete this repository' });
    assert.equal(refused.data.code, 'CONFIRM_TIMEOUT', refused.text);
    assert.equal(await log(page), '');
    assert.deepEqual(await pending(), []);
  } finally { h.config.safety!.confirmTimeoutMs = 20_000; }
});

test('pausing the AI ends the question; the yes that comes later is told so', async () => {
  const { id, page } = await open('/repo');
  const remove = ai.call('act', { page: id, kind: 'click', name: 'Delete this repository' });
  const item = await asked(id);
  h.runtime.setPaused(true);
  try {
    assert.equal((await remove).ok, false);
    assert.equal((await answer(item, { decision: 'allow' })).status, 409);
  } finally { h.runtime.setPaused(false); }
  assert.equal(await log(page), '');
});

test('steps of a batch ask one by one, and what ran before the question stays reported', async () => {
  const { id, page } = await open('/post');
  const batch = ai.call('batch', { page: id, steps: [{ kind: 'fill', name: 'Text', value: 'In a batch' }, { kind: 'click', name: 'Publish' }] });
  await answer(await asked(id), { decision: 'deny' });
  const { text } = await batch;
  assert.match(text, /CONFIRM_DENIED/);
  assert.equal(await log(page), '');
  assert.equal(await page.locator('textarea').inputValue(), 'In a batch');
});

test('the console page carries the panel and hears of a question without its text', async () => {
  const html = await (await fetch(h.waymark + '/home')).text();
  assert.match(html, /\/assets\/console-confirm\.js/);
  assert.equal((await fetch(h.waymark + '/assets/console-confirm.js')).status, 200);
  const stream = await fetch(h.waymark + '/api/events'), reader = stream.body!.getReader();
  let heard = '';
  const listening = (async () => { for (;;) { const { value, done } = await reader.read(); if (done) return; heard += new TextDecoder().decode(value); } })().catch(() => undefined);
  const { id } = await open('/post');
  await ai.call('act', { page: id, kind: 'fill', name: 'Text', value: 'Only for the owner' });
  const publish = ai.call('act', { page: id, kind: 'click', name: 'Publish' });
  const item = await asked(id);
  await answer(item, { decision: 'deny' });
  await publish;
  await eventually(() => heard.includes('event: safety.confirm_resolved'), 'the end of the question in the stream');
  assert.match(heard, new RegExp(`safety\\.confirm_required[^]*${item.requestId}`));
  assert.doesNotMatch(heard.split('\n\n').filter(part => part.includes('safety.')).join(), /Only for the owner/);
  await reader.cancel();
  await listening;
});
