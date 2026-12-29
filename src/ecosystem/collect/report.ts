import type { Found } from '../../core/notifications.js';
import type { Collected, Kind } from './collector.js';
import { NO_FEED, NO_WAY, NO_WORKS, UNCLEAR_OFFER } from './read.js';
import type { Before, ItemReading, Row } from './store.js';

/**
 * What a run says to people (#330): one sentence with the finding, one table of three columns, and who could not be read,
 * with one plain reason each. All rows follow for the table file. The sentence, the card of a schedule, the message and
 * what an agent gets are the same words.
 */
export interface Words {
  t: (key: string, values?: unknown[]) => string;
  locale: string;
  zone?: string;
  /** What people call the site. */
  site: (site: string) => string;
  now: number;
}

/** What was read of one target, with what this set-up knew of it before. */
export interface Reading extends Collected { before: Before; /** What this set-up has told of an item, the oldest first. */ mine: (item: string) => ItemReading[]; history: (item: string) => ItemReading[]; /** The text of the page at the looks before this one, the newest first. */ texts: (most: number) => string[] }
/** A line of a form that leads nowhere. */
export interface Unknown { line: string }

/** `whole`: it has all that was read, where another one shows what stands out. It is what a file of one table holds. `only`: it is there for files, as people see all of it in another one. `apart`: its rows stand in no other table, so a file of one table lacks them. */
export interface Table { type: 'table'; title: string; columns?: Array<{ key: string; label: string; link?: string; time?: true }>; rows: Row[]; detail?: true; whole?: true; only?: 'file'; apart?: true; [key: string]: unknown }
/** What one view makes of the readings. `hits`: what a person wants to be told of. */
export interface Viewed {
  sentence: string; hits: Found[]; tables: Table[];
  /** A topic can appear on several lists. Only a comparison can say what is fresh. */
  topics?: { total: number; selected: number; fresh?: number };
}
/** `comparedWith`: the look before this one, of several targets the oldest. Left out when one of them was read for the first time. */
export interface Report { summary: string; blocks: Table[]; hits: Found[]; counts: { asked: number; read: number; rows: number }; comparedWith?: string }

export const isRead = ({ kind }: { kind: Kind }) => kind === 'read' || kind === 'empty';
export const numberIn = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
export const textIn = (value: unknown): string => typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value);
export const timeIn = (value: unknown): number | undefined => { const at = typeof value === 'string' ? Date.parse(value) : NaN; return Number.isNaN(at) ? undefined : at; };
export const short = (text: string, most = 40): string => { const signs = [...text]; return signs.length > most ? `${signs.slice(0, most - 1).join('').trimEnd()}…` : text; };
export const median = (values: number[]): number | undefined => { const sorted = [...values].sort((a, b) => a - b), half = sorted.length >> 1; return sorted.length ? sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2 : undefined; };

/** 12万, 120K: as people of that language write a large number. */
export const compact = ({ locale }: Words, value: number): string => new Intl.NumberFormat(locale, Math.abs(value) >= 10_000 ? { notation: 'compact', maximumFractionDigits: 1 } : { maximumFractionDigits: Math.abs(value) < 10 ? 1 : 0 }).format(value);
/** As much of a time as the site said: 2023 of "3 years ago", 2026-11, 2026-12-23, and all of one that it gave itself. */
const SAID: Record<string, number> = { year: 4, month: 7, day: 10 };
export const publishedOf = ({ published, publishedTo }: Row): unknown => { const at = timeIn(published), signs = SAID[textIn(publishedTo)]; return at === undefined || !signs ? published : new Date(at).toISOString().slice(0, signs); };
const parts = (at: number, zone?: string) => Object.fromEntries(new Intl.DateTimeFormat('en-GB', { ...(zone ? { timeZone: zone } : {}), hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(at).map(({ type, value }) => [type, value]));
/** 12-26 11:20, in the time zone of the set-up; 2023-12-26 of another year, and no more of it than is known. */
export function clock({ zone, now }: Words, at: unknown, withTime = true): string {
  const time = timeIn(at), known = textIn(at);
  if (time === undefined) return '';
  if (/^\d{4}(?:-\d{2})?$/.test(known)) return known;
  const whole = /^\d{4}-\d{2}-\d{2}$/.test(known), { year, month, day, hour, minute } = parts(time, whole ? 'UTC' : zone);
  return `${year === parts(now, zone).year ? '' : `${year}-`}${month}-${day}${withTime && !whole ? ` ${hour}:${minute}` : ''}`;
}
export function ago({ t, now }: Words, at: unknown): string {
  const time = timeIn(at);
  if (time === undefined) return '';
  const hours = Math.max(0, (now - time) / 3_600_000);
  return hours < 1 ? t('不到 1 小时前') : hours < 48 ? t('{0} 小时前', [Math.round(hours)]) : t('{0} 天前', [Math.round(hours / 24)]);
}
/** Days are counted for some weeks. After that a date says more. */
const LONG_AGO = 60 * 86_400_000;
/** When something came out: "3 天前", and the date of what is older. */
export const since = (words: Words, row: Row): string => { const at = timeIn(row.published); return at !== undefined && words.now - at >= LONG_AGO ? clock(words, publishedOf(row), false) : ago(words, row.published); };
const LETTER = '[\\p{Script=Latin}\\p{Script=Cyrillic}\\p{Script=Greek}\\p{N}]';
/** From so many letters on a word is looked for inside others too: "phone" in "iPhone", "drucken" in "ausdrucken". */
const LONG_WORD = 5;
/**
 * Which of these words a text has. In a language that puts spaces between its words a short one has to stand there
 * by itself ("AI" is in "一AI公司" and not in "explain"), and one of four letters at least begin a word ("Foto" in "Fotografie").
 */
export function mentions(words: readonly string[]): (text: string) => string[] {
  const plain = (text: string) => text.normalize('NFKC').toLowerCase(), edge = new RegExp(LETTER, 'u');
  const ways = words.map(name => ({ name, word: plain(name) })).filter(({ word }) => word).map(({ name, word }) => { const signs = [...word], { length } = signs; return { name, way: new RegExp(`${length < LONG_WORD && edge.test(signs[0]) ? `(?<!${LETTER})` : ''}${word.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&')}${length < LONG_WORD - 1 && edge.test(signs.at(-1)!) ? `s?(?!${LETTER})` : ''}`, 'u') }; });
  return text => { const said = plain(text); return ways.filter(({ way }) => way.test(said)).map(({ name }) => name); };
}
/** The name of a list, a work or a page inside a sentence. */
export const TITLE_SIGNS = 30;
/** What was asked for, in a cell of a table: some sites have ids of 70 signs without a place to break the line. */
const LINE_SIGNS = 48;
export const titled = ({ t }: Words, title: string, most = TITLE_SIGNS) => t('《{0}》', [short(title, most)]);

/** Why a target was not read, in the words of somebody who does not build this. `online`: others were read in the same run, so the way out works. */
function reasonOf({ kind, why, tried, target }: Collected, { t }: Words, online: boolean): string {
  if (why?.startsWith('unverified scope')) return t('未核实榜单范围');
  if (why === 'duplicate board') return t('与其他榜单重复');
  if (why === UNCLEAR_OFFER) return t('有多个报价，请贴选好规格后的商品链接');
  const exits = new Set(tried.map(({ exit }) => exit).filter(Boolean)).size;
  switch (kind) {
    case 'refused': return exits > 1 ? t('网站拦住了，换了 {0} 个出口都不行', [exits]) : tried.length ? t('网站拦住了') : t('网站刚拦过这些出口，过几小时再试');
    case 'sign-in': return t('要登录才能看');
    case 'gone': return t('页面没有了，或者链接不对');
    case 'no-exit': return t('代理池里现在没有能用的节点');
    case 'unreachable': return /^HTTP 5/.test(why ?? '') ? t('网站自己出错了（{0}），过会儿再试', [why]) : exits < 2 ? t('网络不通，页面打不开') : online ? Object.keys(target.inputs).length ? t('换了 {0} 个出口都打不开：网址可能不对，或者网站挂了', [exits]) : t('换了 {0} 个出口，网站都没有回应，过会儿再试', [exits]) : t('网络不通，换了 {0} 个出口都打不开', [exits]);
    case 'late': return why ? t('中途出错没轮到，下次先读它') : t('时间到了还没轮到，下次先读它');
    case 'shut': return why === 'sign-in' ? t('这个网站现在要登录才能看') : why === 'unreachable' ? t('这个网站前面几个网页都打不开，没有再试') : t('这个网站这次谁都不让进，没有再试');
    default: return why === NO_FEED ? t('还不会读这个网站，它也没有 RSS') : why === NO_WORKS ? t('只看到账号信息，没看到作品：可能一条都没发，也可能这次没给看') : why === NO_WAY ? t('这个网站的这种内容还不会读') : target.purpose === 'product.offer' ? t('这个网页里没有标价，请贴单个商品的链接') : t('页面打开了，但读不出内容，可能改版了');
  }
}

function missedTable(readings: readonly Reading[], unknown: readonly Unknown[], words: Words): Table | undefined {
  // A page of a site without a pack is called by its address, which begins with the site.
  const { t } = words, called = ({ target: { label, site } }: Reading) => label.startsWith(site) ? short(label, LINE_SIGNS) : t('{0}（{1}）', [short(label, LINE_SIGNS), words.site(site)]), rows: Row[] = [
    ...readings.filter(reading => !isRead(reading)).map(reading => ({ what: called(reading), why: reasonOf(reading, words, readings.some(isRead)), ...(reading.waitedFor ? { waitedFor: reading.waitedFor } : {}), detail: reading.why ?? '', url: reading.target.url ?? reading.url ?? '' })),
    ...readings.filter(reading => isRead(reading) && reading.partly).map(reading => ({ what: called(reading), why: t('只读到一部分，最新的可能不在里面'), detail: reading.partly, url: reading.target.url ?? reading.url ?? '' })),
    ...unknown.map(({ line }) => ({ what: short(line, LINE_SIGNS), why: t('看不懂这一行，请贴主页、话题或帖子的链接'), detail: '', url: '' }))
  ];
  return rows.length ? { type: 'table', title: t('没读到'), columns: [{ key: 'what', label: t('哪个'), link: 'url' }, { key: 'why', label: t('为什么') }], rows } : undefined;
}

/** What is a time in these rows; a table file shows it as the clock on the wall does. */
const TIMES: ReadonlySet<string> = new Set(['published', 'readAt', 'firstSeen']);
/** The columns of a table that holds everything, in the order a person reads them. The table file has the rest too, under its own name. */
export function columnsOf(rows: readonly Row[], { t }: Pick<Words, 't'>): NonNullable<Table['columns']> {
  const names: Record<string, string> = {
    readAt: t('读取时间'), page: t('网页'), part: t('哪一段'), account: t('账号'), list: t('榜单'), of: t('在哪里读到的'), word: t('关键词'), rank: t('名次'), title: t('标题'), author: t('作者'), published: t('发布时间'),
    price: t('价格'), currency: t('货币'), available: t('有货'),
    views: t('播放'), likes: t('点赞'), comments: t('评论'), shares: t('分享'), favourites: t('收藏'), danmaku: t('弹幕'), coins: t('投币'), score: t('分数'), heat: t('热度'),
    times: t('平时的几倍'), perHour: t('每小时涨'), new: t('新发'), before: t('上次上榜'), related: t('有关的词'), change: t('比上次'), changes: t('改了几处'), counters: t('一直在变的数字'), characters: t('字符数'),
    kind: t('类型'), label: t('标记'), category: t('分类'), topic: t('话题'), duration: t('时长'), length: t('时长'), language: t('语言'), text: t('正文'), site: t('网站'), firstSeen: t('第一次读到')
  };
  const there = Object.keys(names).filter(key => rows.some(row => row[key] !== undefined && row[key] !== null && row[key] !== '')), leads = there.find(key => key === 'page' || key === 'title');
  return there.map(key => ({ key, label: names[key], ...(key === leads ? { link: 'url' } : {}), ...(TIMES.has(key) ? { time: true as const } : {}) }));
}
/** What is empty in a row takes no column of a file. */
const filled = (row: Row): Row => Object.fromEntries(Object.entries(row).filter(([, value]) => value !== undefined && value !== null && value !== ''));
/** A date says no more than is known of it, in every table. */
export const honest = ({ publishedTo, ...row }: Row): Row => publishedTo === undefined ? row : { ...row, published: publishedOf({ ...row, publishedTo }) };

export type View = (readings: readonly Reading[], words: Words, options: ViewOptions) => Viewed;
/** What a form lets a person choose about how the finding is made. */
export interface ViewOptions { words: string[]; times?: number; percent?: number; heading?: string; when?: string; below?: number }

/** Puts the parts together. `view` sees only what was read. */
export function reportOf(view: View, readings: readonly Reading[], unknown: readonly Unknown[], words: Words, options: ViewOptions): Report {
  const { t } = words, read = readings.filter(isRead), missed = missedTable(readings, unknown, words), left = readings.length - read.length + unknown.length, halves = read.filter(({ partly }) => partly).length;
  const looks = read.map(({ before }) => before.last);
  const { sentence, hits, tables, topics }: Viewed = read.length ? view(read, words, options) : { sentence: readings.length ? t('这次一个都没读到') : t('没有可以读的内容，请先填链接'), hits: [], tables: [] };
  const [first, ...others] = tables;
  // An empty or refused list may have no source file. It still belongs on the receipt.
  const boards = readings.filter(({ target }) => target.purpose === 'hot.list');
  if (boards.length) others.push({ type: 'table', title: t('榜单'), detail: true, listReadings: true, topics, timezone: words.zone,
    columns: [{ key: 'list', label: t('榜单') }, { key: 'status', label: t('状态') }, { key: 'rows', label: t('条数') }, { key: 'file', label: t('原始文件') }],
    rows: boards.map(reading => ({ list: reading.target.label, site: reading.target.site, kind: reading.kind, at: reading.at,
      comparedWith: isRead(reading) ? reading.before.last : undefined,
      status: reading.kind === 'empty' ? t('没有数据') : isRead(reading) ? t('已读到') : reasonOf(reading, words, read.length > 0),
      rows: reading.rows.length, file: reading.source ? `${reading.source.file}#L${reading.source.line}` : '', detail: reading.why })) });
  return {
    summary: [sentence, left && read.length ? t('{0} 个没读到。', [left]) : '', halves ? t('{0} 个只读到一部分。', [halves]) : ''].filter(Boolean).join(' '), hits,
    blocks: [first, missed, ...others].filter((table): table is Table => Boolean(table?.rows.length)).map(table => ({ ...table, rows: table.rows.map(row => table.whole ? filled(honest(row)) : honest(row)) })).map(table => table.columns ? table : { ...table, columns: columnsOf(table.rows, words) }),
    counts: { asked: readings.length + unknown.length, read: read.length, rows: read.reduce((sum, { rows }) => sum + rows.length, 0) },
    ...(looks.length && looks.every(Boolean) ? { comparedWith: looks.sort()[0] } : {})
  };
}
