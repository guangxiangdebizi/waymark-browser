import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { targetOfLink } from '../src/core/plaza/addresses.js';
import { builtinSitePacks } from '../src/ecosystem/packTargets.js';
import { progress } from '../src/ecosystem/collect/cursor.js';
import { readTarget, type CollectPage } from '../src/ecosystem/collect/read.js';

const pack = builtinSitePacks('site.douyin.com')!;
const id = '7300000000000000001';
const target = (type: string) => targetOfLink('https://www.douyin.com/' + type + '/' + id, [pack], ['topic.works', 'work'])!;
const fixture = (main: unknown[], secondary: unknown[], ready = true): CollectPage => ({
  screenshot: async () => undefined,
  look: async ask => {
    const seen = { url: ask.url, held: [{ data: main }, { data: secondary }] };
    if (ask.cursor && !ask.cursor.on) {
      assert.equal(ask.timeoutMs, 90000);
      assert.equal(ask.enough({ ...seen, held: seen.held.slice(0, 1) }), false);
      assert.equal(ask.enough(seen), ready);
    }
    return seen;
  }
});

test('#376 replay the two public response excerpts from 2026-12-27', async () => {
  const { detail, works } = JSON.parse(readFileSync(new URL('./fixtures/music-answer.json', import.meta.url), 'utf8'));
  const read = await readTarget(fixture([works], [detail]), pack, target('music'), 120000);
  assert.equal(read.rows[0].id, '7697612177306668218');
  assert.equal(read.about?.uses, 272958);
});

test('#376 the second answer describes the track; missing use count is partial, not zero', async () => {
  const track = target('music'), items = [{ aweme_list: [{ aweme_id: 'a', desc: 'first' }] }, { aweme_list: [{ aweme_id: 'a' }, { aweme_id: 'b' }] }];
  assert.equal(track.purpose, 'topic.works');
  const read = await readTarget(fixture(items, [{ music_info: { title: 'Track', author: 'Artist', user_count: 21, duration: 34 } }]), pack, track, 120000);
  assert.deepEqual(read.rows.map(row => row.id), ['a', 'b']);
  assert.deepEqual(read.about, { name: 'Track', author: 'Artist', uses: 21, duration: 34 });
  assert.match((await readTarget(fixture(items, [], false), pack, track, 120000)).partly!, /uses/);
});

test('#376 comments must belong to this work, even when another answer arrived first', async () => {
  const comments = [{ comments: [{ cid: 'a', aweme_id: 'other', text: 'wrong' }] },
    { comments: [{ cid: 'b', aweme_id: id, text: 'first' }, { cid: 'c', aweme_id: id, text: 'second' }] }];
  const read = await readTarget(fixture([{ aweme_detail: { aweme_id: id, desc: 'video' } }], comments), pack, target('video'), 45000);
  assert.equal(read.rows.length, 1);
  assert.deepEqual((read.about?.related as { text: string }[]).map(r => r.text), ['first', 'second']);
});

test('#376 only a new cursor with an explicit continuation advances a page', () => {
  const cursor = { more: 'has_more', next: 'cursor' }, one = { has_more: 1, cursor: '1' };
  assert.equal(progress([one], cursor, 1), 'limit');
  assert.equal(progress([one], cursor, 2), 'next');
  assert.equal(progress([one, one], cursor, 2), 'repeated');
  assert.equal(progress([one, { has_more: 0 }], cursor, 3), 'end');
  assert.equal(progress([{ has_more: 1 }], cursor, 3), 'missing');
});
