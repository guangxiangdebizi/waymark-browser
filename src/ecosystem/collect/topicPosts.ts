import { targetOf, waysTo, type Target } from '../../core/plaza/addresses.js';
import type { SitePackRef } from '../../core/plaza/sitePack.js';
import { clock, mentions, publishedOf, textIn, type Reading, type Report, type Table, type Words } from './report.js';
import type { Row } from './store.js';
import { found } from './views.js';

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
export const searchTitle = (title: string) => title.normalize('NFKC').replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ').trim();
const tokens = (title: string) => Array.from(segmenter.segment(searchTitle(title).toLowerCase())).filter(part => part.isWordLike).map(part => part.segment);

/** A high overlap can still point to a different line, model or launch. Compare number and qualifier together. */
export function aboutTitle(topic: string) {
  const words = tokens(topic), distinct = new Set(words);
  const numbers = words.flatMap((word, i) => /^\p{N}+$/u.test(word) ? [[word, words[i - 1] ?? words[i + 1]]] : []);
  return (title: string) => {
    const inPost = new Set(tokens(title));
    if (!numbers.every(([number, qualifier]) => inPost.has(number) && (!qualifier || inPost.has(qualifier)))) return false;
    // A strict majority admits four of seven (a local rail title without the city) but not the line number alone.
    return [...distinct].filter(word => inPost.has(word)).length * 2 > distinct.size;
  };
}

interface Topic { title: string; query: string; url: string; targets: Target[] }
export function topicPlan(readings: Reading[], words: string[], packs: SitePackRef[], limit: number) {
  const contains = mentions(words), topics = new Map<string, Topic>();
  const rows = readings.flatMap(reading => reading.rows.map((row, i) => ({ row, rank: Number(row.rank ?? i + 1) }))).sort((a, b) => a.rank - b.rank);
  for (const { row } of rows) {
    const title = textIn(row.title), query = searchTitle(title), key = query.toLowerCase();
    if (!query || !contains(title + ' ' + textIn(row.text)).length || topics.has(key)) continue;
    const link = textIn(row.link) || textIn(row.url);
    topics.set(key, { title, query, url: /^https?:\/\//i.test(link) ? link : '', targets: [] });
  }
  const selected = [...topics.values()].slice(0, limit);
  for (const topic of selected) topic.targets = packs.flatMap(pack => {
    const search = pack.sitePack.purposes?.['search.works'];
    if (!search?.inputs?.word) return [];
    const target = targetOf(pack, 'search.works', { word: topic.query }, topic.query);
    return waysTo(pack, target).length ? [target] : [];
  });
  return { total: topics.size, selected, targets: selected.flatMap(topic => topic.targets) };
}

export function appendPosts(report: Report, plan: ReturnType<typeof topicPlan>, readings: Map<Target, Reading>, words: Words) {
  const { t } = words;
  let late = 0;
  const rows: Row[] = [];
  for (const topic of plan.selected) {
    const accepts = aboutTitle(topic.query), group = topic.targets.map(target => readings.get(target));
    if (group.some(item => !item || item.kind === 'late')) late++;
    const good = group.flatMap(item => item?.kind === 'read' ? [{ ...item, rows: item.rows.filter(row => row.url && accepts(textIn(row.title))) }] : []);
    // Reuse the word report's deduplication, ordering, publication precision and complete file table.
    const posts = found(good, words, { words: [topic.query] }).tables.find(table => table.whole)?.rows ?? [];
    for (const post of posts) rows.push({ ...post, topic: topic.title, original: topic.url, when: clock(words, publishedOf(post)) });
    if (!posts.length) rows.push({ topic: topic.title, original: topic.url, title: t('没有找到相关帖子') });
    for (const item of group) if (item && !['read', 'empty'].includes(item.kind)) rows.push({ topic: topic.title, original: topic.url,
      site: words.site(item.target.site), title: t('没读到'), reason: item.kind });
  }
  // Without a topic the report has said already that nothing had to do with the words.
  if (plan.total) report.summary += ' ' + (late ? t('相关话题 {0} 个，选了 {1} 个，其中 {2} 个没来得及查完。', [plan.total, plan.selected.length, late]) : t('相关话题 {0} 个，查了 {1} 个。', [plan.total, plan.selected.length]));
  const columns: Table['columns'] = [
    { key: 'topic', label: t('话题'), link: 'original' }, { key: 'site', label: t('网站') }, { key: 'title', label: t('标题'), link: 'url' },
    { key: 'author', label: t('作者') }, { key: 'when', label: t('发布时间') }, { key: 'views', label: t('播放') }, { key: 'comments', label: t('评论') }
  ];
  if (rows.length) report.blocks.push({ type: 'table', title: t('看看大家怎么说'), apart: true, columns, rows });
}
