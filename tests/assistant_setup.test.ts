import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { accessServer } from './fixtures/accessServer.js';
import { startModelServer, type ModelServer, type Reply } from './fixtures/modelServer.js';

/** Connecting a model and talking with it as the page does it, over HTTP, with a provider that runs here. */

const PONG: Reply = { calls: [{ name: 'waymark_ping', input: { word: 'ping' } }] };
let server: Awaited<ReturnType<typeof accessServer>>, model: ModelServer;
const backend = process.env.WAYMARK_KEY_BACKEND;
before(async () => { process.env.WAYMARK_KEY_BACKEND = 'file'; [server, model] = [await accessServer(), await startModelServer()]; });
after(async () => { await server.close(); await model.close(); if (backend === undefined) delete process.env.WAYMARK_KEY_BACKEND; else process.env.WAYMARK_KEY_BACKEND = backend; });
beforeEach(() => { model.key = undefined; model.list = { data: [{ id: 'stand-in', created: 1 }] }; model.asked.length = 0; model.think(({ tools }) => tools.includes('waymark_ping') ? PONG : { text: 'Fine.' }); });

const newKey = () => `sk-${randomUUID()}`;
async function call(path: string, body?: unknown, method?: string): Promise<{ status: number; body: any }> {
  const { status, body: answer } = await server.send(`/api/assistant${path}`, { body, method, headers: { 'x-waymark-local-settings': 'console' } });
  return { status, body: answer };
}
async function connect(more: Record<string, unknown> = {}): Promise<any> {
  const { status, body } = await call('/connections', { baseUrl: `${model.url}/v1`, key: newKey(), ...more });
  assert.equal(status, 200, JSON.stringify(body));
  return body.connection;
}
/** What the page shows once nothing goes on any more. */
async function settled(id: string): Promise<{ conversation: any; parts: any[] }> {
  for (let i = 0; ; i++) {
    const { body } = await call(`/conversations/${id}`);
    if (body.conversation.state !== 'working' || i > 300) return body;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
async function talk(text: string, more: Record<string, unknown> = {}) { const { status, body } = await call('/conversations', { text, ...more }); assert.equal(status, 201, JSON.stringify(body)); return await settled(body.conversation.id); }

test('a model on this computer that was loaded again with more room is used as it is now', async () => {
  model.list = { data: [{ id: 'stand-in', context_length: 4096 }] };
  const { id: connection } = await connect();
  const { conversation, parts } = await talk('Hello', { connection });
  assert.equal(parts.at(-1).reason, 'TOO_SMALL', JSON.stringify(parts.at(-1)));
  model.list = { data: [{ id: 'stand-in', context_length: 65_536 }] };
  assert.equal((await call(`/conversations/${conversation.id}/again`, {})).status, 202);
  assert.equal((await settled(conversation.id)).parts.at(-1).text, 'Fine.');
  assert.match((await call(`/conversations/${conversation.id}?after=3`)).body.epoch, /^[0-9a-f]{12}$/, 'a page knows whose numbers these are');
});

test('a model that answers the test of its connection in words still gets its tools', async () => {
  model.think(({ tools }) => tools.includes('waymark_ping') ? { text: 'pong' } : { text: 'Fine.' });
  const { id: connection } = await connect();
  await talk('Hello', { connection });
  assert.ok(model.asked.at(-1)!.tools.includes('automations'), model.asked.at(-1)!.tools.join());
  // Its list may say otherwise than what it does.
  model.list = { data: [{ id: 'stand-in', features: ['cache'] }] };
  model.think(({ tools }) => tools.includes('waymark_ping') ? PONG : { text: 'Fine.' });
  await talk('Hello', { connection: (await connect()).id });
  assert.ok(model.asked.at(-1)!.tools.length, 'a call that was seen counts for more than a list');
});

const pasted = async (text: string): Promise<string> => (await call('/connections/recognise', { text })).body.ticket;

test('an address that is typed is read like one that is pasted', async () => {
  const host = new URL(model.url).host;
  for (const baseUrl of [`${model.url}/v1/chat/completions`, `${model.url}/v1/`, model.url, `${model.url}/v1/models`, `${host}/v1`, ` ${model.url}/v1 `]) {
    const { status, body } = await call('/connections', { ticket: await pasted(newKey()), pick: 0, baseUrl, model: 'stand-in' });
    assert.equal(status, 200, `${baseUrl}: ${JSON.stringify(body)}`);
    assert.equal(body.connection.baseUrl, `${model.url}/v1`, baseUrl);
  }
  // The version that is missing is found as well when a kept connection is changed.
  const { id } = await connect();
  assert.equal((await call('/connections', { id, baseUrl: model.url })).body.connection?.baseUrl, `${model.url}/v1`);
  for (const [baseUrl, reason] of [['http://models.example/v1', 'ADDRESS_NOT_SAFE'], ['https://me:secret@models.example/v1', 'ADDRESS_NOT_SAFE'], ['my provider', 'ADDRESS']])
    assert.equal((await call('/connections/test', { baseUrl, key: newKey() })).body.reason, reason);
});

test('a wrong guess is corrected by the address alone, and a key that was kept still goes nowhere else', async () => {
  // A site that hands on Claude gives keys that look like those of Anthropic.
  const key = `sk-ant-api03-${'aB3dE5gH7jK9'.repeat(7)}`, ticket = await pasted(key);
  const { status, body } = await call('/connections', { ticket, pick: 0, provider: 'anthropic', baseUrl: `${model.url}/v1`, model: 'stand-in' });
  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual([body.connection.provider, body.connection.name], ['other', new URL(model.url).host], 'it is not said to be from Anthropic');
  assert.ok(model.asked.every(({ headers }) => (headers.authorization ?? headers['x-api-key'])!.includes(key)));
  assert.equal((await call('/connections', { ticket: await pasted(`https://wrong.example/v1 ${key}`), pick: 0, baseUrl: `${model.url}/v1`, model: 'stand-in' })).status, 200);
  const before = model.asked.length, other = await call('/connections', { id: body.connection.id, baseUrl: 'https://elsewhere.example/v1' });
  assert.deepEqual([other.status, other.body.reason, model.asked.length], [409, 'KEY_AGAIN', before]);
});

test('a question whether to go on is answered by going on, and holds up nothing meanwhile', async t => {
  const before = process.env.WAYMARK_ASSISTANT_STEPS;
  process.env.WAYMARK_ASSISTANT_STEPS = '1';
  t.after(() => { if (before === undefined) delete process.env.WAYMARK_ASSISTANT_STEPS; else process.env.WAYMARK_ASSISTANT_STEPS = before; });
  const { id: connection } = await connect();
  model.next({ calls: [{ name: 'automations', input: { action: 'list' } }] });
  const { conversation, parts } = await talk('Look around', { connection });
  assert.deepEqual([conversation.state, parts.at(-1).what], ['waiting', 'money']);
  // The key has run out meanwhile: a conversation that rests does not keep the old one in place.
  assert.equal((await call('/connections', { id: connection, key: newKey() })).status, 200);
  assert.equal((await call(`/conversations/${conversation.id}/messages`, { text: 'Go on' })).status, 202);
  const after = await settled(conversation.id);
  assert.equal(after.conversation.state, 'idle');
  assert.deepEqual(after.parts.slice(-3).map(({ kind, state, text }) => text ?? `${kind} ${state}`), ['asks allowed', 'Go on', 'Fine.']);
});

test('a question only a decision ends is still that', async () => {
  const { id: connection } = await connect();
  model.next({ calls: [{ name: 'tabs', input: { action: 'list' } }] });
  const { conversation, parts } = await talk('What is open?', { connection });
  assert.equal(parts.at(-1).what, 'confirm');
  const said = await call(`/conversations/${conversation.id}/messages`, { text: 'Go on' });
  assert.deepEqual([said.status, said.body.reason], [409, 'QUESTION_OPEN']);
  assert.deepEqual([(await call('/connections', { id: connection, key: newKey() })).body.reason], ['IN_USE'], 'its turn is under way');
  await call(`/conversations/${conversation.id}/stop`, {});
});

test('a word in the place of a key, and what an app calls itself, are no secrets', async () => {
  // As the documentation of Ollama has it. The name of the provider is the same word.
  model.list = { data: [{ id: 'stand-in' }] };
  const { status, body } = await call('/connections', { ticket: await pasted(`OPENAI_BASE_URL=${model.url}/v1\nOPENAI_API_KEY=ollama`), pick: 0, name: 'ollama at home', model: 'stand-in', headers: { 'x-title': 'Research', 'http-referer': 'https://app.example/', 'x-team-token': 'tangerine' } });
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(model.asked.at(-1)!.headers.authorization, 'Bearer ollama');
  const { parts } = await talk('Research how ollama is set up, see https://app.example/');
  assert.equal(parts[0].text, 'Research how ollama is set up, see https://app.example/');
  assert.equal(parts.at(-1).text, 'Fine.');
  assert.equal((await call('/conversations', { text: 'What is tangerine?' })).body.reason, 'SECRET_IN_MESSAGE', 'what a header calls a token is one');
});
