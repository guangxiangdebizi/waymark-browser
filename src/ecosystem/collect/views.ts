import type { Found } from '../../core/notifications.js';
import { COUNTER_LOOKS, countersIn, diffText, partOf } from './textDiff.js';
import { ago, clock, compact, TITLE_SIGNS, median, mentions, numberIn, publishedOf, short, since, textIn, timeIn, titled, type Reading, type Table, type View, type Viewed, type Words } from './report.js';
import { itemKey, type Row } from './store.js';

/** One way to look at what was read, for each kind of strategy (#330). They compare with the last reading of the same set-up. */

const HOUR = 3_600_000;
/** What came out since then is of these weeks. Everything is new at a first look, and an account's best or a word's most seen may be years old. */
const LATELY = 30 * 24 * HOUR;
/** The number a site shows of everything, the most telling first. */
const COUNTS = ['views', 'likes', 'score', 'comments', 'shares', 'favourites', 'heat'];
const listed = (items: string[], { t }: Words) => items.join(t('、'));
const firstTime = (readings: readonly Reading[]) => readings.every(({ before }) => before.last === undefined);
/** What was added to a set-up since is only noted, and that is said. */
const addedIn = (readings: readonly Reading[]) => firstTime(readings) ? 0 : readings.filter(({ before }) => before.last === undefined).length;
const alsoNoted = (added: number, { t }: Words) => added ? t('另有 {0} 个是第一次看，先记下了。', [added]) : '';
const joined = (...parts: string[]) => parts.filter(Boolean).join(' ');

/** The count that most rows of a list show, so that they can be held against each other. */
const measureOf = (rows: Row[]) => COUNTS.find(name => rows.filter(row => numberIn(row[name]) !== undefined).length * 2 > rows.length);
/** Sites show a work some time after the hour they give it: it is looked at first, or their search has not got to it. */
const LATE_MS = 48 * HOUR;
/**
 * What a search did not show at the last reading of this set-up. An old work that it brings up for the first time is not
 * new, so where the site gives a time that counts too. What was added to the set-up since is only noted.
 */
const newFound = ({ before }: Reading, row: Row): boolean => {
  const published = timeIn(row.published), last = timeIn(before.last);
  return last !== undefined && !before.known.has(itemKey(row)) && (published === undefined || published > last - LATE_MS);
};
const newest = (rows: readonly Row[]) => rows.reduce((latest, row) => Math.max(latest, timeIn(row.published) ?? -Infinity), -Infinity);
/**
 * The works of an account that came out since the last reading. A list has them in order, and shows now more of them and
 * now fewer, and some sites show a stranger a list that is days old. So a work is new if it came out after the newest of
 * the last list, whenever that was; where the site gives no time, if it stands before all that were known.
 */
function newWorks({ before, rows }: Reading): (row: Row) => boolean {
  const last = timeIn(before.last), upTo = newest(before.rows), first = rows.findIndex(row => !row.pinned && before.known.has(itemKey(row)));
  return row => {
    if (last === undefined || before.known.has(itemKey(row))) return false;
    const at = timeIn(row.published);
    return at === undefined ? !row.pinned && (first < 0 || rows.indexOf(row) < first) : at > (Number.isFinite(upTo) ? upTo : last - LATE_MS);
  };
}

// ------------------------------------------------------------------------------------------------ works of accounts
/** A fifth work or so says what is usual for somebody. */
const PEERS = 4;
/**
 * How many times what the same account usually gets. A work is held against those at least half as old: they have had
 * their time, so a fresh one that beats them is ahead for certain. Shorts are counted another way than films, so each
 * kind is held against its own.
 */
export function timesUsual(rows: Row[], row: Row, measure: string, now: number): number | undefined {
  const age = (item: Row) => { const at = timeIn(item.published); return at === undefined ? undefined : now - at; }, own = age(row), value = numberIn(row[measure]);
  if (value === undefined) return undefined;
  const peers = rows.filter(other => other !== row && !other.pinned && other.kind === row.kind && (own === undefined || (age(other) ?? -1) >= own / 2)).flatMap(other => numberIn(other[measure]) ?? []), usual = median(peers);
  return peers.length >= PEERS && usual ? roughly(value / usual) : undefined;
}

/** A decimal says something of 2.4 an hour and nothing of 126. */
const decimal = ({ locale }: Words, value: number) => new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(value);
const roughly = (value: number) => Math.abs(value) >= 10 ? Math.round(value) : Math.round(value * 10) / 10;
/** Two readings within minutes of each other say little of an hour. */
const APART_MS = HOUR / 3;
/** What it gained in an hour since it was last read, or since it came out, and what it gained before that. */
function gains(reading: Reading, row: Row, measure: string): { perHour?: number; before?: number } {
  const value = numberIn(row[measure]), published = timeIn(row.published);
  if (value === undefined) return {};
  const points = [{ at: Date.parse(reading.at), value }], earlier = reading.history(itemKey(row)).flatMap(({ at, values }) => { const count = numberIn(values[measure]); return count === undefined ? [] : [{ at: Date.parse(at), value: count }]; });
  // “1 day ago” is a time that moves on with the clock: it counts only where nobody had seen the work before it.
  if (published !== undefined && !earlier.some(({ at }) => at <= published)) earlier.push({ at: published, value: 0 });
  for (const point of earlier.sort((a, b) => b.at - a.at)) {
    if (points[0].at - point.at >= APART_MS) points.unshift(point);
    if (points.length === 3) break;
  }
  const [before, perHour] = [points.length - 2, points.length - 1].map(i => i < 1 ? undefined : roughly((points[i].value - points[i - 1].value) * HOUR / (points[i].at - points[i - 1].at)));
  return { ...(perHour === undefined ? {} : { perHour }), ...(before === undefined ? {} : { before }) };
}

/** As the site says it, or as most of the works do: some are made with others. */
function nameOf({ about, target, rows }: Reading): string {
  const by = new Map<string, number>();
  for (const { author } of rows) by.set(textIn(author), (by.get(textIn(author)) ?? 0) + 1);
  const [often = '', times = 0] = [...by].sort((a, b) => b[1] - a[1])[0] ?? [];
  return textIn(about?.name) || (times * 2 > rows.length ? often : '') || target.label;
}

const titleOf = (row: Row, { t }: Words) => textIn(row.title) || textIn(row.text) || t('没有标题');
const accounts: View = (readings, words, { times: least = 3 }) => {
  const { t, now } = words, first = firstTime(readings), added = addedIn(readings);
  const all = readings.flatMap(reading => {
    const measure = measureOf(reading.rows), was = reading.before.rows, before = Date.parse(reading.before.last ?? ''), isNew = newWorks(reading);
    return reading.rows.map(row => {
      const times = measure ? timesUsual(reading.rows, row, measure, Date.parse(reading.at)) : undefined, old = measure ? was.find(item => itemKey(item) === itemKey(row)) : undefined;
      const hot = times !== undefined && times >= least, wasHot = old && measure ? (timesUsual(was, old, measure, before) ?? 0) >= least : false;
      return { reading, row, measure, times, fresh: isNew(row), took: hot && !wasHot && (first || reading.before.last !== undefined), perHour: measure ? gains(reading, row, measure).perHour : undefined };
    });
  });
  type Work = typeof all[number];
  const fresh = all.filter(work => work.fresh), took = all.filter(({ took }) => took), byTimes = (a: Work, b: Work) => (b.times ?? 0) - (a.times ?? 0) || (b.perHour ?? 0) - (a.perHour ?? 0);
  const latest = (works: Work[]) => works.reduce((last, work) => (timeIn(work.row.published) ?? 0) > (timeIn(last.row.published) ?? 0) ? work : last);
  const said = ({ reading, row }: Work, most?: number) => t('{0}《{1}》', [nameOf(reading), short(titleOf(row, words), most ?? TITLE_SIGNS)]);
  // The first time everything that ever stood out would be news; of an account's best only the last weeks are.
  const lately = took.filter(({ row }) => !first || now - (timeIn(row.published) ?? 0) < LATELY), shown = [...new Set([...lately, ...fresh])].sort(byTimes), best = [...lately].sort(byTimes)[0];
  // Nothing new: what grows fastest is still worth a look, and where nothing is counted what came last.
  const growing = all.filter(({ perHour }) => perHour).sort((a, b) => b.perHour! - a.perHour!), rows = shown.length ? shown : (growing.length ? growing : [...all].sort((a, b) => (timeIn(b.row.published) ?? 0) - (timeIn(a.row.published) ?? 0))).slice(0, 10);
  const sentence = first
    ? [t('第一次看，已记下 {0} 个账号的 {1} 条，下次开始说变化。', [readings.length, all.length]), best ? t('眼下最突出：{0}，平时的 {1} 倍。', [said(best), decimal(words, best.times!)]) : ''].filter(Boolean).join(' ')
    : fresh.length || took.length
      ? `${fresh.length ? t('{0} 个账号发了 {1} 条', [new Set(fresh.map(({ reading }) => reading.target.key)).size, fresh.length]) : t('没有新发的')}${best ? t('，{0} 条明显超过平时：{1} {2} 倍', [took.length, said(best), decimal(words, best.times!)]) : t('，没有明显超过平时的；最新的是{0}', [said(latest(fresh))])}${t('。')}`
      : t('{0} 个账号都没有新发的，也没有突然变热的。', [readings.length - added]);
  const facts = (work: Work): Row => ({ account: nameOf(work.reading), site: words.site(work.reading.target.site), ...work.row, times: work.times, perHour: work.perHour, new: work.fresh ? t('新') : '' });
  const lineOf = (work: Work): Row => ({ ...facts(work), work: said(work, 60), when: since(words, work.row), count: countIn(words, work.row, work.measure).value ?? '' });
  // Where nothing is new, somebody still wants to know what each of them did last.
  const lastOf = (reading: Reading): Row => { const own = all.filter(work => work.reading === reading && !work.row.pinned), last = own.length ? latest(own) : undefined; return last ? { latest: short(titleOf(last.row, words), 60), latestUrl: textIn(last.row.url), when: since(words, last.row), count: countIn(words, last.row, last.measure).value ?? '' } : {}; };
  const changeOf = (reading: Reading) => { const now = numberIn(reading.about?.followers), was = numberIn(reading.before.about?.followers); return now === undefined || was === undefined ? undefined : now - was; };
  return {
    sentence: joined(sentence, alsoNoted(added, words)),
    hits: first ? [] : [...took, ...fresh.filter(work => !work.took)].sort(byTimes).map(work => ({ text: said(work), url: textIn(work.row.url) || undefined, ...(work.times ? { value: t('{0} 倍', [decimal(words, work.times)]) } : countIn(words, work.row, work.measure)) })),
    tables: [
      { type: 'table', title: !shown.length ? growing.length ? t('涨得最快的') : t('最近发的') : first ? t('最近 30 天最突出的') : t('新发的和变热的'), columns: [{ key: 'work', label: t('作品'), link: 'url' }, { key: 'when', label: t('什么时候') }, ...(rows.some(({ measure }) => measure) ? [{ key: 'count', label: t('现在') }, { key: 'times', label: t('平时的几倍') }, { key: 'perHour', label: t('每小时涨') }] : [])], rows: rows.map(lineOf) },
      { type: 'table', title: t('账号'), ...(fresh.length || took.length && !first ? { detail: true as const } : {}), columns: [{ key: 'account', label: t('账号'), link: 'url' }, { key: 'latest', label: t('最新一条'), link: 'latestUrl' }, { key: 'when', label: t('什么时候') }, { key: 'count', label: t('现在') }, { key: 'followers', label: t('粉丝') }, ...(first ? [] : [{ key: 'change', label: t('比上次') }, { key: 'new', label: t('新发') }])],
        rows: readings.map(reading => ({ account: nameOf(reading), site: words.site(reading.target.site), ...lastOf(reading), change: changeOf(reading), new: fresh.filter(work => work.reading === reading).length, ...reading.about, url: textIn(reading.about?.url) || reading.target.url || reading.url || '' })) },
      { type: 'table', title: t('全部作品'), detail: true, whole: true, rows: all.map(facts) }
    ]
  };
};

/** Nothing where the site shows no count yet: that is no 0. */
function countIn(words: Words, row: Row, measure: string | undefined): { value?: string } {
  const value = measure ? numberIn(row[measure]) : undefined;
  return value === undefined ? {} : { value: counted(words, value, measure!) };
}
/** 1.2万 播放, 12K views. */
function counted(words: Words, value: number, measure: string): string {
  const { t } = words, n = [compact(words, value)];
  const said: Record<string, () => string> = { views: () => t('{0} 播放', n), likes: () => t('{0} 赞', n), score: () => t('得分 {0}', n), comments: () => t('{0} 评论', n), shares: () => t('{0} 分享', n), favourites: () => t('{0} 收藏', n), heat: () => t('{0} 热度', n) };
  return said[measure]?.() ?? `${n[0]} ${measure}`;
}

/** Posts that were given one by one: there is no usual to hold them against, but what they gained before. */
const posts: View = (readings, words, { times: least = 3 }) => {
  const { t, now } = words;
  const all = readings.flatMap(reading => reading.rows.map(row => { const measure = measureOf([row]); return { reading, row, measure, ...(measure ? gains(reading, row, measure) : {}) }; }))
    .sort((a, b) => (b.perHour ?? 0) - (a.perHour ?? 0));
  const old = (age: number) => age < 48 * HOUR ? t('发了 {0} 小时', [Math.max(1, Math.round(age / HOUR))]) : t('发了 {0} 天', [Math.round(age / 24 / HOUR)]);
  const [top] = all, at = timeIn(top.row.published), count = top.measure ? numberIn(top.row[top.measure]) : undefined;
  return {
    sentence: [`${titled(words, titleOf(top.row, words))}${at === undefined ? '' : old(now - at)}`,
      count === undefined ? '' : counted(words, count, top.measure!), top.perHour === undefined ? '' : t('每小时涨 {0}', [compact(words, top.perHour)])].filter(Boolean).join(t('，')) + t('。'),
    hits: all.filter(({ perHour = 0, before }) => before !== undefined && perHour >= least * Math.max(before, 1)).map(({ row, perHour, before }) => ({ text: titleOf(row, words), value: t('每小时涨 {0}，之前 {1}', [compact(words, perHour!), compact(words, before!)]), url: textIn(row.url) || undefined })),
    tables: [{ type: 'table', title: t('帖子'), columns: [{ key: 'work', label: t('作品'), link: 'url' }, { key: 'count', label: t('现在') }, { key: 'perHour', label: t('每小时涨') }],
      rows: all.map(({ reading, row, measure, perHour, before }) => ({ work: titled(words, titleOf(row, words), 60), count: measure ? counted(words, numberIn(row[measure])!, measure) : '', perHour, before, account: nameOf(reading), site: words.site(reading.target.site), ...row })) },
    { type: 'table', title: t('全部作品'), detail: true, whole: true, only: 'file', rows: all.map(({ reading, row, perHour }) => ({ account: nameOf(reading), site: words.site(reading.target.site), ...row, perHour })) }]
  };
};

function usesOf(readings: readonly Reading[], { t }: Words) {
  return readings.flatMap(reading => {
    const uses = numberIn(reading.about?.uses), previous = numberIn(reading.before.about?.uses);
    if (uses === undefined) return [];
    const name = nameOf(reading), changed = previous !== undefined && previous !== uses;
    const value = changed ? `${previous} → ${uses}` : String(uses);
    return [{ name, uses, changed, value, url: reading.target.url, line: `${name} · ${t('使用次数')} ${value}` }];
  });
}

export const works: View = (readings, words, options) => {
  const [single, others] = [true, false].map(one => readings.filter(({ target }) => (target.purpose === 'work') === one));
  const parts = [...(others.length ? [accounts(others, words, options)] : []), ...(single.some(({ rows }) => rows.length) ? [posts(single, words, options)] : [])];
  if (!parts.length) return { sentence: words.t('这次一个都没读到'), hits: [], tables: [] };
  const behind = parts.flatMap(({ tables }) => tables.slice(1)), all = behind.filter(({ whole }) => whole);
  // A file has the works of accounts and the posts that were given in one table.
  const file: Table[] = all.length > 1 ? [{ ...all[0], only: 'file', rows: all.flatMap(({ rows }) => rows) }] : [];
  const uses = usesOf(readings, words), extra: Table[] = [];
  if (uses.length) extra.push({ type: 'table', title: words.t('使用次数'), columns: [{ key: 'name', label: words.t('标题'), link: 'url' }, { key: 'value', label: words.t('使用次数') }], rows: uses });
  const comments = single.flatMap(({ about, target, rows }) => Array.isArray(about?.related) ? about.related.map(row => ({ ...row, title: rows[0]?.title, url: target.url })) : []);
  if (comments.length) extra.push({ type: 'table', title: words.t('评论'), rows: comments });
  return { sentence: joined(...uses.map(item => item.line), ...parts.map(({ sentence }) => sentence)),
    hits: [...uses.filter(item => item.changed).map(item => ({ text: item.name, value: item.value, url: item.url })), ...parts.flatMap(({ hits }) => hits)],
    tables: [...parts.map(({ tables }) => tables[0]), ...extra, ...file, ...behind.filter(({ only }) => !file.length || !only).map(table => file.length ? { ...table, whole: undefined } : table)] };
};

// ------------------------------------------------------------------------------------------------------- hot lists
/** 微博第 2, and Hacker News 第 2. */
const spaced = (name: string, { locale }: Words) => /^(?:zh|ja)/.test(locale) && /\w$/.test(name) ? `${name} ` : name;
/** The same topic is written with and without #, spaces and marks. */
const sameTopic = (title: string) => title.toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, '');

export const lists: View = (readings, words, options) => {
  const { t, site } = words;
  /** `named`: the words of the person in its title, `told`: those that only its description has. */
  interface Topic { title: string; url: string; on: Array<{ reading: Reading; row: Row; rank: number; fresh: boolean }>; named: string[]; told: string[] }
  const topics = new Map<string, Topic>(), first = firstTime(readings), wordsIn = mentions(options.words);
  for (const reading of readings) {
    const last = new Set(reading.before.rows.map(row => sameTopic(textIn(row.title)))), ranked = reading.rows.some(row => numberIn(row.rank) !== undefined);
    for (const [index, row] of reading.rows.entries()) {
      const title = textIn(row.title), key = sameTopic(title);
      // Between the ranks of a list stand what somebody paid for and what the site put there itself.
      if (!key || ranked && numberIn(row.rank) === undefined) continue;
      const topic = topics.get(key) ?? { title, url: '', on: [], named: wordsIn(title), told: [] };
      topic.told = [...new Set([...topic.told, ...wordsIn(textIn(row.text))])].filter(word => !topic.named.includes(word));
      topic.url ||= textIn(row.url);
      topics.set(key, topic);
      // A weekly column stands on a list with every issue, each time under the same title. That is one list.
      if (topic.on.some(item => item.reading.target.site === reading.target.site)) continue;
      topic.on.push({ reading, row, rank: numberIn(row.rank) ?? index + 1, fresh: reading.before.last !== undefined && !last.has(key) });
    }
  }
  const all = [...topics.values()], hit = ({ named, told }: Topic) => named.length ? 2 : told.length ? 1 : 0, isFresh = ({ on }: Topic) => on.some(({ fresh }) => fresh), best = ({ on }: Topic) => Math.min(...on.map(({ rank }) => rank));
  const order = (a: Topic, b: Topic) => hit(b) - hit(a) || Number(isFresh(b)) - Number(isFresh(a)) || b.on.length - a.on.length || best(a) - best(b);
  const places = ({ on }: Topic) => [...on].sort((a, b) => a.rank - b.rank).map(({ reading, rank }) => t('{0}第 {1}', [spaced(site(reading.target.site), words), rank])).join(t('、'));
  /** When it was on one of the lists before, if it was away since. */
  const seen = (topic: Topic) => {
    if (!isFresh(topic)) return first ? '' : t('一直在榜');
    const at = topic.on.flatMap(({ reading, row }) => reading.history(itemKey(row)).at(-1)?.at ?? []).sort().at(-1);
    return at ? ago(words, at) : t('第一次');
  };
  const fresh = all.filter(isFresh), hits = all.filter(hit).sort(order), told = options.words.length ? first ? hits : hits.filter(isFresh) : first ? [] : [...fresh].sort(order), rows = [...all].filter(topic => first || hit(topic) || isFresh(topic)).sort(order), top = (hits.length ? hits : [...fresh].sort(order))[0];
  const about = options.words.length ? t('“{0}”', [listed(options.words, words)]) : '', named = (topic: Topic) => t('{0}（{1}）', [short(topic.title), places(topic)]);
  const because = ({ named, told }: Topic) => [listed(named, words), told.length ? t('{0}（简介里）', [listed(told, words)]) : ''].filter(Boolean).join(t('、'));
  const related = !options.words.length ? '' : hits.length ? t('{0} 条和{1}有关：{2}', [hits.length, about, named(hits[0])]) : t('没有和{0}有关的', [about]);
  const begin = first ? t('第一次看，已记下 {0} 个榜的 {1} 条，下次开始说变化', [readings.length, all.length]) : t('{0} 条新上榜', [fresh.length]);
  return {
    sentence: joined(`${[begin, related || (top && !first ? t('排得最前：{0}', [named(top)]) : '')].filter(Boolean).join(t('，'))}${t('。')}`, alsoNoted(addedIn(readings), words)),
    topics: { total: all.length, selected: rows.length, ...(!first ? { fresh: fresh.length } : {}) },
    // A title says itself what it has to do with a word; for a description that has to be said.
    hits: told.map(topic => ({ text: topic.title, value: [places(topic), topic.named.length ? '' : because(topic)].filter(Boolean).join(t('，')), url: topic.url || undefined })),
    tables: [
      { type: 'table', topicPreview: true, title: first ? t('现在的榜') : t('新上榜和相关的'), columns: [{ key: 'topic', label: t('话题'), link: 'url' }, { key: 'lists', label: t('哪几个榜') }, ...(first ? [] : [{ key: 'before', label: t('上次上榜') }]), ...(options.words.length ? [{ key: 'related', label: t('有关的词') }] : [])],
        rows: rows.map(topic => ({ topic: topic.title, lists: places(topic), before: seen(topic), related: because(topic), url: topic.url })) },
      { type: 'table', title: t('全部上榜'), detail: true, whole: true, rows: readings.flatMap(({ target, rows }) => rows.flatMap((row, index) => {
        const topic = topics.get(sameTopic(textIn(row.title)));
        return row.title ? [{ list: target.label, site: site(target.site), rank: numberIn(row.rank) ?? index + 1, ...row, before: topic ? seen(topic) : '', related: topic ? because(topic) : '' }] : [];
      })) }
    ]
  };
};

// ------------------------------------------------------------------------------------------------- found by a word
export const found: View = (readings, words, options) => {
  // Sites take "打车 抽成" apart, and fill their answer with what is near. So it is told which of the parts a find has.
  const { t, site, now } = words, parts = [...new Set(options.words.flatMap(word => word.split(/\s+/)))].filter(Boolean), partsIn = mentions(parts);
  const items = new Map<string, { row: Row; reading: Reading; fresh: boolean; by: Set<string>; named: string[] }>(), first = firstTime(readings);
  for (const reading of readings) for (const row of reading.rows) {
    const key = `${reading.target.site} ${itemKey(row)}`, item = items.get(key) ?? { row, reading, fresh: false, by: new Set<string>(), named: partsIn(`${textIn(row.title)} ${textIn(row.text)}`) };
    // Each word has its own last successful observation; deduplication must not choose the baseline.
    item.fresh ||= newFound(reading, row);
    item.by.add(reading.target.inputs.word ?? '');
    items.set(key, item);
  }
  const count = (row: Row) => COUNTS.map(name => ({ name, value: numberIn(row[name]) })).find(({ value }) => value !== undefined), size = (row: Row) => count(row)?.value ?? -1;
  const old = (row: Row) => (timeIn(row.published) ?? now) < now - LATELY, place = ({ named, row }: { named: string[]; row: Row }) => (named.length ? 0 : 2) + (first && old(row) ? 1 : 0);
  // What has none of the words comes last. Then what is seen most comes first, and where nothing is counted what is newest.
  const all = [...items.values()].sort((a, b) => place(a) - place(b) || size(b.row) - size(a.row) || (timeIn(b.row.published) ?? 0) - (timeIn(a.row.published) ?? 0)), fresh = all.filter(item => item.fresh), rows = first ? all : fresh, top = rows[0], beside = rows.filter(({ named }) => !named.length).length;
  const who = (row: Row) => [textIn(row.author), clock(words, publishedOf(row), false)].filter(Boolean).join(t('，')), what = options.words.length === 1 ? t('“{0}”', [options.words[0]]) : t('{0} 个词', [options.words.length]);
  const shows = (row: Row) => { const best = count(row); return best?.value === undefined ? '' : counted(words, best.value, best.name); };
  return {
    sentence: joined(`${first ? t('第一次看，{0}已记下 {1} 条，下次开始说新发的', [what, all.length]) : fresh.length ? t('{0}新发 {1} 条', [what, fresh.length]) : t('{0}没有新发的', [what])}${top ? t(!count(top.row) ? '，最新的是：{0}' : first && !old(top.row) ? '，最近 30 天看得最多：{0}' : '，看得最多：{0}', [titled(words, textIn(top.row.title) || textIn(top.row.text))]) : ''}${t('。')}`, beside && beside < rows.length ? t('{0} 条的标题和简介里没有要找的词，排在最后。', [beside]) : '', alsoNoted(addedIn(readings), words)),
    // Of a find whose description is there and has none of the words nobody needs to be told.
    hits: fresh.filter(({ named, row }) => named.length || !textIn(row.text)).map(({ row }) => ({ text: textIn(row.title) || short(textIn(row.text)), value: shows(row), url: textIn(row.url) || undefined })),
    tables: [
      { type: 'table', title: first ? t('现在搜到的') : t('新发的'), columns: [{ key: 'title', label: t('标题'), link: 'url' }, { key: 'who', label: t('谁，哪天') }, { key: 'count', label: t('播放或赞') }, ...(rows.some(({ named }) => named.length < parts.length) ? [{ key: 'related', label: t('有关的词') }] : [])], rows: rows.map(({ row, reading, by, named }) => ({ who: who(row), count: shows(row), related: listed(named, words), site: site(reading.target.site), word: listed([...by], words), ...row, title: textIn(row.title) || short(textIn(row.text), 80) })) },
      { type: 'table', title: t('全部搜到的'), detail: true, whole: true, ...(first ? { only: 'file' as const } : {}), rows: all.map(({ row, reading, by, fresh, named }) => ({ site: site(reading.target.site), word: listed([...by], words), related: listed(named, words), new: fresh ? t('新') : '', ...row })) }
    ]
  };
};

// --------------------------------------------------------------------------------------------------------- prices
import { priceNotice, reaches } from './notices.js';

export const offers: View = (readings, words, options) => {
  const { percent = 0, below = 0 } = options;
  const { t } = words, first = firstTime(readings);
  const all = readings.flatMap(reading => reading.rows.map(row => {
    // A shop has another price for each country, so a price is held against the last one in its own currency.
    const told = reading.mine(itemKey(row)).map(({ values }) => values), price = numberIn(row.price), before = told.filter(old => textIn(old.currency) === textIn(row.currency)).flatMap(old => numberIn(old.price) ?? []), was = before.at(-1);
    // Many small steps are a large one: a message is measured by the price that was told last, and the table by the last look.
    const base = before.reduce<number | undefined>((last, value) => last === undefined || value !== last && reaches(last, value, percent) ? value : last, undefined);
    const share = price !== undefined && was ? (price - was) / was * 100 : undefined, changed = price !== undefined && was !== undefined && price !== was;
    const there = told.findLast(({ available }) => typeof available === 'boolean')?.available, stock = typeof row.available === 'boolean' && there !== undefined && row.available !== there ? row.available ? t('又有货了') : t('没货了') : '';
    // Held against nothing is not the same as not moved.
    const alone = was !== undefined || price === undefined ? '' : !told.length ? t('第一次看') : told.some(old => numberIn(old.price) !== undefined) ? t('这次是另一种货币，没法和上次比') : t('上次没有标价');
    return { reading, row, price, was, base, share, stock, alone, moved: Boolean(stock) || changed,
      notify: priceNotice({ price, before, base, stock, available: row.available, options }) };
  }));
  type Offer = typeof all[number];
  const money = (value: number | undefined, row: Row) => value === undefined ? '' : `${/^[A-Z]{3}$/.test(textIn(row.currency)) ? `${textIn(row.currency)} ` : textIn(row.currency)}${new Intl.NumberFormat(words.locale, { maximumFractionDigits: 2 }).format(value)}`;
  const signed = (share: number) => new Intl.NumberFormat(words.locale, { style: 'percent', maximumFractionDigits: 1, signDisplay: 'exceptZero' }).format(share / 100), name = ({ row, reading }: Offer) => textIn(row.title) || nameOf(reading);
  const step = ({ price, row }: Offer, was: number | undefined) => { const from = price === undefined || was === undefined || price === was ? '' : `${money(was, row)} → ${money(price, row)}`; return from && was ? t('{0}（{1}）', [from, signed((price! - was) / was * 100)]) : from; };
  const change = (offer: Offer, was = offer.was) => [step(offer, was), offer.stock].filter(Boolean).join(t('，'));
  const told = (offer: Offer) => offer.notify?.sentence({ change: change(offer, offer.base), stock: offer.stock, price: money(offer.price, offer.row), limit: below, first: offer.was === undefined }, words) ?? change(offer);
  /** Several sizes or colours stand behind one price, and some of them may be gone. A shop that says nothing about it gets no word: that is not the same as in stock. */
  const there = ({ available, inStock, offered }: Row) => available === false ? t('没货') : numberIn(offered) !== undefined && numberIn(inStock)! < numberIn(offered)! ? t('{0} 款里 {1} 款有货', [offered, inStock]) : available === true ? t('有货') : '';
  const moved = all.filter(offer => offer.moved).sort((a, b) => Number(!!b.notify) - Number(!!a.notify) || (a.share ?? 0) - (b.share ?? 0)), added = addedIn(readings), old = all.filter(({ reading }) => reading.before.last !== undefined), alone = old.filter(offer => !offer.moved && offer.alone);
  const events = [...moved, ...all.filter(offer => !offer.moved)].filter(offer => offer.notify);
  const unseen = all.filter(({ row }) => row.unseen === true).length, odd = unseen ? t('{0} 个的价格是店家给搜索引擎的，页面上没看到这个数，以页面为准。', [unseen]) : '';
  const says = (offer: Offer) => first ? '' : change(offer) || offer.alone || t('没变'), rows = [...moved, ...all.filter(offer => !offer.moved)];
  return {
    sentence: events[0] && (below || options.when && options.when !== 'any') ? joined(name(events[0]), told(events[0]), odd)
      : first ? joined(t('第一次看，已记下 {0} 个商品的价格，下次开始说变化。', [all.length]), odd)
      : joined(moved.length ? t('{0} 个商品里 {1} 个有变化：{2} {3}。', [old.length, moved.length, short(name(moved[0])), told(moved[0])]) : alone.length === old.length ? '' : t('{0} 个商品都没变价。', [old.length - alone.length]),
        alone.length ? t('{0} 个没有能和上次比的价格。', [alone.length]) : '', odd, alsoNoted(added, words)),
    hits: events.map(offer => ({ text: name(offer), value: told(offer), url: textIn(offer.row.url) || offer.reading.target.url })),
    tables: [{ type: 'table', title: t('价格'), columns: [{ key: 'product', label: t('商品'), link: 'url' }, { key: 'now', label: t('现价') }, ...(first ? [] : [{ key: 'change', label: t('比上次') }])],
      rows: rows.map(offer => ({ product: name(offer), now: [offer.row.from === true ? t('{0} 起', [money(offer.price, offer.row)]) : money(offer.price, offer.row), offer.row.unseen === true ? t('页面上没看到') : '', there(offer.row)].filter(Boolean).join(t('，')), change: says(offer), ...offer.row, url: textIn(offer.row.url) || offer.reading.target.url || '' })) },
    { type: 'table', title: t('价格'), detail: true, whole: true, only: 'file', rows: rows.map(offer => ({ site: words.site(offer.reading.target.site), ...offer.row, title: name(offer), change: says(offer), url: textIn(offer.row.url) || offer.reading.target.url || '' })) }]
  };
};

// ---------------------------------------------------------------------------------------------------------- pages
/** So much of a page is shown at its first look, so that somebody sees that it is the right one. */
const SHOWN_SIGNS = 2000;
export const pages: View = (readings, words, { heading }) => {
  const { t } = words, first = firstTime(readings), added = addedIn(readings);
  const all = readings.map(reading => {
    const now = textIn(reading.about?.text), was = reading.before.about?.text;
    // Whoever chose a part of the page wants its numbers.
    const counters = heading || was === undefined ? new Set<string>() : countersIn([now, ...reading.texts(COUNTER_LOOKS - 1)]);
    const part = heading ? partOf(now, heading) : undefined, text = part?.text ?? now;
    return { reading, known: was !== undefined, title: textIn(reading.about?.title) || reading.target.label, counters: counters.size, changes: was === undefined ? [] : diffText(textIn(was), now, heading, counters), found: !heading || Boolean(part), part: part?.heading, text, url: reading.target.url ?? '' };
  });
  const changed = all.filter(({ changes }) => changes.length), top = changed[0], quote = (text: string) => text ? t('“{0}”', [short(text)]) : t('没有');
  const lost = all.filter(({ found }) => !found), same = all.filter(({ known }) => known), noted = all.filter(({ known }) => !known), [only] = all, parted = all.some(({ part }) => part) ? [{ key: 'part', label: t('哪一段') }] : [];
  const called = ({ title, part }: typeof all[number]) => part ? t('{0}里“{1}”这一段', [titled(words, title), short(part)]) : titled(words, title);
  const hits: Found[] = changed.flatMap(({ reading, changes }) => changes.map(({ before, after }) => ({ text: `${quote(before)} → ${quote(after)}`, url: reading.target.url })));
  const viewed: Viewed = {
    sentence: [first ? all.length === 1 && only.part ? t('第一次看，已记下{0}，共 {1} 个字符，下次开始说改动。', [called(only), compact(words, only.text.length)]) : t('第一次看，已记下 {0} 个网页，下次开始说改动。', [all.length])
      : top ? `${changed.length > 1 ? t('{0} 个网页有改动。', [changed.length]) : ''}${called(top)}${t('改了 {0} 处：{1} → {2}。', [top.changes.length, quote(top.changes[0].before), quote(top.changes[0].after)])}` : same.length === 1 ? t('{0}没有改动。', [called(same[0])]) : t('{0} 个网页都没有改动。', [same.length]),
      alsoNoted(added, words),
      lost.length ? t('{0}里没有找到“{1}”这一段，看的是整页。', [titled(words, lost[0].title), short(heading!)]) : ''].filter(Boolean).join(' '),
    hits,
    tables: [{ type: 'table', title: t('改动'), columns: [{ key: 'where', label: t('哪一处'), link: 'url' }, { key: 'before', label: t('原来') }, { key: 'after', label: t('现在') }],
      rows: changed.flatMap(({ reading, title, changes }) => changes.map(({ where, before, after }) => ({ where: where || title, before, after, page: title, url: reading.target.url ?? '' }))) },
    { type: 'table', title: t('现在的内容'), columns: [{ key: 'page', label: t('网页'), link: 'url' }, ...parted, { key: 'text', label: t('正文') }], rows: noted.map(({ title, part, text, url }) => ({ page: title, ...(part ? { part } : {}), text: short(text, SHOWN_SIGNS), url })) },
    { type: 'table', title: t('看了哪些网页'), detail: true, rows: all.map(({ title, part, text, changes, counters, url }) => ({ page: title, ...(part ? { part } : {}), changes: changes.length, ...(all.some(page => page.counters) ? { counters } : {}), characters: text.length, url })) }]
  };
  return viewed;
};

export const VIEWS = { works, lists, found, offers, pages } as const satisfies Record<string, View>;
export type ViewName = keyof typeof VIEWS;
