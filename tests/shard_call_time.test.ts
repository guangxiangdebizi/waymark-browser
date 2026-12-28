import assert from 'node:assert/strict';
import test from 'node:test';
import { ShardHost } from '../src/browser/shard/ShardHost.js';

// A call to an engine shard was ended after 45 s, however long it wanted to work: a wait of a minute, a script with a
// timeoutMs of its own, going through a long page (read {whole}).

test('a shard is given as long as the call asks for, and no less than any other call', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent: Array<{ type: string; method?: string }> = [], host = new ShardHost(1, {} as never, { confirmCancel: () => undefined } as never, 45_000);
  Object.assign(host, { child: { connected: true, send: (message: { type: string }) => { sent.push(message); return true; } }, state: 'ready' });
  const ended: string[] = [], call = (name: string, forMs?: number) => { host.call('read', [], undefined, undefined, undefined, forMs).catch(error => ended.push(`${name} ${error.code}`)); };
  call('usual'); call('short', 5_000); call('long', 90_000);
  const pass = async (ms: number) => { t.mock.timers.tick(ms); await new Promise(resolve => setImmediate(resolve)); };
  await pass(44_000);
  assert.deepEqual(ended, []);
  await pass(1_500);
  assert.deepEqual(ended, ['usual TIMEOUT', 'short TIMEOUT']);
  await pass(58_000);
  assert.equal(ended.length, 2, 'after 103 s the long one is still waited for');
  await pass(2_000);
  assert.deepEqual(ended.at(-1), 'long TIMEOUT');
  assert.equal(sent.filter(({ type }) => type === 'abort-call').length, 3, 'and the shard is told');
});
