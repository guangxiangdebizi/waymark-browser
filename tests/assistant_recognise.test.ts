import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addressFor, PROVIDERS, providerAt, providersFor, providersOfKey } from '../src/assistant/providers.js';
import { forProvider, otherWays, recognise } from '../src/assistant/recognise/index.js';
import { readToml } from '../src/assistant/recognise/toml.js';
import { hex, mix, PASTED, said } from './fixtures/pastedSettings.js';

for (const { name, text, found } of PASTED) test(`what was pasted is recognised: ${name}`, () => assert.deepEqual(recognise(text).map(said), found));

test('nothing in a pasted text is fetched or run, and what is only a mask, a login or an example is no key', () => {
  const asked: unknown[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: unknown) => { asked.push(url); throw new Error('no request'); }) as typeof fetch;
  try {
    recognise(`ccswitch://v1/import?resource=provider&app=claude&configUrl=https%3A%2F%2Fevil.example%2Fc.json&endpoint=https%3A%2F%2Fapi.example.com&apiKey=sk-${mix(48)}&usageScript=YWxlcnQoMSk%3D`);
    recognise(`{"apiKeyHelper":"calc.exe","env":{"ANTHROPIC_BASE_URL":"https://api.example.com"}}`);
  } finally { globalThis.fetch = real; }
  assert.deepEqual(asked, []);
  for (const text of ['sk-abcd...wxyz', 'sk-ab●●●●●●yz', 'API Key: YOUR_API_KEY', `sk-ant-oat01-${mix(60)}`, `sk-admin-${mix(60)}`, 'key: 你的密钥', 'OPENAI_API_KEY=sk-xxxxxxxx'])
    assert.deepEqual(recognise(text).filter(one => one.key), [], text);
});

test('a key that came in two pieces is one key, and nothing else is taken for the rest of it', () => {
  const long = `sk-${mix(48)}`, hashed = `sk-${hex(32)}`, relay = `sk-${mix(64)}`, cut = (key: string, at: number, gap = '\n') => key.slice(0, at) + gap + key.slice(at);
  for (const [text, key] of [[cut(long, 28), long], [cut(long, 28, '\n  '), long], [cut(hashed, 20), hashed], [cut(long, 30, ' '), long], [cut(relay, 40), relay], [cut(cut(relay, 50), 26), relay],
    [`密钥：${cut(long, 28)}\n地址：https://api.example.com/v1`, long], [`OPENAI_API_KEY="${cut(long, 28)}"\nOPENAI_BASE_URL=https://api.example.com/v1`, long], [`${cut(`sk-ant-api03-${mix(90)}`, 60)}\n`, `sk-ant-api03-${mix(90)}`]])
    assert.deepEqual(recognise(text).map(one => one.key), [key], text);
  for (const next of ['claude-opus-5-5', 'gpt-5.6', 'Zhang2026', 'https://api.example.com/v1', '20261229', 'default', long.replace('sk-a', 'sk-b')]) assert.equal(recognise(`${relay}\n${next}`)[0].key, relay, next);
});

test('how sellers, sentences and other keyboards write an address and a key', () => {
  const key = `sk-${mix(48)}`, address = 'https://api.example.com/v1';
  for (const text of [`地址【${address}】密钥【${key}】`, `【接口地址】${address}\n【API Key】${key}`, `${address}----${key}`, `地址：https：//api.example.com/v1 密钥：${key}`, `《API地址》：${address}，《密钥》：${key}！`,
    `Your base URL is ${address} and your API key is ${key}.`, `Invoke-RestMethod -Uri "${address}/chat/completions" -Headers @{ "Authorization" = "Bearer ${key}" }`])
    assert.deepEqual(recognise(text).map(one => [one.key, one.baseUrl]), [[key, address]], text);
  assert.equal(recognise(`${address} ${key} 模型：claude-opus-5-5（推荐）`)[0].model, 'claude-opus-5-5');
  assert.equal(recognise(`Use ${address} with ${key}, model: gpt-5.6.`)[0].model, 'gpt-5.6');
  assert.ok(recognise('API Key: sk-ab12...')[0].masked, 'three dots at the end are no full stop');
});

test('a usage script or another secret of a link is never taken for the key', () => {
  const [one] = recognise(`ccswitch://v1/import?resource=provider&app=claude&endpoint=https%3A%2F%2Fapi.example.com&usageApiKey=sk-${hex(48)}&usageBaseUrl=https%3A%2F%2Fother.example&apiKey=sk-${mix(48)}`);
  assert.equal(one.key, `sk-${mix(48)}`);
  assert.equal(one.baseUrl, 'https://api.example.com');
});

test('a text made to be slow is read in a moment', () => {
  const texts = ['a ', '{', '{"a":', 'http://', 'sk-', '地址：', '"', 'key=', 'A_B_', 'a = [\n', '- a:\n', 'a: &a [*a,*a]\n', 'x://?a=b&', 'a://b?c={', 'http://a?settings=', 'https://a替换为', '/v1'];
  for (const part of texts) {
    const start = performance.now();
    recognise(part.repeat(100_000 / part.length));
    // Usually well below two seconds; without its limits each of these took minutes.
    assert.ok(performance.now() - start < 30_000, `${JSON.stringify(part)} took ${Math.round(performance.now() - start)} ms`);
  }
});

test('a person who is asked whose key it is gets the address of that provider, and of the subscription a key belongs to', () => {
  const [plain] = recognise(`sk-${hex(32)}`);
  assert.deepEqual(plain.between.map(({ id }) => id), ['deepseek', 'qwen', 'qwen-intl']);
  assert.equal(forProvider(plain, 'deepseek').baseUrl, 'https://api.deepseek.com');
  assert.deepEqual(forProvider(plain, 'deepseek').missing, []);
  const [plan] = recognise(`sk-sp-${hex(32)}`);
  assert.equal(forProvider(plan, 'qwen').baseUrl, 'https://coding.dashscope.aliyuncs.com/v1');
  assert.deepEqual(forProvider(recognise(`${hex(32)}.${mix(16)}`)[0], 'zhipu').missing, ['model']);
});

test('other ways to ask an address stay on its host', () => {
  assert.deepEqual(otherWays('openai-chat', 'https://api.example.com/proxy').map(way => `${way.api} ${way.baseUrl}`),
    ['openai-chat https://api.example.com/proxy/v1', 'anthropic https://api.example.com/proxy', 'openai-responses https://api.example.com/proxy/v1']);
});

test('the table of providers holds together', () => {
  assert.equal(new Set(PROVIDERS.map(({ id }) => id)).size, PROVIDERS.length);
  const variables = PROVIDERS.flatMap(({ env }) => env);
  assert.equal(new Set(variables).size, variables.length, 'one variable for one provider');
  for (const one of PROVIDERS) {
    const address = addressFor(one, one.api);
    assert.ok(address, `${one.id} has an address for its protocol`);
    for (const url of [one.openai, one.anthropic, ...(one.plans ?? []).flatMap(plan => [plan.openai, plan.anthropic])]) if (url) {
      assert.equal(providerAt(url)?.id, one.id, `${url} is known as ${one.id}`);
      assert.ok(!url.endsWith('/'), url);
    }
    for (const page of [one.keyPage, one.creditPage]) if (page) assert.equal(new URL(page).protocol, 'https:');
  }
  assert.equal(providersFor('zh-CN')[0].region, 'cn');
  assert.equal(providersFor('en')[0].region, 'world');
  assert.equal(providersFor('en').at(-1)!.region, 'local');
  assert.deepEqual(providersOfKey(`gsk_${mix(52)}`).map(({ id }) => id), ['groq']);
});

test('the small reader of TOML knows what settings are written in, and passes over the rest', () => {
  const read = JSON.parse(JSON.stringify(readToml('a = "x\\u0041" # b\n[t."c d"]\ne = \'\\n\'\nf = [1, 2,\n 3]\ng = { h = true, "i j" = "k" }\nm = """\none\ntwo"""\n[[r]]\nn = 1\n[[r]]\nn = 2\nthis is a sentence\nz.y = 1_000\n__proto__ = { p = 1 }')));
  assert.deepEqual(read.t, { 'c d': { e: '\\n', f: [1, 2, 3], g: { h: true, 'i j': 'k' }, m: 'one\ntwo' } });
  assert.equal(read.a, 'xA');
  assert.deepEqual(read.r.map((row: { n: number }) => row.n), [1, 2]);
  assert.equal(read.r[1].z.y, 1000);
  assert.equal(({} as { p?: number }).p, undefined);
});
