import assert from 'node:assert/strict';
import test from 'node:test';
import { metricKeys, parseMetadata, type Metric } from '../src/schedules/metadata.js';

const read = (...items: unknown[]) => parseMetadata(items.map(item => JSON.stringify(item)));
const stat = (interactionType: unknown, userInteractionCount: unknown) => ({
  '@type': 'InteractionCounter', interactionType, userInteractionCount
});

test('JSON-LD measurement registry: only explicit actions and cumulative aggregate counts', () => {
  const keys: readonly Metric[] = ['views', 'comments', 'likes', 'shares', 'downloads', 'plays', 'ratings', 'reviews'];
  assert.deepEqual(metricKeys, keys);
  const item = {
    '@type': 'https://schema.org/VideoGame', datePublished: '2026-12-13',
    interactionStatistic: [
      stat('WatchAction', '40'), stat('CommentAction', '0'), stat('LikeAction', 11),
      stat('ShareAction', 2), stat({ '@type': 'https://schema.org/DownloadAction' }, '20'),
      stat({ '@id': 'http://schema.org/PlayAction' }, 150)
    ],
    aggregateRating: { '@type': 'AggregateRating', ratingValue: 4.8, ratingCount: '9', reviewCount: 0 }
  };
  assert.deepEqual(read({ '@graph': [item] }), {
    type: 'VideoGame', published: '2026-12-13', views: 40, comments: 0, likes: 11,
    shares: 2, downloads: 20, plays: 150, ratings: 9, reviews: 0
  });
});

test('supported works do not infer counts from installs, ratings, interactions or labels', () => {
  for (const type of ['VideoObject', 'VideoGame', 'SoftwareApplication', 'MobileApplication', 'WebApplication', 'CreativeWork']) {
    const item = {
      '@type': type, aggregateRating: { ratingValue: 5, bestRating: 5, worstRating: 1 },
      interactionStatistic: [stat('InstallAction', 200), stat('ReviewAction', 8), stat('RateAction', 9)],
      downloadCount: 100, reviews: ['example'], name: '1 million players'
    };
    assert.deepEqual(read({ '@type': 'WebPage', mainEntity: item }), { type });
  }
  assert.deepEqual(read({ '@type': 'App', aggregateRating: { ratingCount: 7 } }), {});
  assert.deepEqual(read({ '@type': 'https://example.test/VideoGame' }), {});
  assert.deepEqual(read({ related: [{ '@type': 'VideoObject' }] }), {});
});

test('ambiguous pages and conflicting counts cannot inflate a measurement', () => {
  const game = { '@type': 'VideoGame', interactionStatistic: stat('PlayAction', 7) };
  const clip = { '@type': 'VideoObject', interactionStatistic: stat('WatchAction', 888) };
  assert.deepEqual(read(game, clip), { ambiguous: true });
  assert.deepEqual(read({ ...game, trailer: clip }), { ambiguous: true });
  assert.deepEqual(read({ '@type': ['VideoGame', 'VideoObject'] }), { ambiguous: true });
  assert.deepEqual(read({
    '@type': 'SoftwareApplication',
    interactionStatistic: [
      stat('PlayAction', 4), stat('PlayAction', 5), stat('PlayAction', 4),
      stat('DownloadAction', 9), stat('DownloadAction', '9'),
      stat('WatchAction', 4), stat('ViewAction', 5)
    ],
    aggregateRating: [{ ratingCount: 5 }, { reviewCount: 2 }]
  }), { type: 'SoftwareApplication', downloads: 9 });
});

test('negative, approximate, unsafe and differently typed observations stay absent', () => {
  for (const value of [-1, 0.5, true, '1.5K', '2e4', '9,000', '', null, '9007199254740992', { count: 2 }]) {
    assert.deepEqual(read({
      '@type': 'MobileApplication', interactionStatistic: [
        stat('DownloadAction', value), stat('PlayAction', value),
        stat('https://elsewhere.invalid/DownloadAction', 500),
        { ...stat('PlayAction', 14), '@type': 'UnknownCounter' }
      ], aggregateRating: { ratingCount: value, reviewCount: value }
    }), { type: 'MobileApplication' });
  }
});
