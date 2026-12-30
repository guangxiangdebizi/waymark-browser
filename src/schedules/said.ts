import type { Words } from './context.js';
import { failureText, PAGE_REFUSED } from './failure.js';
import { draftText, type Held } from './held.js';
import type { Why } from './why.js';

/** Who reads: the language, and the clock on their wall. */
export interface Reader extends Words { zone: string }
/** What a record keeps of how a run ended. */
export interface Ending { status: string; at: string; latestAt?: string; message?: string; code?: string; why?: Why; netError?: string; retryAfterMs?: number; held?: Held }

/** Making one takes a hundred times as long as using it. */
const FORMATS = new Map<string, Intl.DateTimeFormat>();
function formatIn(locale: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = locale + JSON.stringify(options), format = FORMATS.get(key) ?? new Intl.DateTimeFormat(locale, options);
  FORMATS.set(key, format);
  return format;
}
const MOMENT = { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } as const;
export const momentText = (at: string | number, { locale, zone }: Pick<Reader, 'locale' | 'zone'>): string => formatIn(locale, { timeZone: zone, ...MOMENT }).format(new Date(at));
/** A day as people write it: with the hour while it is fresh, and with its year where that is not the one of `now`. */
export function dayText(at: string | number, now: number, reader: Pick<Reader, 'locale' | 'zone'>): string {
  const { locale, zone: timeZone } = reader, when = new Date(at), year = (value: Date) => formatIn('en', { timeZone, year: 'numeric' }).format(value);
  if (Math.abs(now - when.getTime()) < 2 * 86_400_000) return momentText(at, reader);
  return formatIn(locale, { timeZone, month: 'short', day: 'numeric', ...(year(when) === year(new Date(now)) ? {} : { year: 'numeric' }) }).format(when);
}

const ISO = String.raw`\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?Z`;
/** Two sentences one after the other. */
const both = ({ locale }: Reader, ...sentences: string[]): string => sentences.join(/^(?:zh|ja)/.test(locale) ? '' : ' ');
const hostOf = (text: string): string => { try { return new URL(text).hostname || text; } catch { return text; } };
type Say = (match: string[], reader: Reader) => string;
const says = (key: string) => (_: unknown, { t }: Reader): string => t(key);

/** What a site answered instead of its page: `login_wall`, `challenge`, `HTTP 429`. */
function refusal(reason: string, { t }: Reader): string {
  const status = /^HTTP (\d{3})$/.exec(reason)?.[1];
  if (reason === 'login_wall') return t('网站要求先登录，所以没有读到。');
  if (reason === 'challenge') return t('网站要求证明是真人，所以没有读到。');
  return status === '429' ? t('网站返回了 429：它嫌来得太频繁。') : status ? t(PAGE_REFUSED, [status]) : t('网站拒绝了访问（{0}）。', [reason]);
}
const REASON = String.raw`(login_wall|challenge|HTTP \d{3})`;

const TIME_OVER = '到了时限还没有运行完。可以在“编辑”里延长最长运行时间。', RESTS_TOO = '去 {0} 的其他任务也等到 {1} 以后。';
type Values = Record<string, string>;
const plain = (key: string) => (_: Values, { t }: Reader): string => t(key);
/** One sentence for each code of why.ts, made here because here the language and the clock of the reader are known. */
const WHYS: Readonly<Record<Why['code'], (values: Values, reader: Reader) => string>> = {
  SITE_REFUSED: ({ reason, pages, until }, reader) => until ? both(reader, refusal(reason, reader), reader.t(RESTS_TOO, [hostOf(pages), momentText(until, reader)])) : refusal(reason, reader),
  SITE_RESTS: ({ pages, until }, reader) => reader.t('{0} 上次拒绝了访问，所以等到 {1} 以后再去。', [hostOf(pages), momentText(until, reader)]),
  SITE_JUST_VISITED: ({ site, until }, reader) => reader.t('{0} 刚去过，等到 {1} 以后再去。', [hostOf(site), momentText(until, reader)]),
  SITE_FULL: ({ site, until }, reader) => reader.t('{0} 的访问次数到了上限，等到 {1} 以后再去。', [hostOf(site), momentText(until, reader)]),
  OTHER_SITE: plain('网页跳到了另一个网站，所以没有读。'), IS_A_FILE: plain('这个网址是一个文件，不是网页。'), NOT_LOADED: plain('网页没有加载完。'),
  NOTHING_READ: ({ first }, { t }) => first ? t('这次一个都没读到。第一个的原因：{0}。', [first]) : t('网页打开了，但是没读到内容。'), STEP_FAILED: ({ step }, { t }) => t('脚本里的一步没有做成（{0}），所以停在了那里。', [step]),
  NEEDS_INPUTS: plain('这个脚本要先填写内容，而定时运行时没有人填。'), NOT_READ_ONLY: plain('这个脚本不只是读取网页，定时任务不会运行它。'),
  PROFILE_GONE: ({ profile }, reader) => reader.t('账号 {0} 已经不在了，请给这个任务换一个。', [reader.profile?.(profile) ?? profile]), NO_TAB: plain('它用的标签页没能打开，或者被别人接管了。'),
  NO_MODEL: plain('还没有设置本机 AI 模型。'), MODEL_FAILED: plain('本机 AI 没有给出分析，读到的内容已经保存。'), NOT_COLLECTED: plain('打开或读取网页时出了错，细节在溯源记录里。'), NOT_SAVED: plain('读到了内容，但是没能保存。看看磁盘还有没有空间。'),
  OTHER_VERSION: ({ recipe, wanted, there }, { t }) => t('这个任务用的是 {0} {1}，而装着的是 {2}。编辑任务，换成新版本。', [recipe, wanted, there]),
  TIME_OVER: plain(TIME_OVER), WORK_LEFT: plain('时间到了，还有剩余。'), WAYMARK_ENDED: plain('Waymark 中途退出'),
  PROGRAM_GONE: ({ path }, { t }) => t('脚本已经不在原来的位置：{0}。放回去，或者从新位置再添加一次。', [path]),
  // What a script said itself stays as it is.
  PROGRAM_FAILED: ({ exit, words }, { t }) => [t('脚本没有正常结束（退出码 {0}）。', [exit]), words].filter(Boolean).join(' ')
};

/**
 * For records of 0.43.0 and before, which had the message alone: the sentence is found by what it looks like. Nothing is
 * added here. What a run ends with today says so by its code, and by its values (why.ts).
 */
const SENTENCES: ReadonlyArray<[RegExp, Say]> = [
  [new RegExp(String.raw`^Schedule stopped: ${REASON}\.(?: Other schedules for (\S+) rest until (${ISO})\.)?`), ([, reason, pages, until], reader) =>
    until ? both(reader, refusal(reason, reader), reader.t(RESTS_TOO, [hostOf(pages), momentText(until, reader)])) : refusal(reason, reader)],
  [new RegExp(String.raw` answered "([^"]+)"\. This and other schedules stay away from (\S+) until (${ISO})`), ([, reason, pages, until], reader) =>
    both(reader, refusal(reason, reader), reader.t(RESTS_TOO, [hostOf(pages), momentText(until, reader)]))],
  [new RegExp(String.raw`site_cooldown\. (\S+) answered "[^"]+"; visits resume after (${ISO})`), ([, pages, until], reader) => reader.t('{0} 上次拒绝了访问，所以等到 {1} 以后再去。', [hostOf(pages), momentText(until, reader)])],
  [new RegExp(String.raw`site_paced\. (\S+) (?:was visited|has had a long session).*; visits resume after (${ISO})`), ([, site, until], reader) => reader.t('{0} 刚去过，等到 {1} 以后再去。', [hostOf(site), momentText(until, reader)])],
  [new RegExp(String.raw`site_paced\. (\S+) .*; visits resume after (${ISO})`), ([, site, until], reader) => reader.t('{0} 的访问次数到了上限，等到 {1} 以后再去。', [hostOf(site), momentText(until, reader)])],
  [/^Schedule stopped: navigation outside the configured origin/, says('网页跳到了另一个网站，所以没有读。')],
  [/^Schedule stopped: the address is a file/, says('这个网址是一个文件，不是网页。')],
  [/^Schedule stopped: the page did not finish loading/, says('网页没有加载完。')],
  [/^Schedule stopped: the script needs inputs/, says('这个脚本要先填写内容，而定时运行时没有人填。')],
  [/^Schedule requires a read-only script/, says('这个脚本不只是读取网页，定时任务不会运行它。')],
  [/^Profile "(.+)" no longer exists/, ([, name], { t, profile }) => t('账号 {0} 已经不在了，请给这个任务换一个。', [profile?.(name) ?? name])],
  [/^Schedule (?:could not create a tab|tab has been taken over)/, says('它用的标签页没能打开，或者被别人接管了。')],
  [/^Local model not configured/, says('还没有设置本机 AI 模型。')],
  [/^Local model failed/, says('本机 AI 没有给出分析，读到的内容已经保存。')],
  [/^Browser collection failed/, says('打开或读取网页时出了错，细节在溯源记录里。')],
  [/^The schedule is for (\S+) (\S+), and (\S+) is installed/, ([, id, wanted, there], { t }) => t('这个任务用的是 {0} {1}，而装着的是 {2}。编辑任务，换成新版本。', [id, wanted, there])],
  // Of a script that ran as an automation (ecosystem/programs). What it said itself stays as it is.
  [/^Its time was over, so the program was ended/, says(TIME_OVER)],
  [/^The (?:time was over before everything was read|run's time was over)/, says('时间到了，还有剩余。')],
  [/^(\S.*) is not there\. It was moved, renamed or deleted\./, ([, path], { t }) => t('脚本已经不在原来的位置：{0}。放回去，或者从新位置再添加一次。', [path])],
  [/ ended with exit code (\d+)(?:: ([^]+)| and said nothing\.)$/, ([, exit, words], reader) => [reader.t('脚本没有正常结束（退出码 {0}）。', [exit]), words].filter(Boolean).join(' ')],
  [/^Execution deadline exceeded/, says(TIME_OVER)],
  [/^(?:Worker stopped|Waymark ended before)/, says('Waymark 中途退出')],
  [/^Miss(?:ed window|ed its time)/, says('发现时已经太晚，所以没有补做。')]
];

const NOT_FOUND = says('网页上没找到要操作的地方，网站可能改版了。'), NOT_IN_TIME = says('等了很久，网页没有变成该有的样子，所以停在了那一步。');
const BY_CODE: Readonly<Record<string, (run: Ending, reader: Reader) => string>> = {
  FAILING: (run, reader) => reader.t('下次尝试不早于 {0}。修好后手动运行一次或重新保存，即恢复原来的频率。', [momentText(Date.parse(run.latestAt ?? run.at) + (run.retryAfterMs ?? 0), reader)]),
  DEADLINE: says(TIME_OVER), MISSED: says('发现时已经太晚，所以没有补做。'),
  NOTHING_NEW: says('不可能有新内容，所以没有运行。'), DONE: says('模块报告工作已全部完成，定时运行已关闭。'),
  GATED: ({ held }, reader) => draftText(held, reader), STOPPED: says('已手动停止'), RUN_STOPPED: says('已手动停止'), TIME_BOX: says('时间到了，还有剩余。'), DIED: says('Waymark 中途退出'),
  SITE_DEADLOCK: says('另一个任务在它要去的网站上，又在等它占着的网站，所以这次让出，让另一个任务继续。'),
  // A recipe's own steps (ecosystem/recipes/steps.ts) and the programs it starts (ecosystem/programs).
  CHALLENGE: (_, reader) => refusal('challenge', reader), PHASE_BUDGET: NOT_IN_TIME, WAIT_UNTIL: NOT_IN_TIME, REPEAT_UNTIL: NOT_IN_TIME,
  TARGET_NOT_FOUND: NOT_FOUND, PACK_TARGET_NOT_FOUND: NOT_FOUND, TARGET_NOT_IN_PACK: NOT_FOUND,
  ORIGIN_BLOCKED: says('网页跳到了另一个网站，所以没有读。'), NAVIGATED_TO_DOWNLOAD: says('这个网址是一个文件，不是网页。'),
  ASKED_FOR_INPUT: says('脚本停下来等人输入，但自动运行时没有人在。改成参数，它就会变成表单里的一个框。'), SCRIPT_ERROR: says('脚本本身有写错的地方，没有跑起来。'),
  PROGRAM_CHANGED: says('脚本在你允许之后被改过，所以没有运行。看一遍新的内容，再添加一次。')
};

/**
 * Why a run ended as it did, for people; nothing for one that did its work. The words of a module or a script are its
 * own and stay as they are, except for the times in them.
 */
export function saidOf(run: Ending, reader: Reader): string | undefined {
  const { status, code = '', message = '', why } = run;
  if (status === 'running' || status === 'succeeded' && code !== 'DONE') return undefined;
  if (why && Object.hasOwn(WHYS, why.code)) return WHYS[why.code](Object.fromEntries(Object.entries(why.values ?? {}).map(([name, value]) => [name, String(value)])), reader);
  if (Object.hasOwn(BY_CODE, code)) return BY_CODE[code](run, reader);
  const known = failureText(reader.t, run);
  if (known) return known;
  const text = message.replace(/^(?:failed|check_failed|stopped|interrupted|skipped): /, '');
  for (const [pattern, say] of SENTENCES) { const match = pattern.exec(text); if (match) return say(match, reader); }
  return text.replace(new RegExp(ISO, 'g'), at => momentText(at, reader)) || undefined;
}
