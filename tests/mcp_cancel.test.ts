import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { accessServer } from './fixtures/accessServer.js';

// Calls that their client no longer waits for: cancelled (a person pressed stop, its own time was over) or cut off.

const MATCHED = /"matched": true/;
const waited = (answer: any): number => Number(/"waitedMs": (\d+)/.exec(answer.result.content[0].text)?.[1]);
const HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

/** A client with a session, and a tab to wait in. */
async function connected(t: TestContext) {
  const s = await accessServer();
  t.after(() => s.close());
  const send = (body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal) => fetch(`${s.base}/mcp`, { method: 'POST', headers: { ...HEADERS, ...headers }, body: JSON.stringify(body), signal });
  const begun = await send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'cancels', version: '1' } } });
  await begun.text();
  const post = (body: unknown, signal?: AbortSignal) => send(body, { 'mcp-session-id': begun.headers.get('mcp-session-id')!, 'mcp-protocol-version': '2025-03-26' }, signal);
  const call = (id: number | string, name: string, args: unknown) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  const answers = async (reply: Response) => [...(await reply.text()).matchAll(/^data: (.+)$/gm)].map(([, data]) => JSON.parse(data));
  await answers(await post(call('open', 'navigate', { url: 'https://a.test/' })));
  for (const page of s.context.tabs) page.waitForTimeout = async (ms = 0) => { await sleep(ms, undefined, { ref: false }); };
  const wait = (id: number | string, ms: number) => call(id, 'wait', { ms });
  const cancel = async (requestId: number | string) => { const { status } = await post({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId, reason: 'stop' } }); assert.equal(status, 202); };
  /** What arrives until the stream ends; undefined when it is still open after `ms`. */
  const within = async (reply: Response, ms = 3000) => Promise.race([answers(reply), sleep(ms, undefined, { ref: false })]);
  return { post, wait, cancel, answers, within };
}

test('a cancelled call lets go of its connection, and its id can be used again', async t => {
  const { post, wait, cancel, within, answers } = await connected(t);
  for (const id of [5, 'five']) {
    const reply = await post(wait(id, 60_000));
    await cancel(id);
    assert.deepEqual(await within(reply), [], 'the stream ends, without an answer');
  }
  const [again] = await answers(await post(wait(5, 10)));
  assert.equal(again.id, 5);
  assert.match(again.result.content[0].text, MATCHED);
});

test('a cancelled call in a batch does not keep the stream of the others open', async t => {
  const { post, wait, cancel, within } = await connected(t);
  const reply = await post([wait(1, 60_000), wait(2, 700)]);
  await cancel(1);
  const got = await within(reply);
  assert.ok(got, 'the stream ends with its last answer');
  assert.match(got.find(item => item.id === 2)?.result.content[0].text, MATCHED);
});

test('with one id in use twice a cancellation ends the call it can only mean, and none when it could be either', async t => {
  const { post, wait, cancel, within } = await connected(t);
  const [first, second] = [await post(wait(7, 900)), await post(wait(7, 1100))];
  await cancel(7);
  for (const reply of [first, second]) assert.match((await within(reply))![0].result.content[0].text, MATCHED, 'nobody loses the answer to a call that another client cancelled');

  const [short, long] = [await post(wait(8, 100)), await post(wait(8, 60_000))];
  assert.equal((await within(short))!.length, 1);
  await cancel(8);
  assert.deepEqual(await within(long), [], 'one is left, so it is the one that is meant');
});

test('the late answer to a call whose connection is gone is not the answer to the next call with the same id', async t => {
  const { post, wait, within } = await connected(t);
  const gone = new AbortController();
  await post(wait(1, 600), gone.signal);
  gone.abort();
  await sleep(100);
  const [answer] = (await within(await post(wait(1, 1500))))!;
  assert.equal(answer.id, 1);
  assert.ok(waited(answer) >= 1400, `it waited 1500 ms, not ${waited(answer)}`);
});
