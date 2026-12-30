import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { runtimeStateOf } from '../src/browser/session/profileCookieJar.js';
import type { RuntimeState } from '../src/browser/session/RuntimeState.js';
import type { ConfirmDecision, ConfirmPort } from '../src/core/safetyTypes.js';
import { seenSecrets } from '../src/core/secrets/seenSecrets.js';
import { accessServer } from './fixtures/accessServer.js';
import { startModelServer } from './fixtures/modelServer.js';

// What only the person decides in a conversation with the assistant: what they said yes to is what is done, and what
// they were not asked about does not go to a model.

type Part = Record<string, any>;
async function talk(t: TestContext) {
  const before = process.env.WAYMARK_KEY_BACKEND;
  process.env.WAYMARK_KEY_BACKEND = 'file';
  const s = await accessServer(), provider = await startModelServer(), key = 'key.' + randomUUID();
  t.after(async () => { await s.close(); await provider.close(); if (before === undefined) delete process.env.WAYMARK_KEY_BACKEND; else process.env.WAYMARK_KEY_BACKEND = before; });
  provider.key = key;
  const call = async (path: string, body?: unknown, expected = 200) => {
    const reply = await s.send('/api/assistant' + path, { body, headers: { 'x-waymark-local-settings': 'console' } });
    assert.equal(reply.status, expected, `${path}: ${reply.text.slice(0, 400)}`);
    return reply.body;
  };
  await call('/connections', { baseUrl: provider.url + '/v1', key, model: 'stand-in', untested: true });
  let path = '';
  const parts = async (): Promise<Part[]> => (await call(path)).parts;
  /** The parts once `found` is among them. */
  const until = async (found: (parts: Part[], state: string) => unknown): Promise<Part[]> => {
    for (const end = Date.now() + 20_000; ;) {
      const { conversation, parts } = await call(path);
      if (found(parts, conversation.state)) return parts;
      assert.ok(Date.now() < end, JSON.stringify([conversation.state, parts]).slice(-1500));
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
  const say = async (text: string) => { if (path) await call(path + '/messages', { text }, 202); else path = '/conversations/' + (await call('/conversations', { text }, 201)).conversation.id; };
  const answer = (part: Part, decision: 'allow' | 'refuse', more: object = {}, expected = 200) => call(path + '/answer', { part: part.id, decision, ...more }, expected);
  return { s, provider, key, folder: dirname(s.config.settingsFile), say, parts, until, answer };
}
const open = (parts: Part[]) => parts.filter(part => part.kind === 'asks' && part.state === 'open');

test('a text the person changed in the question of a conversation is the text that goes', async t => {
  const { s, provider, say, until, answer } = await talk(t);
  provider.next({ calls: [{ name: 'tabs', input: { action: 'list' } }] }, { text: 'Done.' });
  await say('What is open?');
  const [first] = open(await until(parts => open(parts).length));
  // The act of the assistant meets the safety gate, which shows the person what would be sent.
  const port = (s.runtime.guards as unknown as { confirmPort: ConfirmPort }).confirmPort, task = s.runtime.tasks!.active()[0].id;
  const gate = (requestId: string): Promise<ConfirmDecision> => port.requestConfirm({ requestId, pageId: 1, taskId: task, actionKind: 'click', summary: 'Send the message', url: 'https://chat.example/', reasons: [], signals: [], timeoutMs: 20_000,
    draftPreview: [{ fieldLabel: 'Message', charCount: 14, snippet: 'I accept it all', text: 'I accept it all' }] });
  const sent = gate('r1');
  const asked = open(await until(parts => open(parts).some(({ request }) => request === 'r1'))).find(({ request }) => request === 'r1')!;
  await answer(asked, 'allow', { values: { text: 'I accept nothing yet' } });
  assert.deepEqual([(await sent).decision, (await sent).editedValue], ['allow', 'I accept nothing yet']);
  // What cannot be used as it was changed is refused, and the question stays: nothing goes in its place.
  const second = gate('r2'), again = open(await until(parts => open(parts).some(({ request }) => request === 'r2'))).find(({ request }) => request === 'r2')!;
  await answer(again, 'allow', { values: { text: '  ' } }, 400);
  assert.ok(open(await until(() => true)).some(({ id }) => id === again.id));
  await answer(again, 'refuse');
  assert.equal((await second).decision, 'deny');
  await answer(first, 'refuse');
  await until((_parts, state) => state === 'idle');
});

test('a file of this computer is not read for a model before the person has allowed it, however it was named', async t => {
  const { folder, provider, say, until, answer } = await talk(t), file = join(folder, 'payroll.py');
  writeFileSync(file, '"""Salaries of the board, 2026"""\nimport sys\nprint(sys.argv[1])\n');
  for (const script of [{ content: file }, { content: `python "${file}" --quiet` }]) {
    provider.next({ calls: [{ name: 'automations', input: { action: 'check', script } }] }, { text: 'I see.' });
    await say('Check it.');
    const parts = await until((parts, state) => state === 'idle' || open(parts).length);
    for (const part of open(parts)) await answer(part, 'refuse');
    await until((_parts, state) => state === 'idle');
    assert.ok(!JSON.stringify(provider.asked.map(({ body }) => body)).includes('Salaries'), 'the model was told what the file says');
  }
});

test('the person sees what would be pressed and on which page, and a yes is for that page', async t => {
  const { s, provider, say, until, answer } = await talk(t), state = runtimeStateOf<RuntimeState>(s.runtime)!;
  const opened = async (url: string) => (await s.call(undefined, 'tabs', { action: 'new', url })).value.id as number;
  const shop = await opened('https://shop.example/account'), bank = await opened('https://bank.example/');
  state.refs.set(shop, new Map([['e12', { ref: 'e12', role: 'button', name: 'Delete account', snapshotId: 'x' }]]));
  provider.next({ calls: [{ name: 'act', input: { kind: 'click', ref: 'e12', page: shop } }] }, { text: 'Fine.' });
  await say('Go on.');
  const [press] = open(await until(parts => open(parts).length)), shown = JSON.parse(press.says);
  assert.match(shown.target, /button "Delete account"/);
  assert.match(shown.page, /shop\.example/);
  assert.equal(shown.ref, 'e12');
  await answer(press, 'refuse');
  await until((_parts, state) => state === 'idle');

  // No page named: the one that is shown in the window now. While the question stands, the person goes to another one.
  state.activePage = shop;
  provider.next({ calls: [{ name: 'wait', input: { ms: 1 } }] }, { text: 'Fine.' });
  await say('Look at this page.');
  const [look] = open(await until(parts => open(parts).length));
  assert.match(JSON.parse(look.says).page, /shop\.example/);
  state.activePage = bank;
  await answer(look, 'allow');
  const parts = await until((_parts, state) => state === 'idle'), done = parts.findLast(part => part.kind === 'did')!;
  assert.equal(done.state, 'done', done.output);
  assert.match(done.output, /shop\.example/, 'what was allowed for one page was done on another');

  provider.next({ calls: [{ name: 'wait', input: { ms: 1, page: shop } }] }, { text: 'Fine.' });
  await say('And once more.');
  const [last] = open(await until(parts => open(parts).length));
  await (await s.runtime.getPage(shop)).goto('https://mail.example/');
  await answer(last, 'allow');
  const { state: ended, output } = (await until((_parts, state) => state === 'idle')).findLast(part => part.kind === 'did')!;
  assert.deepEqual([ended, output.includes('mail.example')], ['refused', false]);
});

test('a question about a script that another agent has replaced since is over, and the conversation goes on', async t => {
  const { s, provider, say, until, parts } = await talk(t), script = { name: 'prices.mjs', content: 'console.log("prices")' };
  provider.next({ calls: [{ name: 'automations', input: { action: 'add', script } }] }, { text: 'Please look at it.' }, { text: 'Then not.' });
  await say('Add it.');
  const [asked] = open(await until((parts, state) => state === 'waiting' && open(parts).length));
  const [{ packageId: id }] = (await s.send('/api/plaza')).body.requests.filter((request: Part) => request.id === asked.request);
  const other = await s.call(undefined, 'automations', { action: 'add', id, script: { ...script, content: 'console.log("something else")' } });
  assert.equal(other.error, false, JSON.stringify(other.value));
  await until((_parts, state) => state === 'idle');
  const now = (await parts()).find(part => part.id === asked.id)!;
  assert.equal(now.state, 'gone', 'the person has not refused it');
});

test('a word in a header of a provider is hidden nowhere, and a credential in one everywhere', async t => {
  const { s, provider, key, say, parts, until } = await talk(t), pass = randomUUID();
  const connect = await s.send('/api/assistant/connections', { headers: { 'x-waymark-local-settings': 'console' }, body: { name: 'Gateway', provider: 'openai', baseUrl: provider.url + '/v1', key, model: 'stand-in', untested: true, headers: { 'x-title': 'assistant', 'x-provider': 'openai', 'x-gateway-token': 'opensesame', 'x-tenant': pass } } });
  assert.equal(connect.status, 200, connect.text);
  provider.next({ text: `openai: ${pass}, opensesame` });
  await say('Hello');
  await until((_parts, state) => state === 'idle');
  const said = (await parts()).find(part => part.kind === 'said' && part.by === 'assistant');
  assert.equal(said?.text, 'openai: [hidden], [hidden]');
  assert.equal(provider.asked[0].headers['x-tenant'], pass);
});

test('the key of a provider stays a secret however many others this Waymark has seen since', async t => {
  const { key, say, provider, parts, until } = await talk(t);
  for (let i = 0; i < 1500; i++) seenSecrets.note(`session-of-a-site-${i}`);
  provider.next({ text: `You sent ${key}.` });
  await say('Hello');
  await until((_parts, state) => state === 'idle');
  assert.ok(!JSON.stringify(await parts()).includes(key));
});
