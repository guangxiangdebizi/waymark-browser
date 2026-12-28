import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { targetOf } from '../src/core/plaza/addresses.js';
import { builtinSitePacks } from '../src/ecosystem/packTargets.js';
import { readTarget, type CollectPage } from '../src/ecosystem/collect/read.js';
import type { Row } from '../src/ecosystem/collect/store.js';

const edges: Record<string, Row[]> = JSON.parse(readFileSync(new URL('./fixtures/chart-edges.json', import.meta.url), 'utf8'));
for (const [site, samples] of Object.entries(edges)) test('#343 dated public list edges and gaps: ' + site, async () => {
  const pack = builtinSitePacks('site.' + site)!;
  const read = (answers: Row[], date?: string, status = 200) => {
    const page: CollectPage = { screenshot: async () => undefined, look: async ask => ({ url: ask.url, status,
      held: [{ answers }, { answers: date ? [{ date }] : [] }] }) };
    return readTarget(page, pack, targetOf(pack, 'hot.list', {}, 'list'), 30000);
  };
  const date = site === '36kr.com' ? 'https://36kr.com/hot-list/renqi/2026-12-27/1' : '2026.12.27';
  const result = await read(samples, date);
  assert.equal(result.kind, 'read');
  assert.deepEqual(result.rows.map(row => row.url), samples.map(item => item.url));
  assert.deepEqual(result.rows.map(row => row.title), samples.map(item => String(item.title).replace(/[【】]/g, '')));
  if (site === 'cls.cn') assert.equal(result.rows[0].comments, 0);
  if (site !== 'samr.gov.cn') assert.equal((await read(samples)).kind, 'unread');
  assert.equal((await read([], date)).kind, 'unread');
  assert.equal((await read(samples.slice(0, 1), date)).kind, 'unread', 'a single teaser does not establish two distinct list edges');
  assert.equal((await read([{ title: 'sign in' }], date)).kind, 'unread');
  assert.equal((await read(samples, date, 403)).kind, 'refused');
});
