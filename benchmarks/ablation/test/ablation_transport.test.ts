import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ledgerPath, readRows, ShardLedger } from '../ledger.js';
import { ProviderMeter, type CompletedRow } from '../meter.js';
import { loadPriceTable } from '../prices.js';
import { OpenAIChatProvider } from '../providers/openaiChat.js';
import { httpTransport } from '../providers/types.js';

/**
 * Review r5 §7: the fake key of the earlier meter test never went through the real transport. Here the real fetch
 * transport talks to a local HTTP stub: the key goes out in the Authorization header and nowhere else, error bodies
 * and reply text stay out of the ledger, a body cut mid-stream is a stream_cut with no usage, and a 503 that reports
 * usage keeps it.
 */

const prices = loadPriceTable(join(import.meta.dirname, '..', 'prices', '2026-12-20.json'));
const usage = { prompt_tokens: 30, completion_tokens: 5, total_tokens: 35, prompt_cache_hit_tokens: 10, prompt_cache_miss_tokens: 20 };
const body = (id: string) => JSON.stringify({ id, object: 'chat.completion', created: 1_766_500_800, model: 'deepseek-flash', choices: [{ index: 0, message: { role: 'assistant', content: 'SECRET-REPLY-TEXT' }, finish_reason: 'stop' }], usage });

test('real HTTP transport against a local stub: credentials, redaction, cut bodies and failed responses with usage', async () => {
  const seen: string[] = [];
  const script: Array<(req: IncomingMessage, res: ServerResponse) => void> = [
    (_req, res) => { res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': 'req-123' }); res.end(body('ok-1')); },
    (_req, res) => { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"error":{"message":"SECRET-SERVER-DETAIL"}}'); },
    (_req, res) => { res.writeHead(503, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id: 'busy', model: 'deepseek-flash', usage })); },
    (_req, res) => { res.writeHead(200, { 'content-type': 'application/json', 'content-length': '5000' }); res.write(body('cut').slice(0, 40)); setTimeout(() => res.socket?.destroy(), 20); }
  ];
  const server = createServer((req, res) => { seen.push(String(req.headers.authorization)); req.resume(); req.on('end', () => script.shift()!(req, res)); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  process.env.WM_ABLATION_STUB_KEY = 'sk-stub-SECRET-KEY';
  const dir = mkdtempSync(join(tmpdir(), 'wm-abl-transport-'));
  const ledger = new ShardLedger(dir), meter = new ProviderMeter(ledger, prices, () => new Date('2025-12-23T14:40:00Z'));
  const provider = new OpenAIChatProvider({ model: 'deepseek-flash', baseUrl: base, transport: httpTransport('WM_ABLATION_STUB_KEY', 5000) });
  const request = { system: 's', transcript: [{ role: 'user' as const, content: 'SECRET-PROMPT-TEXT' }], tools: [], sampling: {} };
  try {
    for (let turn = 1; turn <= 4; turn++) await meter.send(provider, request, { attempt_id: 'a', cell: 'c', turn, retry: 0, parent: null }, AbortSignal.timeout(5000)).catch(() => undefined);
  } finally { ledger.close(); server.closeAllConnections(); server.close(); delete process.env.WM_ABLATION_STUB_KEY; }
  assert.deepEqual(seen, Array(4).fill('Bearer sk-stub-SECRET-KEY'), 'the key is sent as the bearer token');
  const done = readRows<CompletedRow>(ledgerPath(dir, 'requests')).rows.filter(r => r.phase === 'completed');
  assert.deepEqual(done.map(r => [r.outcome, r.http_status, r.cost_status]), [['ok', 200, 'priced'], ['http', 500, 'usage_missing'], ['http', 503, 'priced'], ['stream_cut', 200, 'usage_missing']]);
  const text = readFileSync(ledgerPath(dir, 'requests'), 'utf8');
  for (const secret of ['sk-stub-SECRET-KEY', 'SECRET-PROMPT-TEXT', 'SECRET-REPLY-TEXT', 'SECRET-SERVER-DETAIL']) assert.ok(!text.includes(secret), `${secret} reached the ledger`);
});
