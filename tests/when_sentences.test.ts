import assert from 'node:assert/strict';
import test from 'node:test';
import type { Plan } from '../src/schedules/plan.js';
import { calledBy, nextTimes, parseWhen, sayWhen, type ProblemCode, type When, type WhenContext } from '../src/schedules/when.js';

const PRICES = '3f2b1c9e-0000-4000-8000-000000000001', CHINESE = '3f2b1c9e-0000-4000-8000-000000000002', TWIN = '3f2b1c9e-0000-4000-8000-000000000003', OTHER_TWIN = '3f2b1c9e-0000-4000-8000-000000000004', TIMED = '3f2b1c9e-0000-4000-8000-000000000005';
const schedules = [{ id: PRICES, name: 'Fetch prices' }, { id: CHINESE, name: '抓价格' }, { id: TWIN, name: 'Twin' }, { id: OTHER_TWIN, name: 'twin' }, { id: TIMED, name: '每天 9 点的报表' }];
/** A Monday, 10:20:10 in Shanghai. */
const here: WhenContext = { zone: 'Asia/Shanghai', now: Date.parse('2026-12-28T02:20:10Z'), schedules, home: '/home/me' };
const whole = (when: When): Plan => ({ time: '00:00', days: [1, 2, 3, 4, 5, 6, 7], ...when } as Plan);

/** What was understood, in the words of sayWhen, without the zone where it is the one of the speaker. The sentence has to say the same again. */
function reading(text: string, ctx = here): string {
  const read = parseWhen(text, ctx);
  if ('problem' in read) return `${read.problem.code}: ${read.problem.message}`;
  const said = sayWhen(read.when, calledBy(ctx.schedules ?? [])), back = parseWhen(said, ctx);
  assert.ok('when' in back, `"${text}" was understood as "${said}", which is not understood`);
  const { interval, ...rest } = back.when, { interval: first, ...others } = read.when;
  assert.deepEqual(rest, others, `"${said}" says the same as "${text}"`);
  assert.deepEqual(nextTimes(whole(back.when), ctx.now), nextTimes(whole(read.when), ctx.now), `"${said}" has the times of "${text}"`);
  assert.equal(Boolean(interval), Boolean(first));
  return said.replace(` (${ctx.zone})`, '');
}
function problem(text: string, ctx = here) {
  const read = parseWhen(text, ctx);
  assert.ok('problem' in read, `"${text}" was understood`);
  for (const example of read.problem.examples) assert.ok('when' in parseWhen(example, ctx), `the example "${example}" for "${text}" works`);
  assert.equal(read.problem.examples.length, 2);
  assert.ok(read.problem.message.length > 10);
  return read.problem;
}
const all = (table: Array<[string, string]>, ctx = here) => { for (const [text, expected] of table) assert.equal(reading(text, ctx), expected, text); };
const refused = (table: Array<[string, ProblemCode, RegExp?]>, ctx = here) => { for (const [text, code, words] of table) { const found = problem(text, ctx); assert.equal(found.code, code, `${text}: ${found.message}`); if (words) assert.match(`${found.message} | ${found.examples.join(' | ')}`, words, text); } };

test('times of day and days of the week, in English', () => all([
  ['every day at 8:30', 'every day at 08:30'],
  ['daily 8:30am', 'every day at 08:30'],
  ['Daily at 08:30 PM', 'every day at 20:30'],
  ['Every day at half past eight.', 'every day at 08:30'],
  ['daily at quarter to nine', 'every day at 08:45'],
  ['every day at 0830', 'every day at 08:30'],
  ['every day at noon', 'every day at 12:00'],
  ['every day at midnight', 'every day at 00:00'],
  ['every day at 12am', 'every day at 00:00'],
  ['every day at 12:15 pm', 'every day at 12:15'],
  ['every day at 24:00', 'every day at 00:00'],
  ['once a day at 9', 'every day at 09:00'],
  ['every evening at 8', 'every day at 20:00'],
  ['every morning at 7:15', 'every day at 07:15'],
  ['every night at 11', 'every day at 23:00'],
  ['nightly at 2', 'every day at 02:00'],
  ['weekdays at 9', 'Monday to Friday at 09:00'],
  ['every weekday at 09:00', 'Monday to Friday at 09:00'],
  ['Mon-Fri 9am', 'Monday to Friday at 09:00'],
  ['weekends at 10', 'every Saturday and Sunday at 10:00'],
  ['every Monday, Wednesday and Friday at 9:00', 'every Monday, Wednesday and Friday at 09:00'],
  ['mon/wed/fri at 18:30', 'every Monday, Wednesday and Friday at 18:30'],
  ['on Mondays at 7', 'every Monday at 07:00'],
  ['once a week on Friday at 17:00', 'every Friday at 17:00'],
  ['every day except Sunday at 9', 'every Monday, Tuesday, Wednesday, Thursday, Friday and Saturday at 09:00'],
  ['every day at 9 except Saturday and Sunday', 'Monday to Friday at 09:00'],
  ['every day at 9 from tomorrow', 'every day at 09:00']
]));

test('times of day and days of the week, in Chinese', () => all([
  ['每天 8:30', 'every day at 08:30'],
  ['每天八点半', 'every day at 08:30'],
  ['每天早上8点', 'every day at 08:00'],
  ['每日 20 时', 'every day at 20:00'],
  ['每天晚上十点一刻', 'every day at 22:15'],
  ['天天九点', 'every day at 09:00'],
  ['每天９：３０', 'every day at 09:30'],
  ['每天十二点', 'every day at 12:00'],
  ['每天晚上12点', 'every day at 00:00'],
  ['每天零点', 'every day at 00:00'],
  ['每天二十四点', 'every day at 00:00'],
  ['每天中午', 'every day at 12:00'],
  ['每天中午12点半', 'every day at 12:30'],
  ['每天凌晨3点', 'every day at 03:00'],
  ['每晚9点', 'every day at 21:00'],
  ['每早7点半', 'every day at 07:30'],
  ['每天下午三点四十五', 'every day at 15:45'],
  ['每天上午10点20分', 'every day at 10:20'],
  ['每天晚上八點運行', 'every day at 20:00'],
  ['每天9点运行一次', 'every day at 09:00'],
  ['一天一次，9点', 'every day at 09:00'],
  ['从明天起每天9点', 'every day at 09:00'],
  ['工作日九点', 'Monday to Friday at 09:00'],
  ['周一到周五 9:00', 'Monday to Friday at 09:00'],
  ['每周一三五 18:30', 'every Monday, Wednesday and Friday at 18:30'],
  ['每周一、三、五下午6点半', 'every Monday, Wednesday and Friday at 18:30'],
  ['每周一和周四 8点', 'every Monday and Thursday at 08:00'],
  ['星期二和星期四 7点', 'every Tuesday and Thursday at 07:00'],
  ['每週一上午九點', 'every Monday at 09:00'],
  ['每周一三点半', 'every Monday at 03:30'],
  ['每周日十点', 'every Sunday at 10:00'],
  ['每周六日九点', 'every Saturday and Sunday at 09:00'],
  ['周末上午10点', 'every Saturday and Sunday at 10:00'],
  ['逢周三晚上8点', 'every Wednesday at 20:00'],
  ['除周日外每天9点', 'every Monday, Tuesday, Wednesday, Thursday, Friday and Saturday at 09:00'],
  ['每天9点（周日除外）', 'every Monday, Tuesday, Wednesday, Thursday, Friday and Saturday at 09:00'],
  ['工作日除周三外9点', 'every Monday, Tuesday, Thursday and Friday at 09:00']
]));

test('fixed intervals, which count from now or from the time that is named', () => all([
  ['every 6 hours', 'every 6 hours from 2026-12-28 10:20'],
  ['every hour', 'every hour from 2026-12-28 10:20'],
  ['hourly', 'every hour from 2026-12-28 10:20'],
  ['every hour at :15', 'every hour from 2026-12-28 11:15'],
  ['every hour on the hour', 'every hour from 2026-12-28 11:00'],
  ['every 5 minutes', 'every 5 minutes from 2026-12-28 10:20'],
  ['every half hour', 'every 30 minutes from 2026-12-28 10:20'],
  ['every 1.5 hours', 'every 90 minutes from 2026-12-28 10:20'],
  ['every 60 minutes', 'every hour from 2026-12-28 10:20'],
  ['every 24 hours', 'every 24 hours from 2026-12-28 10:20'],
  ['every other day at 7pm', 'every 2 days from 2026-12-28 19:00'],
  ['every 3 days at 9', 'every 3 days from 2026-12-29 09:00'],
  ['every 2 weeks on Monday at 9', 'every 14 days from 2027-01-04 09:00'],
  ['every other friday at 17:00', 'every 14 days from 2027-01-01 17:00'],
  ['every 6 hours starting at 08:00', 'every 6 hours from 2026-12-28 08:00'],
  ['every 2 days from tomorrow 9:00', 'every 2 days from 2026-12-29 09:00'],
  ['每小时', 'every hour from 2026-12-28 10:20'],
  ['每 6 小时', 'every 6 hours from 2026-12-28 10:20'],
  ['每隔两小时', 'every 2 hours from 2026-12-28 10:20'],
  ['两小时一次', 'every 2 hours from 2026-12-28 10:20'],
  ['每半个小时', 'every 30 minutes from 2026-12-28 10:20'],
  ['每三十分钟', 'every 30 minutes from 2026-12-28 10:20'],
  ['每一个半小时', 'every 90 minutes from 2026-12-28 10:20'],
  ['每两天上午9点', 'every 2 days from 2026-12-29 09:00'],
  ['隔天早上8点', 'every 2 days from 2026-12-29 08:00'],
  ['每隔一天晚上9点', 'every 2 days from 2026-12-28 21:00'],
  ['每两周周一9点', 'every 14 days from 2027-01-04 09:00'],
  ['每小时第15分钟', 'every hour from 2026-12-28 11:15'],
  ['每个整点', 'every hour from 2026-12-28 11:00'],
  ['从8点开始每6小时', 'every 6 hours from 2026-12-28 08:00'],
  ['每 2 小时，从 8:00 起', 'every 2 hours from 2026-12-28 08:00']
]));

test('once: a day, a date, or some time from now', () => all([
  ['today at 15:00', 'once on 2026-12-28 at 15:00'],
  ['tomorrow at noon', 'once on 2026-12-29 at 12:00'],
  ['tonight at 8', 'once on 2026-12-28 at 20:00'],
  ['tonight at midnight', 'once on 2026-12-29 at 00:00'],
  ['once at 15:00', 'once on 2026-12-28 at 15:00'],
  ['once at 9:00', 'once on 2026-12-29 at 09:00'],
  ['the day after tomorrow at 8', 'once on 2026-12-30 at 08:00'],
  ['next Monday at 9', 'once on 2027-01-04 at 09:00'],
  ['on December 30 at 3pm', 'once on 2026-12-30 at 15:00'],
  ['30 Dec 2026 15:00', 'once on 2026-12-30 at 15:00'],
  ['4 July at 9', 'once on 2027-07-04 at 09:00'],
  ['on the 30th at 9', 'once on 2026-12-30 at 09:00'],
  ['2026-12-30T15:00', 'once on 2026-12-30 at 15:00'],
  ['2026-12-30T15:00:00Z', 'once on 2026-12-30 at 23:00'],
  ['12/30 at 9:00', 'once on 2026-12-30 at 09:00'],
  ['in two hours', 'once on 2026-12-28 at 12:21'],
  ['in half an hour', 'once on 2026-12-28 at 10:51'],
  ['in an hour and a half', 'once on 2026-12-28 at 11:51'],
  ['in 3 days at 9', 'once on 2026-12-31 at 09:00'],
  ['in 3 days', 'once on 2026-12-31 at 10:21'],
  ['今天 15:00', 'once on 2026-12-28 at 15:00'],
  ['今晚8点', 'once on 2026-12-28 at 20:00'],
  ['今晚12点', 'once on 2026-12-29 at 00:00'],
  ['明天早上九点', 'once on 2026-12-29 at 09:00'],
  ['明早8点', 'once on 2026-12-29 at 08:00'],
  ['明晚十点半', 'once on 2026-12-29 at 22:30'],
  ['后天中午12点', 'once on 2026-12-30 at 12:00'],
  ['下周一9点', 'once on 2027-01-04 at 09:00'],
  ['本周五 18:00', 'once on 2027-01-01 at 18:00'],
  ['30号下午3点', 'once on 2026-12-30 at 15:00'],
  ['12月30日下午3点', 'once on 2026-12-30 at 15:00'],
  ['十二月三十日下午三点', 'once on 2026-12-30 at 15:00'],
  ['2026年12月30日15时', 'once on 2026-12-30 at 15:00'],
  ['二〇二六年十二月三十一日 9:00', 'once on 2026-12-31 at 09:00'],
  ['2026/12/30 15:00', 'once on 2026-12-30 at 15:00'],
  ['两小时后', 'once on 2026-12-28 at 12:21'],
  ['一个半小时后', 'once on 2026-12-28 at 11:51'],
  ['过两小时', 'once on 2026-12-28 at 12:21'],
  ['三天后上午9点', 'once on 2026-12-31 at 09:00']
]));

test('after another schedule, by its name or its id', () => {
  all([
    ['after "Fetch prices"', 'after "Fetch prices" succeeds'],
    ['after fetch prices', 'after "Fetch prices" succeeds'],
    ['when "Fetch prices" has finished', 'after "Fetch prices" succeeds'],
    ['once Fetch prices is done', 'after "Fetch prices" succeeds'],
    ['after "Fetch prices" ends', 'after "Fetch prices" ends'],
    ['after Fetch prices, whatever happens', 'after "Fetch prices" ends'],
    ['after Fetch prices finishes or fails', 'after "Fetch prices" ends'],
    ['“抓价格”完成后', 'after "抓价格" succeeds'],
    ['抓价格成功后', 'after "抓价格" succeeds'],
    ['抓价格 跑完后', 'after "抓价格" succeeds'],
    ['在“抓价格”结束后', 'after "抓价格" ends'],
    ['不管“抓价格”成功还是失败，结束后都运行', 'after "抓价格" ends'],
    ['每天 9 点的报表完成后', 'after "每天 9 点的报表" succeeds'],
    [`after ${TWIN}`, `after "${TWIN}" succeeds`]
  ]);
  assert.deepEqual(parseWhen('after "Fetch prices" ends', here), { when: { timezone: 'Asia/Shanghai', after: { schedule: PRICES, on: 'end' } } });
  refused([
    ['after "Prices"', 'NO_SCHEDULE', /There are "Fetch prices"/],
    ['“抓价”完成后', 'NO_SCHEDULE', /“抓价格”完成后/],
    ['after Prices', 'NO_SCHEDULE', /no schedule called "prices"/],
    ['after "Twin"', 'SEVERAL_SCHEDULES', new RegExp(`${TWIN}.*${OTHER_TWIN}`)],
    ['after "Fetch prices" fails', 'ONLY_FAILED'],
    ['抓价格失败后', 'ONLY_FAILED'],
    ['after "Fetch prices" on Mondays', 'NOT_UNDERSTOOD', /"mondays"/]
  ]);
  assert.equal(problem('after "Prices"', { ...here, schedules: [] }).code, 'NO_SCHEDULE');
});

test('when files arrive in a folder', () => {
  all([
    ['when a file arrives in C:\\inbox', 'when a file arrives in "C:\\inbox"'],
    ['when an xlsx arrives in "D:\\my files"', 'when a file matching *.xlsx arrives in "D:\\my files"'],
    ['new files in /data/inbox matching *.xlsx', 'when a file matching *.xlsx arrives in "/data/inbox"'],
    ['files arriving in ~/Downloads', 'when a file arrives in "/home/me/Downloads"'],
    ['when files arrive in /data/in and its subfolders', 'when a file matching **/* arrives in "/data/in"'],
    ['when *.jpg or *.png land in C:\\photos\\', 'when a file matching "*.jpg, *.png" arrives in "C:\\photos"'],
    ['when a file matching "report *.csv" arrives in "C:\\My Files"', 'when a file matching "report *.csv" arrives in "C:\\My Files"'],
    ['watch \\\\nas\\share\\in for new files', 'when a file arrives in "\\\\nas\\share\\in"'],
    ['C:\\inbox 里有新文件时', 'when a file arrives in "C:\\inbox"'],
    ['当 D:\\报表 收到 *.xlsx', 'when a file matching *.xlsx arrives in "D:\\报表"'],
    ['D:\\新文件里有新文件', 'when a file arrives in "D:\\新文件"'],
    ['有新的 .pdf 放进 D:\\扫描', 'when a file matching *.pdf arrives in "D:\\扫描"'],
    ['“D:\\我的 报表”里有新的 *.xlsx 文件时', 'when a file matching *.xlsx arrives in "D:\\我的 报表"']
  ]);
  refused([
    ['when a file arrives', 'NO_FOLDER', /"\/home\/me\/inbox"/],
    ['有新文件时', 'NO_FOLDER', /“\/home\/me\/inbox”里有新文件时/],
    ['when a file arrives in Downloads', 'NO_FOLDER'],
    ['when a purple file arrives in C:\\inbox', 'NOT_UNDERSTOOD', /"purple".*quotes/]
  ]);
});

test('a line of a crontab, where a plan can say the same', () => {
  all([
    ['0 9 * * *', 'every day at 09:00'],
    ['30 8 * * 1-5', 'Monday to Friday at 08:30'],
    ['0 9 * * MON,WED,FRI', 'every Monday, Wednesday and Friday at 09:00'],
    ['5 4 * * sun', 'every Sunday at 04:05'],
    ['0 9 * * 0', 'every Sunday at 09:00'],
    ['0 9 * * 7', 'every Sunday at 09:00'],
    ['*/30 * * * *', 'every 30 minutes from 2026-12-28 00:00'],
    ['15 * * * *', 'every hour from 2026-12-28 00:15'],
    ['0 */6 * * *', 'every 6 hours from 2026-12-28 00:00'],
    ['0 9,21 * * *', 'every 12 hours from 2026-12-28 09:00']
  ]);
  refused([
    ['* * * * *', 'TOO_OFTEN'],
    ['0 9,18 * * *', 'CRON', /every day at 09:00 \| every day at 18:00/],
    ['0 */5 * * *', 'CRON', /same time apart/],
    ['0 9 1 * *', 'CRON', /days of the month/],
    ['0 25 * * *', 'CRON', /no line of a crontab/]
  ]);
});

test('what can be read in two ways is asked back, with both readings as examples', () => refused([
  ['Friday at 15:00', 'ONCE_OR_WEEKLY', /every Friday at 15:00 \| 2027-01-01 at 15:00/],
  ['周五下午3点', 'ONCE_OR_WEEKLY', /每周五 15:00 \| 2027-01-01 15:00/],
  ['next Friday at 9', 'WHICH_WEEK', /2027-01-01 at 09:00 \| 2027-01-08 at 09:00/],
  ['5/6 at 9:00', 'WHICH_DATE', /2027-05-06 at 09:00 \| 2027-06-05 at 09:00/],
  ['明天午夜', 'WHICH_MIDNIGHT', /2026-12-29 00:00 \| 2026-12-30 00:00/],
  ['every Monday at 24:00', 'WHICH_MIDNIGHT', /every Monday at 23:59 \| every Tuesday at 00:00/],
  // #483: midnight is one end of the day or the other, whether that comes once, every week or every other one.
  ['every Friday at midnight', 'WHICH_MIDNIGHT', /every Friday at 00:00 \| every Saturday at 00:00/], ['每周日午夜', 'WHICH_MIDNIGHT', /每周日 00:00 \| 每周一 00:00/],
  ['Monday to Friday at midnight', 'WHICH_MIDNIGHT', /every Monday, Tuesday, Wednesday, Thursday and Friday at 00:00 \| every Tuesday, Wednesday, Thursday, Friday and Saturday at 00:00/],
  ['工作日24:00', 'WHICH_MIDNIGHT', /每周一、周二、周三、周四、周五 23:59 \| 每周二、周三、周四、周五、周六 00:00/],
  ['every 2 weeks on Friday at midnight', 'WHICH_MIDNIGHT', /every 14 days from 2027-01-01 00:00 \| every 14 days from 2027-01-02 00:00/],
  ['every 3 days from 2027-01-05 at midnight', 'WHICH_MIDNIGHT', /every 3 days from 2027-01-05 00:00 \| every 3 days from 2027-01-06 00:00/],
  ['Friday at midnight', 'WHICH_MIDNIGHT', /2027-01-01 at 00:00 \| 2027-01-02 at 00:00/], ['Monday at midnight', 'WHICH_MIDNIGHT', /2026-12-29 at 00:00 \| 2027-01-04 at 00:00/],
  // The end of Friday is the beginning of Saturday, in the examples too.
  ['周五晚上十二点', 'WHICH_MIDNIGHT', /每周六 00:00 \| 2027-01-02 00:00/], ['Friday at 24:00', 'WHICH_MIDNIGHT', /every Saturday at 00:00 \| 2027-01-02 at 00:00/],
  ['next Friday night at 12', 'WHICH_WEEK', /2027-01-02 at 00:00 \| 2027-01-09 at 00:00/], ['5/6 晚上十二点', 'WHICH_DATE', /2027-05-07 00:00 \| 2027-06-06 00:00/], ['周一 2026-12-29 晚上十二点', 'OTHER_WEEKDAY', /2026-12-30 00:00 \| 每周二 00:00/],
  ['每隔三天', 'EVERY_OR_GAP', /每 3 天.*每 4 天/],
  ['at 9', 'NO_DAY', /every day at 09:00 \| tomorrow at 09:00/],
  ['下午3点', 'NO_DAY', /每天 15:00 \| 明天 15:00/]
]));

test('what is missing or cannot be is named, with two sentences that work', () => refused([
  ['', 'EMPTY'], ['   ', 'EMPTY'],
  ['every day', 'NO_TIME'], ['每天早上', 'NO_TIME'], ['tomorrow', 'NO_TIME', /2026-12-29 at 08:30/], ['4 July', 'NO_TIME', /2027-07-04/],
  ['weekly at 9', 'NO_WEEKDAY'], ['每周一次', 'NO_WEEKDAY'], ['every 2 weeks at 9', 'NO_WEEKDAY'],
  ['every 2 weeks on Monday and Friday at 9', 'MANY_DAYS'],
  ['every day at 9:00 and 18:00', 'MANY_TIMES', /every day at 09:00 \| every day at 18:00/], ['每天9点和18点', 'MANY_TIMES'], ['twice a day', 'MANY_TIMES', /every 12 hours/], ['每天3次', 'MANY_TIMES', /每 8 小时/],
  ['every minute', 'TOO_OFTEN', /5 minutes/], ['每分钟', 'TOO_OFTEN', /每 5 分钟/], ['every 4 minutes', 'TOO_OFTEN'], ['every 0 hours', 'TOO_OFTEN'],
  ['every 4000 days', 'TOO_FAR'], ['2040-01-01 at 9', 'TOO_FAR'],
  ['every month on the 1st at 9', 'BY_MONTH'], ['每月1号9点', 'BY_MONTH'], ['yearly', 'BY_MONTH'], ['in two months', 'BY_MONTH'],
  ['every day at 9 until Friday', 'ENDS'], ['每天9点到18点每小时', 'WINDOW'], ['every hour from 9am to 5pm', 'WINDOW'],
  ['now', 'NOW'], ['立即', 'NOW'], ['in 0 minutes', 'NOW'],
  ['today at 8:00', 'PAST', /tomorrow at 08:00 \| 2026-12-28 at 20:00/], ['昨天9点', 'PAST'], ['2020-01-01 9:00', 'PAST'], ['今天零点', 'PAST'],
  ['2026-02-30 9:00', 'NO_SUCH_DATE'], ['2月30日 9:00', 'NO_SUCH_DATE'],
  ['every day at 9:75', 'NO_SUCH_TIME'], ['每天25点', 'NO_SUCH_TIME'], ['every hour at minute 75', 'NO_SUCH_TIME'],
  ['every day at 13am', 'WHICH_HOUR'], ['每天晚上3点', 'WHICH_HOUR', /每天 03:00 \| 每天 15:00/],
  ['Monday 2026-12-29 at 9', 'OTHER_WEEKDAY', /is a Tuesday/], ['周一 2026-12-29 9点', 'OTHER_WEEKDAY'],
  ['every Monday every 2 hours', 'TWO_WAYS'], ['in 5 hours at 9', 'TWO_WAYS'],
  ['从1月5日起每天9点', 'STARTS_LATER', /从 2027-01-05 09:00 起每 24 小时/],
  ['every full moon at 9', 'NOT_UNDERSTOOD', /"full moon"/], ['every day around 9', 'NOT_UNDERSTOOD', /around 9/], ['every day at 8 or 9', 'NOT_UNDERSTOOD'], ['随便什么时候', 'NOT_UNDERSTOOD'], ['every', 'NOT_UNDERSTOOD']
]));

/** Loose talk, a line of it for each kind. What the person is told may get better; that nothing is guessed has to stay. */
const LOOSE = `every 2nd Tuesday of the month at 10|the first Monday of each month at 9|last day of the month at 18:00|every quarter at 9|quarterly|every 6 months|monthly at 9|once a month|once a year
in a fortnight|every two weeks|once a week|twice a week at 9|every weekday|on weekends|Monday|Mondays and Thursdays|Monday morning|tomorrow morning|tonight|this afternoon
next week|next week at 9|next month|in a few hours|in some minutes|soon|later|later today|as soon as possible|whenever you like|sometime tomorrow|once|midnight|noon
around noon every day|every day about 8|every day between 8 and 9|every day before 9|every day after 6pm|not before 9 every day|every day at 9 except holidays|every working day except Friday
every day at 8 and every Friday at 17|weekdays at 9 and weekends at 11|every day at 9, 12 and 15|at 9 and 18 every day|several times a day|every few hours|every couple of days
every 30 seconds|every second|every day at sunrise|every day at lunch|every day at 30|31 June at 9|29 February 2027 at 9|2026-13-01 9:00|yesterday|last Monday at 9|an hour ago
at 9 tomorrow or the day after|Monday or Tuesday at 9|if it rains at 9|every day at 9 for a week|every day at 9 ten times|every hour during the day|every hour on weekdays|every 2 hours between 8 and 20
after lunch|after Fetch|when the file is there|when something changes|when the price drops|when a new file arrives
每两周|隔一天9点|每季度|每季度第一天9点|每月最后一天18点|每月|每年|每半年|月底|月初9点|下周|下周9点|下个月|过几天|过一会儿|等会儿|稍后|马上|尽快|有空的时候|今晚|今天下午|明天早上|后天|大后天下午
周一|每周一|周一早上|每个工作日|周末|每天|每天上午|每逢周五|每天中午前|每天9点左右|每天大约9点|每天8点到9点之间|每天9点或10点|每天9点、12点、15点|每天早中晚|每周两次|每隔几小时|每10秒|每秒|每半分钟
每天日出|每天饭点|每天早上15点|每天下午25点|6月31日9点|2027年2月29日9点|13月1日9点|昨天|上周一9点|一小时前|一次|每天9点除了节假日|每个节假日|每天9点持续一周|工作时间每小时|工作日每小时|周一每两小时
下雨的时候|价格变了的时候|有新文件时|备份之后|吃完饭以后|周一或周二9点|明天9点或后天9点|初一十五9点|逢五9点`.split(/[|\n]/);
test('what people say loosely is asked back, as often as a sentence is understood here', () => {
  assert.ok(LOOSE.length > 130, `${LOOSE.length}`);
  for (const text of LOOSE) problem(text);
});
test('a zone in the sentence, and clocks that are changed', () => {
  assert.equal(reading('every day at 9:00 UTC'), 'every day at 09:00 (UTC)');
  assert.equal(reading('每天 9 点 UTC'), 'every day at 09:00 (UTC)');
  assert.equal(reading('every day at 9 America/New_York'), 'every day at 09:00 (America/New_York)');
  assert.equal(reading('每天北京时间9点', { ...here, zone: 'Europe/Berlin' }), 'every day at 09:00 (Asia/Shanghai)');
  // A person names a city or a country.
  for (const [text, zone] of Object.entries({ '每天东京时间 9 点': 'Asia/Tokyo', '每天 9 点（纽约时间）': 'America/New_York', '按德国当地时间每天 9 点': 'Europe/Berlin', '每天美东时间9点': 'America/New_York', 'every day at 9:00 Tokyo time': 'Asia/Tokyo', '9:00 New York time every day': 'America/New_York',
    'every day at 9 in the morning in Berlin': 'Europe/Berlin', 'every day at 9am ET': 'America/New_York', 'every day at 9 Eastern Standard Time': 'America/New_York' })) assert.equal(reading(text), `every day at 09:00 (${zone})`, text);
  assert.equal(reading('every day at 9 local time'), 'every day at 09:00');
  refused([['每天美国时间 9 点', 'NOT_UNDERSTOOD', /"美国"/], ['every day at 9 Mars time', 'NOT_UNDERSTOOD', /"mars"/]]);
  // The clocks go from 01:59 to 03:00 on 8 March 2026, and from 01:59 back to 01:00 on 1 November.
  const spring = { ...here, zone: 'America/New_York', now: Date.parse('2026-03-07T15:20:10Z') }, autumn = { ...spring, now: Date.parse('2026-10-31T15:20:10Z') };
  refused([['tomorrow at 2:30', 'NO_SUCH_TIME', /no 2026-03-08 02:30 in America\/New_York.*01:30 \| 2026-03-08 at 03:30/], ['2026-03-08 at 2:00', 'NO_SUCH_TIME']], spring);
  const times = (text: string, ctx: WhenContext) => { const read = parseWhen(text, ctx); assert.ok('when' in read, text); return nextTimes(whole(read.when), ctx.now); };
  assert.deepEqual(times('tomorrow at 3:00', spring), ['2026-03-08T07:00:00.000Z']);
  assert.deepEqual(times('in 1 day', spring), ['2026-03-08T15:21:00.000Z'], 'a day from now is 24 hours');
  assert.deepEqual(times('every day at 2:30', spring).slice(0, 2), ['2026-03-09T06:30:00.000Z', '2026-03-10T06:30:00.000Z'], 'a day without that time is left out');
  assert.deepEqual(times('tomorrow at 1:30', autumn), ['2026-11-01T05:30:00.000Z'], 'the first of the two');
  assert.deepEqual(times('every day at 1:30', autumn).slice(0, 2), ['2026-11-01T05:30:00.000Z', '2026-11-02T06:30:00.000Z'], 'once, though the clock shows it twice');
  assert.equal(reading('every 2 days at 9', spring), 'every 2 days (each of 24 hours) from 2026-03-08 09:00');
  assert.deepEqual(times('every 2 days at 9', autumn).slice(0, 2), ['2026-11-01T14:00:00.000Z', '2026-11-03T14:00:00.000Z']);
  assert.equal(reading('every hour at :15', { ...here, zone: 'Asia/Kathmandu', now: Date.parse('2026-03-07T15:20:10Z') }), 'every hour from 2026-03-07 21:15');
});

test('any text gets an answer, and one that says no more than it was asked', () => {
  const signs = [...'每天周一二三九点半分钟后前到从起至到和：:，,-/*"“”.0123456789 ', 'every ', 'day ', 'at ', 'in ', 'after ', 'when ', 'file ', 'C:\\', 'pm ', 'until ', 'next ', 'Monday ', '小时', '文件'];
  let seed = 42;
  const any = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  for (let i = 0; i < 4000; i++) {
    const text = Array.from({ length: 1 + any(12) }, () => signs[any(signs.length)]).join('');
    const read = parseWhen(text, here);
    if ('problem' in read) problem(text); else reading(text);
  }
});
