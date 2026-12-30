import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { collectorSite, SECRETS } from './fixtures/collectorSite.js';
import { until } from './fixtures/netRuntime.js';

/**
 * The network record in the desktop app (#196): node scripts/test-electron-isolated.mjs tests/netlog_electron_e2e.ts
 * Its tabs are the app's own views on a proxy inside the process, not a browser that Waymark started.
 */
const base = process.env.WAYMARK_URL;
assert(base && new URL(base).port !== '9510');
const client = new Client({ name: 'netlog-e2e', version: '1.0' });
await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp?job=desk`)));
const call = async (name: string, args: Record<string, unknown>) => {
  const result = await client.callTool({ name, arguments: args }), text = (result.content as Array<{ text: string }>)[0].text;
  assert(!result.isError, text);
  return JSON.parse(text.startsWith('[UNTRUSTED') ? text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n[END_UNTRUSTED')) : text);
};
const post = async (path: string, body: Record<string, unknown>, headers: Record<string, string> = { 'X-Waymark-Local-Settings': '1' }) => { const response = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }); assert.ok(response.ok, `${path} ${response.status}`); return await response.json() as any; };
const record = async (body: Record<string, unknown>, headers?: Record<string, string>) => await post('/api/requests', body, headers);

const site = await collectorSite(), markers = ['xhr', 'beacon', 'frame', 'worker', 'sw', 'ws'].map(name => `${name}-marker`);
const { id: page } = await call('tabs', { action: 'new', url: `${site.url}/magic/${SECRETS.link}` });
const found = await until(async () => {
  const { requests } = await record({ action: 'requests', page, limit: 500 }) as { requests: Array<{ id: string; url: string; status?: number }> };
  return [...markers.filter(name => name !== 'sw-marker'), '/api/refused'].every(marker => requests.some(item => item.url.includes(marker))) && requests;
}).catch(async error => { throw new Error(`${error.message}\n${JSON.stringify(await record({ action: 'requests', limit: 500 }), null, 1).slice(0, 5000)}`); });
const refused = await record({ action: 'request', id: found.find(item => item.url.includes('/api/refused'))!.id });
assert.match(refused.answer.text, /device_not_trusted/);
assert.ok(!JSON.stringify(await record({ action: 'requests', limit: 500 })).includes(SECRETS.link), 'the one-time link is masked');
// #507: where AIs keep to their own tabs, the same agent by the command line gets all of its tab, the first document too, and the person everything.
const asAgent = { 'x-waymark-client': 'cli/1', 'x-waymark-agent': 'netlog-e2e', 'x-waymark-job': 'desk' }, ids = (seen: { requests: Array<{ id: string }> }) => seen.requests.map(({ id }) => id).sort();
await post('/api/settings', { forbidCrossTask: true });
await post('/api/profiles/default/open-tab', { url: `${site.url}/?of=the-person` });
await until(async () => (await record({ action: 'requests', url: 'the-person' })).total > 0);
const [ofTab, mine] = [await record({ action: 'requests', page, limit: 500 }), await record({ action: 'requests', page, limit: 500 }, asAgent)];
assert.deepEqual([ids(mine), mine.hidden], [ids(ofTab), undefined]);
assert.ok(mine.requests.some((row: { type: string }) => row.type === 'Document'));
const persons = await record({ action: 'requests', url: 'the-person' }, asAgent);
assert.equal(persons.total, 0);
assert.match(persons.hidden.why, /AIs may only use their own tabs/);
await post('/api/settings', { forbidCrossTask: false });
await call('tabs', { action: 'close', page });
await until(() => site.seen.filter(item => /leave-marker|hidden-marker/.test(item.path)).length === 2);
const left = await until(async () => ((await record({ action: 'requests', limit: 500 })).requests as Array<{ url: string }>).filter(item => /leave-marker|hidden-marker/.test(item.url)).length || undefined).catch(() => 0);
console.log(JSON.stringify({ recorded: found.length, refusedAnswer: refused.answer.text, sentWhileClosing: left }));
await client.close();
await site.close();
process.exit(0);
