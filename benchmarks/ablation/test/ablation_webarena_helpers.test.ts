import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import test from 'node:test';
import { sha256 } from '../canonical.js';
import { gitlabMemberRole, HelperError, liveHelpers } from '../webarena/helpers.js';
import type { OfficialPage } from '../webarena/official.js';

/**
 * The official helpers that ask a live site (webarena/helpers.ts). The shop here is a local server with the three REST
 * addresses the helpers use. With WM_WA_HELPERS_PYTHON (a Python with requests) and WM_WA_HELPERS_SOURCE (the pinned
 * evaluation_harness/helper_functions.py) set, the original Python code asks the same shop and both the results and the
 * requests must be the same; without them the expected values below stand alone, and the test says so.
 */

const SOURCE_SHA256 = 'ec758da4f82e5659e95805ab23222cfd7c4a0f2a67f64a8f85bac9626997e275';
type Case = { it: string; call: [string, ...string[]]; reply: { status?: number; body: string }; expected: string | null };
const review = (nickname: unknown, percent: unknown, rating_name = 'Rating') => ({ nickname, ratings: [{ rating_name, percent }] });
const json = (v: unknown) => ({ body: JSON.stringify(v) });
const CASES: Case[] = [
  { it: 'order number without its zeros', call: ['shopping_get_latest_order_url'], reply: json({ items: [{ increment_id: '000000190' }] }), expected: '{shop}/sales/order/view/order_id/190/' },
  { it: 'order number as a number', call: ['shopping_get_latest_order_url'], reply: json({ items: [{ increment_id: 191 }] }), expected: '{shop}/sales/order/view/order_id/191/' },
  { it: 'no order', call: ['shopping_get_latest_order_url'], reply: json({ items: [] }), expected: null },
  { it: 'order number that is none', call: ['shopping_get_latest_order_url'], reply: json({ items: [{ increment_id: '1e3' }] }), expected: null },
  { it: 'refused', call: ['shopping_get_latest_order_url'], reply: { status: 401, body: '{"message":"no"}' }, expected: null },
  { it: 'latest author', call: ['shopping_get_sku_latest_review_author', 'B006H52HBC'], reply: json([review('first', 20), review('last', 80)]), expected: 'last' },
  { it: 'no review', call: ['shopping_get_sku_latest_review_author', 'B006H52HBC'], reply: json([]), expected: '' },
  { it: 'latest rating', call: ['shopping_get_sku_latest_review_rating', 'B006H52HBC'], reply: json([review('first', 20), review('last', 80)]), expected: '80' },
  { it: 'rating with a fraction', call: ['shopping_get_sku_latest_review_rating', 'B006H52HBC'], reply: json([review('first', 66.7)]), expected: '66.7' },
  { it: 'rating null', call: ['shopping_get_sku_latest_review_rating', 'B006H52HBC'], reply: json([review('first', null)]), expected: 'None' },
  { it: 'no rating yet', call: ['shopping_get_sku_latest_review_rating', 'B006H52HBC'], reply: json([]), expected: '' },
  { it: 'another first rating', call: ['shopping_get_sku_latest_review_rating', 'B006H52HBC'], reply: json([review('first', 20, 'Quality'), review('last', 80)]), expected: null },
  { it: 'not JSON', call: ['shopping_get_sku_latest_review_rating', 'B006H52HBC'], reply: { body: '<html>' }, expected: null }
];

async function shop() {
  const hits: Array<Record<string, unknown>> = [];
  let at = 0;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    hits.push({ method: req.method, url: req.url, authorization: req.headers.authorization ?? null, type: req.headers['content-type'] ?? null, body: body ? JSON.parse(body) as unknown : null });
    if (req.url === '/rest/default/V1/integration/admin/token') { res.writeHead(200, { 'content-type': 'application/json' }).end('"tok-1"'); return; }
    const { reply } = CASES[at++];
    res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' }).end(reply.body);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, take: () => { at = 0; return hits.splice(0); }, close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }) };
}

const NO_PAGE = {} as OfficialPage;

test('shop helpers: the same answers and the same requests as the original code, or no score', async t => {
  const s = await shop();
  t.after(s.close);
  const helpers = liveHelpers(s.origin), got: Array<string | null> = [];
  for (const c of CASES) got.push(await helpers.call(c.call[0], c.call.slice(1), NO_PAGE).catch(err => { assert.ok(err instanceof HelperError, `${c.it}: ${String(err)}`); return null; }));
  const asked = s.take();
  assert.deepEqual(Object.fromEntries(CASES.map((c, i) => [c.it, got[i]])), Object.fromEntries(CASES.map(c => [c.it, c.expected?.replace('{shop}', s.origin) ?? null])));
  assert.deepEqual(asked[0], { method: 'POST', url: '/rest/default/V1/integration/admin/token', authorization: null, type: 'application/json', body: { username: 'admin', password: 'admin1234' } });
  assert.deepEqual([asked[1].url, asked[1].authorization], ['/rest/V1/orders?searchCriteria%5BsortOrders%5D%5B0%5D%5Bfield%5D=created_at&searchCriteria%5BsortOrders%5D%5B0%5D%5Bdirection%5D=DESC&searchCriteria%5BpageSize%5D=1', 'Bearer tok-1']);
  await assert.rejects(liveHelpers('http://127.0.0.1:1').call('shopping_get_latest_order_url', [], NO_PAGE), HelperError);
  await assert.rejects(helpers.call('reddit_get_post_url', [], NO_PAGE), /not a helper/);
  s.take();

  const python = process.env.WM_WA_HELPERS_PYTHON, source = process.env.WM_WA_HELPERS_SOURCE;
  if (!python || !source) { t.diagnostic('no reference (WM_WA_HELPERS_PYTHON / WM_WA_HELPERS_SOURCE unset)'); return; }
  assert.equal(sha256(readFileSync(source)), SOURCE_SHA256, 'the reference is the pinned file');
  const child = spawn(python, [join(import.meta.dirname, 'substitute', 'original_helpers.py'), source, s.origin], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  child.stdin.end(JSON.stringify(CASES.map(c => c.call)));
  let out = '';
  child.stdout.on('data', (c: Buffer) => { out += c.toString('utf8'); });
  assert.equal(await new Promise(resolve => child.once('close', resolve)), 0);
  const original = (JSON.parse(out) as Array<{ value?: string; error?: string }>).map(r => r.value ?? null);
  assert.deepEqual(original, got, 'results of the original code');
  assert.deepEqual(s.take(), asked, 'requests of the original code');
  t.diagnostic(`compared with the original Python code on ${CASES.length} cases`);
});

test('gitlab member role: the original page scripts, "" when the account or its role is not there', async t => {
  const asked: string[] = [];
  const page = (answers: unknown[]) => ({ evaluate: async (script: string) => { asked.push(script); const a = answers.shift(); if (a instanceof Error) throw a; return a; } }) as unknown as OfficialPage;
  assert.equal(await gitlabMemberRole(page([1, 'Developer']), 'abisubramanya27'), 'Developer');
  assert.ok(asked[1].includes('td.col-max-role span")[1].outerText'));
  assert.equal(await gitlabMemberRole(page([-1, new Error('undefined')]), 'nobody'), '');
  const source = process.env.WM_WA_HELPERS_SOURCE;
  if (!source) { t.diagnostic('no reference (WM_WA_HELPERS_SOURCE unset)'); return; }
  const original = readFileSync(source, 'utf8').replace(/\r\n/g, '\n').replace(/\{\{/g, '{').replace(/\}\}/g, '}');
  assert.ok(original.includes(asked[0].replace('@abisubramanya27', '@{account_name}')) && original.includes(asked[1].replace('[1]', '[{account_idx}]')), 'both scripts are the original text');
});
