import assert from 'node:assert/strict';
import test from 'node:test';
import { accessServer } from './fixtures/accessServer.js';

test('a request that no route takes, or that cannot be read, is refused in words a program can read', async t => {
  const s = await accessServer();
  t.after(() => s.close());
  const json = { 'content-type': 'application/json' }, mcp = { ...json, accept: 'application/json, text/event-stream' };
  const ask = async (path: string, init: RequestInit = {}) => {
    const res = await fetch(s.base + path, init), text = await res.text();
    assert.match(res.headers.get('content-type')!, /^application\/json/, `${path}: ${text.slice(0, 80)}`);
    assert.doesNotMatch(text, /node_modules|\n +at /, 'no stack and no folder');
    return { status: res.status, body: JSON.parse(text) };
  };
  // What cmd.exe makes of -d '{"a": 1}'.
  const broken = await ask('/api/settings', { method: 'POST', headers: json, body: "'{a:" });
  assert.deepEqual([broken.status, broken.body.code], [400, 'USAGE']);
  assert.match(broken.body.error, /^The body is not valid JSON: /);
  const rpc = await ask('/mcp?profile=extended', { method: 'POST', headers: mcp, body: '{"jsonrpc": "2.0",' });
  assert.deepEqual([rpc.status, rpc.body.id, rpc.body.error.code], [400, null, -32700]);
  assert.equal((await ask('/api/settings', { method: 'POST', headers: json, body: JSON.stringify({ a: 'x'.repeat(2 ** 21) }) })).status, 413);
  assert.equal((await ask('/api/profiles/%zz')).status, 400);
  const unknown = await ask('/api/none/such?a=1');
  assert.deepEqual([unknown.status, unknown.body.code], [404, 'UNSUPPORTED']);
  assert.match(unknown.body.error, /^Waymark \d+\.\d+\.\d+ has no GET \/api\/none\/such\.$/);

  t.mock.method(console, 'error', () => undefined);
  s.runtime.audit.latest = async () => { throw new Error('the drive is gone'); };
  assert.deepEqual(await ask('/api/audit/events'), { status: 500, body: { error: 'the drive is gone' } });
});
