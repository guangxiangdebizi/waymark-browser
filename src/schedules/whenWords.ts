/**
 * Takes a sentence about a time apart (when.ts): the days, the clock, the interval, the date it names. What is understood
 * is taken out of the text, so that in the end only words are left that say nothing, or something that was not understood.
 */
export type Unit = 'minutes' | 'hours' | 'days' | 'weeks' | 'months' | 'years';
export type Part = 'am' | 'pm' | 'dawn' | 'morning' | 'noon' | 'afternoon' | 'evening' | 'night';
export interface Clock { hour: number; minute: number; half?: 'am' | 'pm'; /** "midnight", which is one end of a day or the other. */ midnight?: true }
export interface Day { year?: number; month?: number; day: number }
export interface Found {
  zone?: string;
  /** Days of the week by number, Monday first. `again`: they come round, as in "every Monday", "Mondays" or several of them. */
  days: number[]; again: boolean; /** Of this week by the calendar, of the one after it, the next that comes, or "next Friday", which is said of two. */ which?: 'this' | 'after' | 'coming' | 'next';
  every?: { n: number; unit: Unit }; /** "每隔两天" is every second day for some and every third for others. */ gap?: number;
  /** From now on: "in two hours". */
  after?: { n: number; unit: Unit };
  /** `plus`: so many days from today. */
  date?: Day | { plus: number }; /** 5/6, of which nobody knows which is the month. */ either?: [number, number];
  /** A time of the clock with its distance from UTC. */
  instant?: number;
  times: Clock[]; part?: Part; /** Of each hour. */ minute?: number;
  once: boolean; from: boolean; /** How often a day, a week. */ count?: number;
  /** What a plan has no place for. */
  beyond?: 'window' | 'end' | 'now';
  rest: string;
}

/** What is left of the text. */
class Words {
  constructor(public text: string) {}
  /** Takes the first place that fits out of it, if `good` agrees. */
  take(pattern: RegExp, good: (hit: RegExpExecArray) => boolean = () => true): RegExpExecArray | undefined {
    const hit = pattern.exec(this.text);
    if (!hit || !good(hit)) return undefined;
    this.text = `${this.text.slice(0, hit.index)} ${this.text.slice(hit.index + hit[0].length)}`;
    return hit;
  }
}

// ---------------------------------------------------------------------------------------------------- signs and numbers
const SIMPLE = new Map([...'點点時时鐘钟鍾钟週周禮礼兩两後后個个號号從从開开無无結结執执運运當当裡里裏里現现達达論论間间內内進进動动變变檔档資资夾夹監监視视過过會会這这點点隻只僅仅應应啟启啓启'.matchAll(/(.)(.)/gu)].map(([, old, now]) => [old, now]));
const HAN: Record<string, number> = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
/** 十二 is 12, 四十五 is 45, 一百二十 is 120. */
function hanNumber(text: string): string {
  let all = 0, last = 0;
  for (const sign of text) {
    if (sign === '十' || sign === '百') { all += (last || 1) * (sign === '十' ? 10 : 100); last = 0; } else last = HAN[sign];
  }
  return String(all + last);
}
const NUMBERS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, forty: 40, 'forty-five': 45, fifty: 50, sixty: 60, ninety: 90 };
const NUMBER = new RegExp(`\\b(${Object.keys(NUMBERS).sort((a, b) => b.length - a.length).join('|')})\\b(?![- ]?(?:time|off)\\b)`, 'g');

/** Full-width signs, capital letters and traditional characters say the same as the plain ones. */
export const plain = (text: string): string => text.normalize('NFKC').toLowerCase().replace(/\p{Script=Han}/gu, sign => SIMPLE.get(sign) ?? sign).replace(/\s+/g, ' ').trim();
/** After the days of the week are taken: 周一 is no number. */
const numbered = (text: string): string => text
  .replace(/[零〇一二三四五六七八九]{4}(?=年)/g, year => [...year].map(sign => HAN[sign]).join(''))
  .replace(/[零〇一二两三四五六七八九十百]+(?=\s*(?:点|时|分|刻|小时|钟头|天|日|号|月|年|周|星期|礼拜|个|次))/g, hanNumber)
  .replace(/(?<=[点时月第:]\s*)[零〇一二两三四五六七八九十百]+/g, hanNumber)
  .replace(NUMBER, word => String(NUMBERS[word]));

// ---------------------------------------------------------------------------------------------------- days of the week
const EN_NAME = 'mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday|s)?|thu(?:rs?(?:day)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?', EN_DAY = `(${EN_NAME})(s)?`;
const enDay = (name: string): number => ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].indexOf(name.slice(0, 3)) + 1;
const zhDay = (sign: string): number => /\d/.test(sign) ? Number(sign) : '一二三四五六日'.indexOf(sign === '天' ? '日' : sign) + 1;
const WEEK = '(?:周|星期|礼拜)', RANGE = /^(?:到|至|-|~|–|—)$/;
/** After a day of the week another one may follow at once, 周一三五, but not an hour, 周一三点. */
const MORE_DAYS = `((?:\\s*(?:[、,，和与及&/]|到|至|-|~|–|—)?\\s*${WEEK}?\\s*[一二三四五六日天](?!\\s*[十百点时刻分次个号月]))*)`;

class WeekDays {
  readonly days = new Set<number>();
  again = false;
  add(from: number, to = from) { for (let day = from; ; day = day % 7 + 1) { this.days.add(day); if (day === to) return; } }
  /** Several of them, or one that is said to come round. */
  readonly round = (from: number, to: number) => { this.add(from, to); this.again = true; };
}

function takeDays(words: Words): WeekDays {
  const found = new WeekDays();
  if (words.take(/\b(?:(?:every|each|on)\s+)?(?:weekdays?|(?:work|working|business)\s?days?)\b|(?:每个?)?(?:工作日|平日)/)) found.round(1, 5);
  if (words.take(/(?<!\b(?:this|next|coming)\s)\b(?:(?:every|each|on|at)\s+(?:the\s+)?)?weekends?\b|(?<![本这下上]个?)(?:每个?)?(?:周末|双休日)/)) found.round(6, 7);
  for (let hit; hit = words.take(new RegExp(`\\b${EN_DAY}\\s*(?:-|–|—|\\b(?:to|through|thru|till|until)\\b)\\s*${EN_DAY}\\b`));) found.round(enDay(hit[1]), enDay(hit[3]));
  for (let hit; hit = words.take(new RegExp(`\\b${EN_DAY}\\b(?:\\s*(?:,|and|&|/)+(?=\\s*(?:and\\s+)?${EN_DAY}\\b))*`));) { found.add(enDay(hit[1])); if (hit[2]) found.again = true; }
  for (let hit; hit = words.take(new RegExp(`((?:每逢?|逢)?个?)${WEEK}\\s*([一二三四五六日天]|[1-7](?!\\s*[\\d点时:]))(?!次|个)${MORE_DAYS}`));) {
    if (/[每逢]/.test(hit[1])) found.again = true;
    let last = zhDay(hit[2]), range = false;
    found.add(last);
    for (const sign of hit[3].match(/到|至|-|~|–|—|[一二三四五六日天]/g) ?? []) {
      if (RANGE.test(sign)) { range = true; continue; }
      if (range) found.round(last, zhDay(sign)); else found.add(zhDay(sign));
      last = zhDay(sign);
      range = false;
    }
  }
  if (found.days.size > 1) found.again = true;
  return found;
}

/** "this Friday", "next Friday", 下周五, 本周五. */
function takeWhich(words: Words): { which: NonNullable<Found['which']>; day: number } | undefined {
  const en = words.take(new RegExp(`\\b(this coming|this|next|coming)\\s+${EN_DAY}\\b`));
  if (en) return { which: en[1] === 'next' ? 'next' : 'coming', day: enDay(en[2]) };
  const zh = words.take(new RegExp(`(下|本|这)个?${WEEK}\\s*([一二三四五六日天])(?!次|个)`));
  return zh ? { which: zh[1] === '下' ? 'after' : 'this', day: zhDay(zh[2]) } : undefined;
}

/** Days that are left out: "except Sunday", 除周日外, 周日除外. */
const EXCEPT_EN = new RegExp(`\\(?\\b(?:except|excluding|but not|other than|apart from)(?:\\s+(?:on|for))?\\s+((?:(?:(?:${EN_NAME})s?|weekends?|weekdays?)\\b\\s*(?:(?:,|and|&|/|-|to|through)\\s*)*)+)\\)?`);
const ZH_DAYS = `((?:${WEEK}|工作日|[一二三四五六日天末、,，和到至-])+)`, EXCEPT_ZH = new RegExp(`\\(?(?:除了?|不含|不包括)${ZH_DAYS}(?:以外|之外|外)?\\)?`), BUT_ZH = new RegExp(`\\(?${ZH_DAYS}除外\\)?`);
function takeExcept(words: Words): Set<number> {
  const hit = words.take(EXCEPT_EN) ?? words.take(EXCEPT_ZH) ?? words.take(BUT_ZH);
  return hit ? takeDays(new Words(hit[1])).days : new Set();
}

// ---------------------------------------------------------------------------------------------------- how often, how long
const UNITS: Array<[RegExp, Unit]> = [[/^(?:minutes?|mins?|分钟?)$/, 'minutes'], [/^(?:hours?|hrs?|h|小时|钟头)$/, 'hours'], [/^(?:days?|天|日)$/, 'days'], [/^(?:weeks?|周|星期|礼拜)$/, 'weeks'], [/^(?:months?|月)$/, 'months'], [/^(?:years?|年)$/, 'years']];
const unitOf = (word: string): Unit => UNITS.find(([names]) => names.test(word))![1];
const EN_UNIT = '(minutes?|mins?|hours?|hrs?|h|days?|weeks?|months?|years?)', ZH_UNIT = '(分钟|分|小时|钟头|天|日|周|星期|礼拜|月|年)';
const ALONE: Record<string, Unit> = { hourly: 'hours', daily: 'days', weekly: 'weeks', monthly: 'months', yearly: 'years', annually: 'years' };

type Amount = { n: number; unit: Unit };
function takeEvery(words: Words, found: Found): Amount | undefined {
  const part = words.take(/\b(?:(?:every|each)\s+(morning|afternoon|evening|night)|nightly)\b/);
  if (part) { found.part = (part[1] ?? 'night') as Part; return { n: 1, unit: 'days' }; }
  const once = words.take(new RegExp(`\\b(once|twice|(\\d+)\\s*(?:times|x))\\s+(?:a|an|per|every|each)\\s+${EN_UNIT}\\b`));
  if (once) { if (once[1] !== 'once') found.count = Number(once[2] ?? 2); return { n: 1, unit: unitOf(once[3]) }; }
  const alone = words.take(/\b(hourly|daily|weekly|monthly|yearly|annually)\b/);
  if (alone) return { n: 1, unit: ALONE[alone[1]] };
  const en = words.take(new RegExp(`\\b(?:every|each)\\s+(?:single\\s+)?(?:(\\d+(?:\\.\\d+)?)\\s*-?\\s*(and a half\\s+)?|(other|second)\\s+|(third)\\s+|(half)\\s+(?:an?\\s+)?|(quarter)\\s+(?:of\\s+)?(?:an?\\s+)?)?${EN_UNIT}\\b`));
  if (en) return { n: en[1] ? Number(en[1]) + (en[2] ? 0.5 : 0) : en[3] ? 2 : en[4] ? 3 : en[5] ? 0.5 : en[6] ? 0.25 : 1, unit: unitOf(en[7]) };
  return takeEveryZh(words, found);
}

function takeEveryZh(words: Words, found: Found): Amount | undefined {
  if (words.take(/天天|日日/)) return { n: 1, unit: 'days' };
  const apart = words.take(/(?<!每)隔(天|日|周)/);
  if (apart) return { n: 2, unit: unitOf(apart[1]) };
  const zh = words.take(new RegExp(`每(隔)?\\s*(?:(\\d+(?:\\.\\d+)?)|(半))?\\s*个?\\s*(半)?\\s*${ZH_UNIT}`));
  if (zh) {
    const n = zh[2] ? Number(zh[2]) + (zh[4] ? 0.5 : 0) : zh[3] || zh[4] ? 0.5 : 1, unit = unitOf(zh[5]);
    if (!zh[1] || unit === 'minutes' || unit === 'hours') return { n, unit };
    if (n > 1) found.gap = n;
    return { n: n + 1, unit };
  }
  // 两小时一次
  const often = words.take(new RegExp(`(\\d+(?:\\.\\d+)?)\\s*个?\\s*(半)?\\s*${ZH_UNIT}\\s*(?:运行|执行|跑)?\\s*1次`)) ?? words.take(new RegExp(`(半)\\s*个?\\s*()${ZH_UNIT}\\s*(?:运行|执行|跑)?\\s*1次`));
  return often && { n: often[1] === '半' ? 0.5 : Number(often[1]) + (often[2] ? 0.5 : 0), unit: unitOf(often[3]) };
}

/** "in two hours", "30 minutes from now", 一个半小时后. */
function takeAfter(words: Words): Amount | undefined {
  const amount = '(?:(\\d+(?:\\.\\d+)?)|(half(?:\\s+an?)?)|an?)', en = words.take(new RegExp(`\\b(?:in|after)\\s+(?:about\\s+)?${amount}\\s*-?\\s*(and a half\\s+)?${EN_UNIT}\\b(\\s+and a half)?(?:\\s+(?:from now|time))?`))
    ?? words.take(new RegExp(`\\b${amount}\\s*(and a half\\s+)?${EN_UNIT}(\\s+and a half)?\\s+(?:from now|later)\\b`));
  if (en) return { n: (en[1] ? Number(en[1]) : en[2] ? 0.5 : 1) + (en[3] || en[5] ? 0.5 : 0), unit: unitOf(en[4]) };
  const zh = words.take(new RegExp(`(?:再?过)?\\s*(?:(\\d+(?:\\.\\d+)?)|(半))\\s*个?\\s*(半)?\\s*${ZH_UNIT}\\s*(?:之后|以后|后)`)) ?? words.take(new RegExp(`再?过\\s*(?:(\\d+(?:\\.\\d+)?)|(半))\\s*个?\\s*(半)?\\s*${ZH_UNIT}`));
  return zh && { n: (zh[1] ? Number(zh[1]) : 0.5) + (zh[1] && zh[3] ? 0.5 : 0), unit: unitOf(zh[4]) };
}

// ---------------------------------------------------------------------------------------------------- dates
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const EN_MONTH = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?';
const monthOf = (name: string): number => MONTHS.indexOf(name.slice(0, 3)) + 1;
const TODAY: Array<[RegExp, number]> = [[/\b(?:the )?day after tomorrow\b/, 2], [/大后天/, 3], [/后天/, 2], [/\btomorrow\b|明[天日]/, 1], [/\btoday\b|今[天日]|当天/, 0], [/\byesterday\b|昨[天日]/, -1]];

function takeDate(words: Words, found: Found): Found['date'] {
  const year = (text: string | undefined) => text === undefined ? {} : { year: Number(text) };
  const iso = words.take(/\b(\d{4})([-/.])(\d{1,2})\2(\d{1,2})(?:(?=\D)|$)/) ?? words.take(/(\d{4})\s*(年)\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?/);
  if (iso) return { year: Number(iso[1]), month: Number(iso[3]), day: Number(iso[4]) };
  const zh = words.take(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?/);
  if (zh) return { month: Number(zh[1]), day: Number(zh[2]) };
  const first = words.take(new RegExp(`\\b${EN_MONTH}\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?!:|\\s*(?:am|pm)\\b)(?:,?\\s+(\\d{4})\\b)?`));
  if (first) return { month: monthOf(first[1]), day: Number(first[2]), ...year(first[3]) };
  const last = words.take(new RegExp(`\\b(?:the\\s+)?(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${EN_MONTH}(?:,?\\s+(\\d{4}))?\\b`));
  if (last) return { month: monthOf(last[2]), day: Number(last[1]), ...year(last[3]) };
  const slash = words.take(/(?<![\d/])(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?(?![\d/])/);
  if (slash) {
    const [a, b] = [Number(slash[1]), Number(slash[2])];
    if (a <= 12 && b <= 12 && a !== b) found.either = [a, b];
    return { ...(a > 12 ? { month: b, day: a } : { month: a, day: b }), ...year(slash[3]) };
  }
  for (const [name, plus] of TODAY) if (words.take(name)) return { plus };
  const day = words.take(/\b(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)\b/) ?? words.take(/(\d{1,2})\s*号/);
  return day && { day: Number(day[1]) };
}

// ---------------------------------------------------------------------------------------------------- times of day
const HALF = '(?:\\s*(a\\.?m\\.?|p\\.?m\\.?)(?![a-z]))', halfOf = (text: string | undefined): Pick<Clock, 'half'> => text ? { half: text.startsWith('a') ? 'am' : 'pm' } : {};
/** "9 to 5" is no time: without its minutes a number goes with "past" alone. */
const PAST = '(half|(?:an?\\s+)?quarter|(\\d{1,2})(?=\\s+past|\\s+minutes?\\s)(?:\\s+minutes?)?)\\s+(past|after|to|before)';
const minutesOf = (word: string, number: string | undefined): number => number ? Number(number) : word === 'half' ? 30 : 15;

function takeClock(words: Words): Clock | undefined {
  const colon = words.take(new RegExp(`(?<![\\d:])(\\d{1,2}):(\\d{2})(?::00)?(?![\\d:])${HALF}?`));
  if (colon) return { hour: Number(colon[1]), minute: Number(colon[2]), ...halfOf(colon[3]) };
  const half = words.take(new RegExp(`(?<![\\d:.])(\\d{1,2})${HALF}`));
  if (half) return { hour: Number(half[1]), minute: 0, ...halfOf(half[2]) };
  const zh = words.take(/(\d{1,2})\s*[点时](?![间候])(?:\s*(半)|\s*([123])\s*刻|\s*过?\s*(\d{1,2})(?!\d|\s*(?:小时|个|天|分钟|号|月|周|次))\s*分?)?\s*(?:整|钟)?/);
  if (zh) return { hour: Number(zh[1]), minute: zh[2] ? 30 : zh[3] ? Number(zh[3]) * 15 : Number(zh[4] ?? 0) };
  const past = words.take(new RegExp(`\\b${PAST}\\s+(\\d{1,2})\\b(?:\\s*o['’]?\\s?clock)?${HALF}?`));
  if (past) { const by = minutesOf(past[1], past[2]), to = /to|before/.test(past[3]); return { hour: Number(past[4]) - (to ? 1 : 0), minute: to ? 60 - by : by, ...halfOf(past[5]) }; }
  const clock = words.take(/\b(\d{1,2})\s*o['’]?\s?clock\b/) ?? words.take(/\bat\s+(\d{1,2})[ .](\d{2})\b/) ?? words.take(/\bat\s+([01]\d|2[0-4])([0-5]\d)\b/) ?? words.take(/\bat\s+(\d{1,2})\b(?![:.]\d|\s*(?:min|hour|hr|h\b|day|week))/);
  if (clock) return { hour: Number(clock[1]), minute: Number(clock[2] ?? 0) };
  if (words.take(/\b(?:12\s+)?(?:noon|midday)\b|正午|中午(?!\s*\d)/)) return { hour: 12, minute: 0 };
  return words.take(/\b(?:12\s+)?midnight\b|午夜(?!\s*\d)/) ? { hour: 0, minute: 0, midnight: true } : undefined;
}

const PARTS: Array<[RegExp, Part]> = [[/凌晨|拂晓/, 'dawn'], [/\b(?:in the )?mornings?\b|清晨|清早|早上|早晨|早间|上午/, 'morning'], [/中午|午间/, 'noon'], [/\b(?:in the )?afternoons?\b|下午|午后/, 'afternoon'],
  [/\b(?:in the )?evenings?\b|傍晚|晚上|晚间/, 'evening'], [/\b(?:at )?nights?\b|夜里|夜间|夜晚|深夜|半夜|午夜/, 'night']];
/** The hours that fit a part of the day as they are said, those that mean its second half, and what 12 is there: noon, or the end of the day. */
const HOURS_OF: Record<Part, { as: [number, number]; plus?: [number, number]; twelve?: 0 | 12 | 24 }> = {
  am: { as: [0, 11], twelve: 0 }, pm: { as: [13, 23], plus: [1, 11], twelve: 12 }, dawn: { as: [0, 6], twelve: 0 }, morning: { as: [1, 11] }, noon: { as: [11, 14], plus: [1, 2], twelve: 12 },
  afternoon: { as: [13, 19], plus: [1, 7], twelve: 12 }, evening: { as: [16, 23], plus: [4, 11], twelve: 24 }, night: { as: [18, 23], plus: [6, 11], twelve: 24 }
};
/** Minutes since midnight, 1440 for the end of the day. Undefined: there is no such time, or the part of the day and the hour do not fit. */
export function minutesOfDay({ hour, minute, half, midnight }: Clock, part?: Part): number | undefined {
  if (minute > 59 || hour > 24 || hour < 0 || hour === 24 && minute) return undefined;
  const named = half ?? part;
  if (half && part && HOURS_OF[part] && (half === 'am') !== ['dawn', 'morning'].includes(part) && !(half === 'am' && part === 'night')) return undefined;
  if (!named || hour === 24) return hour * 60 + minute;
  const { as, plus, twelve } = HOURS_OF[named], late = twelve === 24;
  if (midnight || late && hour === 0) return late ? 1440 + minute : minute;
  if (hour === 12) return twelve === undefined ? undefined : twelve * 60 + minute;
  // Two in the night is as early as it sounds.
  if (named === 'night' && hour < 6 || hour >= as[0] && hour <= as[1]) return hour * 60 + minute;
  return plus && hour >= plus[0] && hour <= plus[1] ? (hour + 12) * 60 + minute : undefined;
}

// ---------------------------------------------------------------------------------------------------- the whole
const SILENT = /\b(?:at|on|the|and|please|will|should|it|this|that|a|an|in|of|to|by|run|runs|running|start|starts|starting|begin|begins|beginning|do|does|execute|schedule|scheduled|automatically|only|just|exactly|sharp|then|also|local|time|clock|every|each)\b|每个?|运行|执行|启动|开始|自动|定时|跑|准时|时候|时间|本地|当地|只|仅|就|请|帮我|给我|都|要|在|于|的|再|整|钟|起/g;
const restOf = (words: Words): string => words.text.replace(SILENT, ' ').replace(/[\s,，.。;；、!！()（）:：]+/g, ' ').trim();

/** What people call a zone and the runtime does not: it knows 纽约时间 and 日本时间, and 东京时间 is as common. */
const OFTEN = { 北京: 'Asia/Shanghai', beijing: 'Asia/Shanghai', 东京: 'Asia/Tokyo', 首尔: 'Asia/Seoul', 香港: 'Asia/Hong_Kong', 澳门: 'Asia/Macau', 台北: 'Asia/Taipei', 伦敦: 'Europe/London', uk: 'Europe/London', 巴黎: 'Europe/Paris', 柏林: 'Europe/Berlin',
  美东: 'America/New_York', 美国东部: 'America/New_York', eastern: 'America/New_York', et: 'America/New_York', central: 'America/Chicago', ct: 'America/Chicago', mountain: 'America/Denver', mt: 'America/Denver', 美西: 'America/Los_Angeles', 美国西部: 'America/Los_Angeles', pacific: 'America/Los_Angeles', pt: 'America/Los_Angeles' };
let zones: Map<string, string> | undefined;
/** The zone of a city or a country, by its name in one of the two languages. */
function zoneCalled(name: string): string | undefined {
  if (!zones) {
    zones = new Map(Object.entries(OFTEN));
    for (const zone of Intl.supportedValuesOf('timeZone')) {
      const called = ['zh-CN', 'en'].map(language => new Intl.DateTimeFormat(language, { timeZone: zone, timeZoneName: 'shortGeneric' }).formatToParts(0).find(({ type }) => type === 'timeZoneName')!.value);
      for (const one of [zone.split('/').at(-1)!.replaceAll('_', ' '), ...called]) { const key = plain(one).replace(/ ?(?:时间|time)$/, ''); if (!zones.has(key)) zones.set(key, zone); }
    }
  }
  return zones.get(name);
}
/** 每天东京时间 9 点, 9:00 New York time, 9:00 in Berlin, 9am ET: as many of the words there as have a zone together. */
function takeZoneName(words: Words): string | undefined {
  const all = [...words.text.matchAll(/(\p{Script=Han}{2,12})时间/gu)].map(([, said]) => [...said.replace(/当地$/, '')].map((_, from, signs) => signs.slice(from).join('')));
  for (const [, said] of words.text.matchAll(/\b([a-z]+(?: [a-z]+){0,3}) time\b/g)) all.push(said.replace(/ (?:standard|daylight|local)$/, '').split(' ').map((_, from, each) => each.slice(from).join(' ')));
  for (const [, said] of words.text.matchAll(/\bin (?=([a-z]+(?: [a-z]+){0,2})\b)/g)) all.push(said.split(' ').map((_, less, each) => each.slice(0, each.length - less).join(' ')));
  for (const [, said] of words.text.matchAll(/(?<=[\dm] ?)\b([ecmp]t)\b/g)) all.push([said]);
  const called = all.flat().find(zoneCalled);
  if (called) words.take(new RegExp(/[a-z]/.test(called) ? `(?:\\bin )?\\b${called}\\b(?:(?: standard| daylight| local)? time\\b)?` : `(?:按照?|以)?${called}(?:当地)?时间`));
  return called && zoneCalled(called);
}

function takeZone(words: Words): string | undefined {
  let zone = takeZoneName(words);
  if (zone) return zone;
  words.take(/\(?\b((?:utc|gmt)(?![\w+-])|[a-z]+(?:_[a-z]+)*\/[a-z]+(?:[_-][a-z]+)*(?:[+-]\d+|\/[a-z_-]+)?)\b\)?/, ([, name]) => {
    try { zone = new Intl.DateTimeFormat('en', { timeZone: name }).resolvedOptions().timeZone; return true; } catch { return false; }
  });
  return zone;
}

/** 2026-12-30T15:00, and with Z or +08:00 one moment whatever the zone. */
function takeIso(words: Words, found: Found): void {
  const hit = words.take(/\b(\d{4}-\d{2}-\d{2})[t ](\d{2}):(\d{2})(:\d{2}(?:\.\d+)?)?(z|[+-]\d{2}:?\d{2})?(?![\d:])/, ([, , , , seconds]) => !seconds || !Number(seconds.slice(1)));
  if (!hit) return;
  const [year, month, day] = hit[1].split('-').map(Number);
  if (hit[5]) found.instant = Date.parse(`${hit[1]}T${hit[2]}:${hit[3]}:00${hit[5].toUpperCase()}`);
  else { found.date = { year, month, day }; found.times.push({ hour: Number(hit[2]), minute: Number(hit[3]) }); }
}

const CLOCKS = '(?:\\d{1,2}(?::\\d{2}|\\s*[点时](?:\\d{1,2}分?|半)?|\\s*[ap]m)?)';
/** "between 9 and 18", 9点到18点. */
const WINDOW = new RegExp(`\\bbetween\\s+${CLOCKS}|\\bfrom\\s+${CLOCKS}\\s*(?:to|until|till|-)\\s*${CLOCKS}|\\d(?::\\d{2}|\\s*[点时](?:\\d{1,2}分?|半)?|\\s*[ap]m)\\s*(?:到|至|-|–|~|to|until|till)\\s*${CLOCKS}`);
const END = /\b(?:until|till|for the next|ending)\b|直到|截止|为止|结束于|\bfor \d+ (?:days?|weeks?|months?|times?)\b|共\d+次/;

/** What a sentence without names and folders says about the time. */
export function readWords(text: string): Found {
  const words = new Words(plain(text).replace(/([今明后每])(早|晚)[上间]?/g, '$1天$2上').replace(/\btonight\b/g, 'today evening').replace(/\bthis (?=morning|afternoon|evening)/g, 'today ').replace(/([一1]次)性/g, '$1').replace(/每?间隔/g, '每隔').replace(/\(each of 24 hours\)/, ''));
  const found: Found = { days: [], again: false, times: [], once: false, from: false, rest: '' };
  found.zone = takeZone(words);
  takeIso(words, found);
  const without = takeExcept(words), which = takeWhich(words);
  const doubled = words.take(new RegExp(`\\b(?:every|each) (?:other|second) (?=${EN_DAY}\\b)`)), week = takeDays(words);
  words.text = numbered(words.text);
  if (WINDOW.test(words.text)) found.beyond = 'window'; else if (END.test(words.text)) found.beyond = 'end'; else if (/^\s*(?:right )?(?:now|immediately|at once|asap|现在|马上|立即|立刻)\s*$/.test(words.text)) found.beyond = 'now';
  found.after = takeAfter(words);
  found.every = doubled ? { n: 2, unit: 'weeks' } : takeEvery(words, found);
  found.days = [...week.days].filter(day => !without.has(day)).sort((a, b) => a - b);
  found.again = week.again || found.every?.unit === 'weeks' || !which && week.days.size > 0 && /\b(?:every|each)\b|每/.test(words.text);
  if (without.size && !week.days.size && found.every?.unit === 'days' && found.every.n === 1) Object.assign(found, { every: undefined, again: true, days: [1, 2, 3, 4, 5, 6, 7].filter(day => !without.has(day)) });
  if (which) { found.days = [which.day]; found.which = which.which; }
  if (words.take(/每?个?整点(?!\d)/)) { found.minute = 0; found.every ??= { n: 1, unit: 'hours' }; }
  if (words.take(/\b(?:starting|beginning|from|since|as of)\b|从|自(?!动)|开始|(?<=\S)\s*起/)) found.from = true;
  const count = words.take(/(\d+)\s*次/) ?? words.take(/\b(\d+)\s*times\b|\btwice\b/);
  if (count && Number(count[1] ?? 2) > 1) found.count = Number(count[1] ?? 2);
  found.once = Boolean(words.take(/\b(?:just |only )?(?:once|one[- ](?:time|off))(?: only)?\b/) ?? (count && Number(count[1]) === 1));
  if (found.every?.unit === 'hours') found.minute ??= takeMinute(words);
  found.date ??= takeDate(words, found);
  // Before an hour these two are a part of the day, and alone they are the time.
  const middle = words.take(/(中午|午夜)(?=\s*\d)/);
  if (middle) found.part = middle[1] === '中午' ? 'noon' : 'night';
  for (let clock; clock = takeClock(words);) found.times.push(clock);
  for (const [name, part] of PARTS) if (words.take(name)) found.part ??= part;
  found.rest = restOf(words);
  // "weekdays 9": nothing else is left, and it can only be the hour.
  if (!found.times.length && found.minute === undefined && /^\d{1,2}$/.test(found.rest) && (found.again || found.every?.unit === 'days' || found.date)) { found.times.push({ hour: Number(found.rest), minute: 0 }); found.rest = ''; }
  return found;
}

/** At which minute of each hour. */
function takeMinute(words: Words): number | undefined {
  if (words.take(/\bon the hour\b|整点/)) return 0;
  const hit = words.take(/(?:\bat\s+)?(?:\bminute\s+|(?<!\d):)(\d{1,2})\b/) ?? words.take(/(?<![点时]\s*)第?\s*(\d{1,2})\s*分钟?(?!后)/);
  if (hit) return Number(hit[1]);
  const past = words.take(new RegExp(`\\b(?:at\\s+)?${PAST}(?:\\s+the hour)?(?!\\s*\\d)`));
  return past && (/to|before/.test(past[3]) ? 60 - minutesOf(past[1], past[2]) : minutesOf(past[1], past[2]));
}
