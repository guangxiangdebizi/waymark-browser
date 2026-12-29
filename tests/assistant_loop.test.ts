import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { Assistant } from '../src/assistant/Assistant.js';
import { messagesOf } from '../src/assistant/context.js';
import type { Conversation, Did, Part } from '../src/assistant/parts.js';
import type { AssistantSettings, NewAsk, Ports, Ready, ToolOutcome } from '../src/assistant/ports.js';
import { ConversationStore } from '../src/assistant/store.js';
import type { ModelApi, ToolSpec } from '../src/assistant/types.js';
import { startModelServer, type ModelServer } from './fixtures/modelServer.js';
import { removeDir } from './fixtures/removeDir.js';

/** The assistant at work, with a model that runs in this test and tools that only write down what was asked of them. */

let model: ModelServer, root: string;
before(async () => { model = await startModelServer(); });
after(() => model.close());
beforeEach(t => { root = mkdtempSync(join(tmpdir(), 'waymark-assistant-')); (t as { after(fn: () => unknown): void }).after(() => removeDir(root)); model.asked.length = 0; model.think(() => ({ text: 'ok' })); });

const TOOLS: ToolSpec[] = ['look', 'write'].map(name => ({ name, description: name, inputSchema: { type: 'object', properties: { page: { type: 'integer' } } } }));
type Act = (name: string, input: Record<string, unknown>, signal: AbortSignal) => ToolOutcome | Promise<ToolOutcome>;

function made({ act = () => ({ text: '{"ok":true}' }), api = 'openai-chat', settings = {}, ready = {}, ports = {} }: { act?: Act; api?: ModelApi; settings?: Partial<AssistantSettings>; ready?: Partial<Ready>; ports?: Partial<Ports> } = {}) {
  const done: string[] = [], tools = [...TOOLS];
  const store = new ConversationStore(join(root, 'assistant'), { scrub: text => text.replaceAll('hunter2', '••••'), keepDays: () => 0 });
  const connection = { api, baseUrl: api === 'anthropic' ? model.url : `${model.url}/v1`, key: 'sk-invented-0123456789', headers: {}, provider: 'other', name: 'Stand-in' };
  const assistant = new Assistant(store, {
    fetch, patience: { silenceMs: 5000, pausesMs: [10, 10], longestMs: 1000 }, settings: () => ({ steps: 50, contextTokens: 100_000, resultChars: 20_000, ...settings }),
    ready: (id, name) => ({ id: id ?? 'k_1', connection, model: name ?? 'stand-in', ...ready }), system: () => 'You are a test.', around: () => '[Waymark: now]',
    toolbox: async () => ({ tools: async () => tools, call: async (name, input, signal) => { done.push(`${name} ${JSON.stringify(input)}`); return await act(name, input, signal); }, close: async () => undefined }), ...ports
  });
  /** At rest, in the state it should have come to. */
  const settled = async (one: Conversation, state: Conversation['state']) => {
    for (let i = 0; i < 1000 && (assistant.working(one.id) || one.state !== state); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(one.state, state, shape(one.parts).join(' | '));
    return one;
  };
  return { assistant, store, done, tools, settled };
}
const shape = (parts: readonly Part[]) => parts.map(part => part.kind === 'said' ? `${part.by}: ${part.text}` : part.kind === 'did' ? `${part.tool} ${part.state}` : part.kind === 'asks' ? `asks ${part.what} ${part.state}` : part.kind === 'note' ? `note ${part.code}` : part.kind === 'trouble' ? `trouble ${part.reason}` : `${part.kind}: ${part.text}`);

test('it asks, does what the model wants in its order, and answers; the numbers only grow', async () => {
  const { assistant, store, done, settled } = made({ act: (_name, input) => ({ text: JSON.stringify({ url: `https://shop.example/p/${input.page}`, title: `Mouse ${input.page}`, page: input.page }) }) });
  model.next({ text: 'I look.', calls: [{ name: 'look', input: { page: 1 } }, { name: 'look', input: { page: 2 } }] }, { text: 'Both cost 12 €.', usage: { input: 2000, output: 30 } });
  const numbers: number[] = [];
  store.on('change', ({ seq }) => numbers.push(seq));
  const one = await settled(await assistant.start({ text: 'What do these two cost?\nPlease.' }), 'idle');
  assert.equal(one.title, 'What do these two cost?');
  assert.deepEqual(shape(one.parts), ['person: What do these two cost?\nPlease.', 'assistant: I look.', 'look done', 'look done', 'assistant: Both cost 12 €.']);
  assert.deepEqual(done, ['look {"page":1}', 'look {"page":2}']);
  assert.deepEqual((one.parts[2] as Did).about, { site: 'shop.example', title: 'Mouse 1', page: 1 });
  assert.deepEqual(numbers, numbers.toSorted((a, b) => a - b));
  assert.equal(new Set(one.parts.map(({ seq }) => seq)).size, one.parts.length);
  assert.deepEqual([one.usage.calls, one.usage.output, one.room], [2, 40, 0.02]);
  assert.match(model.asked[0].said, /^\[Waymark: now\]\n\nWhat do these two cost\?/);
  assert.deepEqual((await store.whole(one.id, 'p3'))!.input, { page: 1 });
});

for (const api of ['openai-chat', 'openai-responses', 'anthropic'] as const) test(`${api}: many rounds, words said meanwhile and thoughts stay one conversation the provider takes`, async () => {
  let say: (() => void) | undefined;
  const { assistant, settled, done } = made({ api, act: (_name, { page }) => { if (page === 2) say?.(); return { text: `{"page":${page}}` }; } });
  model.think(({ results }, turn) => turn < 4 ? { thought: `Step ${turn}`, calls: [{ name: 'look', input: { page: turn } }] } : { thought: 'Now I know', text: `Seen ${results.length}` });
  const one = await assistant.start({ text: 'Look at all' });
  say = () => { assistant.say(one, 'And page nine, please'); };
  await settled(one, 'idle');
  assert.deepEqual(done.length, 4);
  assert.equal(model.asked.at(-1)!.said.includes('And page nine, please'), true);
  assert.equal(model.asked.length, 5, 'nothing was refused: every call has its result, every thought its place');
  assert.deepEqual(shape(one.parts).filter(line => line.startsWith('person')), ['person: Look at all', 'person: And page nine, please']);
  assistant.say(one, 'Thanks');
  await settled(one, 'idle');
  assert.equal(one.state, 'idle');
});

test('a stop ends a call that runs and an answer that grows, keeps what was done, and it can go on', async () => {
  let running = () => undefined as void;
  const inside = new Promise<void>(resolve => { running = resolve; });
  const { assistant, settled, done } = made({ act: (name, _input, signal) => name === 'write' ? new Promise((_resolve, reject) => { running(); signal.addEventListener('abort', () => reject(signal.reason as Error)); }) : { text: 'seen' } });
  model.next({ calls: [{ name: 'look', input: { page: 1 } }, { name: 'write', input: { page: 2 } }, { name: 'look', input: { page: 3 } }] });
  const one = await assistant.start({ text: 'Go' });
  await inside;
  await assistant.stop(one);
  assert.equal(one.state, 'stopped');
  assert.deepEqual(shape(one.parts), ['person: Go', 'look done', 'write stopped', 'note stopped']);
  model.next({ text: 'I go on.' });
  assistant.again(one);
  await settled(one, 'idle');
  assert.deepEqual(done, ['look {"page":1}', 'write {"page":2}'], 'what was stopped is not done again by itself');
  assert.deepEqual(model.asked.at(-1)!.results.map(text => text.slice(0, 24)), ['seen', 'The person stopped this ', 'This was not run.']);

  model.next({ text: 'word '.repeat(300), everyMs: 5 }, { text: 'and the rest' });
  assistant.say(one, 'Tell me a lot');
  while (one.parts.at(-1)!.kind !== 'said' || !(one.parts.at(-1) as { text: string }).text.includes('word word')) await new Promise(resolve => setTimeout(resolve, 5));
  await assistant.stop(one);
  assert.ok(one.parts.every(part => !('done' in part) || part.done));
  assistant.again(one);
  await settled(one, 'idle');
  assert.match(JSON.stringify(model.asked.at(-1)!.body), /word word.*\[Go on\.\]/, 'the model knows how far it came');
});

test('after an end in the middle nothing is repeated by itself: the call that ran is told as uncertain', async () => {
  const first = made({ act: name => name === 'write' ? new Promise(() => undefined) : { text: 'seen' } });
  model.next({ calls: [{ name: 'look', input: { page: 1 } }, { name: 'write', input: { page: 2 } }] });
  const { id } = await first.assistant.start({ text: 'Go, the password is hunter2' });
  const file = join(root, 'assistant', id, 'conversation.json');
  while (!/"write","action":null,"state":"running"/.test((() => { try { return readFileSync(file, 'utf8'); } catch { return ''; } })())) await new Promise(resolve => setTimeout(resolve, 10));
  assert.doesNotMatch(readFileSync(file, 'utf8'), /hunter2/, 'a secret is not written');
  // Another process: nothing of the first one is asked.
  const second = made();
  await second.assistant.recover();
  const one = (await second.store.open(id))!;
  assert.equal(one.state, 'trouble');
  assert.deepEqual(shape(one.parts), ['person: Go, the password is ••••', 'look done', 'write stopped', 'trouble RESTARTED']);
  assert.deepEqual((one.parts.at(-1) as { helps: unknown }).helps, [{ do: 'again' }]);
  model.next({ text: 'I look first whether it was written.' });
  second.assistant.again(one);
  await second.settled(one, 'idle');
  assert.deepEqual(second.done, []);
  assert.match(model.asked.at(-1)!.results[1], /may have been done, in part or whole/);
});

test('a failed disk write blocks a tool before it can act', async () => {
  const { assistant, store, settled, done } = made();
  model.next({ calls: [{ name: 'write' }] });
  store.save = async () => { throw new Error('Disk full'); };
  const one = await settled(await assistant.start({ text: 'Try to write.' }), 'trouble');
  assert.deepEqual(done, []);
  assert.equal(one.parts.find(p => p.kind === 'did')?.state, 'stopped');
  await assistant.close();
});

test('refusals become a part with a next step, and going on starts where it was', async () => {
  const { assistant, settled } = made();
  model.next({ calls: [{ name: 'look', input: { page: 1 } }] }, { error: { status: 402, body: { error: { message: 'Insufficient Balance' } } } });
  const one = await settled(await assistant.start({ text: 'Go' }), 'trouble');
  const trouble = one.parts.at(-1)!;
  assert.ok(trouble.kind === 'trouble' && trouble.reason === 'NO_CREDIT' && trouble.message === 'Stand-in: Insufficient Balance (402)');
  model.next({ text: 'There it is.' });
  assistant.again(one);
  await settled(one, 'idle');
  assert.equal(shape(one.parts).at(-1), 'assistant: There it is.');
  const nobody = made({ ports: { ready: () => undefined } }), alone = await nobody.settled(await nobody.assistant.start({ text: 'Hello' }), 'trouble');
  assert.deepEqual(shape(alone.parts), ['person: Hello', 'trouble NO_CONNECTION']);
});

test('while a provider wants a pause the conversation says so, and nothing else is written', async () => {
  const { assistant, store, settled } = made(), pauses: unknown[] = [];
  store.on('change', one => { if (one.pause) pauses.push(one.pause.reason); });
  model.next({ error: { status: 429, body: { error: { message: 'Rate limit' } }, headers: { 'retry-after-ms': '50' } } }, { text: 'now' });
  const one = await settled(await assistant.start({ text: 'Go' }), 'idle');
  assert.deepEqual(pauses, ['TOO_FAST']);
  assert.equal(one.pause, undefined);
  assert.deepEqual(shape(one.parts), ['person: Go', 'assistant: now']);
});

test('after so many steps the person is asked whether it goes on', async () => {
  const { assistant, settled, done } = made({ settings: { steps: 3 }, act: (_name, { page }) => ({ text: `page ${page}` }) });
  model.think((_asked, turn) => turn < 5 ? { calls: [{ name: 'look', input: { page: turn } }] } : { text: 'Done.' });
  const one = await settled(await assistant.start({ text: 'Look at everything' }), 'waiting');
  assert.equal(done.length, 3);
  const ask = one.parts.at(-1)!;
  assert.ok(ask.kind === 'asks' && ask.what === 'money' && ask.says === '3');
  await assistant.answer(one, ask.id, 'allow');
  await settled(one, 'idle');
  assert.equal(done.length, 5);
  model.think((_asked, turn) => ({ calls: [{ name: 'look', input: { page: turn } }] }));
  const two = await settled(await assistant.start({ text: 'Again' }), 'waiting');
  await assistant.answer(two, two.parts.at(-1)!.id, 'refuse');
  assert.equal(two.state, 'idle');
});

test('the same call with the same answer is noticed: first the model is told, then it ends', async () => {
  const { assistant, settled, done } = made({ act: () => ({ text: 'nothing new' }) });
  model.think(() => ({ calls: [{ name: 'look', input: { page: 1 } }] }));
  const one = await settled(await assistant.start({ text: 'Wait for it' }), 'trouble');
  assert.equal(done.length, 6);
  assert.match(model.asked[3].results[0], /time 3 of the same call/);
  const last = one.parts.at(-1)!;
  assert.ok(last.kind === 'trouble' && last.reason === 'WENT_ROUND');
});

test('a long conversation is cut in one step: old results go, the person\'s words stay, and the thoughts of before are left out', async () => {
  const page = (n: unknown) => `page ${n} ${'words of a page '.repeat(700)}`;
  const { assistant, settled } = made({ api: 'anthropic', settings: { contextTokens: 16_000 }, act: (_name, input) => ({ text: page(input.page) }) });
  model.think((asked, turn) => turn < 9 ? { thought: `T${turn}`, calls: [{ name: 'look', input: { page: turn } }], usage: { input: Math.round(JSON.stringify(asked.body).length / 3.6), output: 10 } } : { text: 'Read.' });
  const one = await settled(await assistant.start({ text: 'Remember this exactly: 4711. Then read all pages.' }), 'idle');
  assert.ok(one.shortBefore > 0 && one.plainBefore >= one.shortBefore);
  const sent = JSON.stringify(model.asked.at(-1)!.body);
  assert.match(sent, /4711/);
  assert.match(sent, /left out to save room/);
  assert.ok(sent.length < 16_000 * 3.6);
  assert.equal(shape(one.parts).at(-1), 'assistant: Read.');
  assert.ok(one.room > 0 && one.room < 1);
});

test('when that is not enough the beginning is summed up by the model, and what the person said stays word for word', async () => {
  const { assistant, settled } = made({ settings: { contextTokens: 3000, resultChars: 2000 }, act: (_name, input) => ({ text: `page ${input.page}` }) });
  model.think(({ system, said }) => system.startsWith('You sum up') ? { text: 'They want mice compared. Page 1 was read.' } : { text: `An answer of many words ${'and more '.repeat(300)}`, ...said.includes('look') && { calls: [{ name: 'look', input: { page: 1 } }] } });
  const one = await settled(await assistant.start({ text: 'First wish: only wireless ones' }), 'idle');
  for (const words of ['Second wish', 'Third wish', 'Fourth wish', 'Fifth wish']) { assistant.say(one, words); await settled(one, 'idle'); }
  assert.ok(shape(one.parts).includes('note summed-up'));
  assert.ok(one.summary!.upTo > 0);
  const [first] = messagesOf(one);
  assert.ok(first.role === 'person' && first.text.includes('They want mice compared') && first.text.includes('First wish: only wireless ones') && first.text.includes('Second wish'));
});

test('what only a person may allow stands in the conversation, and it goes on after their decision wherever it was made', async () => {
  const ask: NewAsk = { what: 'script', title: 'Prices', says: 'check.py', request: 'req_1', until: null, always: false, risk: 'code' };
  const decided: string[] = [];
  const { assistant, settled } = made({ ports: { waiting: output => (output as { pending?: boolean })?.pending ? [ask] : [], decide: async ({ request }, decision) => { decided.push(`${request} ${decision}`); } }, act: name => ({ text: name === 'write' ? '{"pending":true}' : '{"ran":true}' }) });
  model.next({ calls: [{ name: 'write' }] }, { text: 'Please allow the script.' });
  const one = await settled(await assistant.start({ text: 'Every morning' }), 'waiting');
  assert.deepEqual(shape(one.parts), ['person: Every morning', 'write done', 'asks script open', 'assistant: Please allow the script.']);
  const part = one.parts[2];
  assert.ok(part.kind === 'asks' && part.for === one.parts[1].id);
  model.next({ calls: [{ name: 'look' }] }, { text: 'It runs.' });
  await assistant.answer(one, part.id, 'allow');
  await settled(one, 'idle');
  assert.deepEqual(decided, ['req_1 allow']);
  assert.equal(shape(one.parts).at(-1), 'assistant: It runs.');
  assert.match(model.asked[2].said, /the person allowed "Prices" \(req_1\)/);

  model.next({ calls: [{ name: 'write' }] }, { text: 'Please.' }, { text: 'Then not.' });
  assistant.say(one, 'Another');
  await settled(one, 'waiting');
  const second = one.parts.findLast(item => item.kind === 'asks')!;
  assert.ok(second.kind === 'asks');
  assistant.decided(one, second, 'refused', true);
  await settled(one, 'idle');
  assert.match(model.asked.at(-1)!.said, /refused "Prices".*Do not try the same by another way/);
});

test('a question in the middle of a call makes the conversation wait, and the call says what came of it', async () => {
  const started = Promise.withResolvers<void>(), pending = Promise.withResolvers<ToolOutcome>();
  const { assistant, settled } = made({ act: () => { started.resolve(); return pending.promise; } });
  model.next({ calls: [{ name: 'write' }] }, { text: 'Sent.' });
  const one = await assistant.start({ text: 'Send it' });
  await started.promise;
  const part = assistant.ask(one, { what: 'confirm', title: 'Send', says: 'Send the message?', request: 'x', until: new Date(Date.now() + 60_000).toISOString(), always: false });
  assert.deepEqual([one.state, part.for], ['waiting', 'p2']);
  assistant.decided(one, part, 'allowed');
  assert.equal(one.state, 'working');
  pending.resolve({ text: '{"ok":true}' });
  await settled(one, 'idle');
  assert.deepEqual(shape(one.parts), ['person: Send it', 'write done', 'asks confirm allowed', 'assistant: Sent.']);
  assert.equal(model.asked.length, 2, 'the model is not told twice');
});

test('arguments that cannot be read, tools that fail and empty answers are said to the model and not guessed', async () => {
  const { assistant, settled, done } = made({ act: () => { throw new Error('The page is gone'); } });
  model.next({ raw: ['data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"a","function":{"name":"look","arguments":"{\\"page\\": "}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n'] }, { calls: [{ name: 'look', input: { page: 1 } }] }, { text: '' }, { text: 'It is gone.' });
  const one = await settled(await assistant.start({ text: 'Go' }), 'idle');
  assert.deepEqual(done, ['look {"page":1}']);
  assert.match(model.asked[1].results[0], /no valid JSON, so nothing was done/);
  assert.equal(model.asked[2].results[0], 'The page is gone');
  assert.match(model.asked[3].said, /your answer was empty/);
  assert.deepEqual(shape(one.parts), ['person: Go', 'look failed', 'look failed', 'assistant: It is gone.']);
});

test('conversations are kept as files: listed, searched, renamed by nobody else, thrown away and brought back', async () => {
  let now = Date.parse('2026-12-01T00:00:00Z');
  const open = (keepDays = 0) => new ConversationStore(join(root, 'assistant'), { scrub: text => text, keepDays: () => keepDays, now: () => now });
  const store = open(), ids: string[] = [];
  for (let i = 0; i < 35; i++) { const one = await store.create({ title: `Talk ${i}`, connection: null, model: null }); store.add(one, { kind: 'said', by: 'person', text: i === 7 ? 'about Pelikans' : 'about mice', done: true }); await store.save(one); ids.push(one.id); now += 60_000; }
  const page = await store.find();
  assert.deepEqual([page.conversations.length, page.conversations[0].title], [30, 'Talk 34']);
  assert.deepEqual((await store.find({ before: page.nextBefore })).conversations.map(({ title }) => title), ['Talk 4', 'Talk 3', 'Talk 2', 'Talk 1', 'Talk 0']);
  assert.deepEqual((await store.find({ q: 'pelikan' })).conversations.map(({ title }) => title), ['Talk 7']);
  assert.deepEqual((await store.find({ q: 'talk 12' })).conversations.map(({ title }) => title), ['Talk 12']);
  await store.remove(ids[7]);
  assert.equal(await store.open(ids[7]), undefined);
  assert.equal((await store.find({ q: 'pelikan' })).conversations.length, 0);
  await store.close();
  // The list is only a list: without it, or with a broken one, the conversations are still there.
  writeFileSync(join(root, 'assistant', 'index.json'), '{');
  const again = open();
  assert.equal((await again.find({ q: 'pelikan' })).conversations.length, 0, 'thrown away stays thrown away');
  await again.remove(ids[8]);
  now += 21 * 86_400_000;
  assert.equal((await again.restore(ids[7]))!.title, 'Talk 7');
  assert.equal((await again.find({ q: 'pelikan' })).conversations.length, 1);
  await again.close();
  now += 10 * 86_400_000;
  const later = open(20);
  await later.tidy();
  assert.equal((await later.find()).conversations.length, 1, 'those of the last twenty days, and the one that was brought back was changed then');
  assert.equal(await later.restore(ids[8]), undefined, 'after thirty days it is gone for good');
  assert.equal(await store.open('../../etc'), undefined);
});
