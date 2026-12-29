import { plain } from './whenWords.js';

/** The names in a sentence about when something runs (when.ts): of a folder and its files, and of another schedule. */

/** What stands in quotes is taken as it is. */
const QUOTED = /"([^"]+)"|“([^”]+)”|「([^」]+)」|『([^』]+)』|《([^》]+)》|(?<!\w)'([^']+)'(?!\w)/gu;
const quotedIn = (text: string) => [...text.matchAll(QUOTED)].map(hit => ({ whole: hit[0], said: hit.slice(1).find(Boolean)!.trim() }));
/** What is left once these words, which say nothing more here, are gone. */
const without = (text: string, words: RegExp): string => plain(text).replace(words, ' ').replace(/[\s,，.。;；、:：!！()（）…]+/g, ' ').trim();

// ---------------------------------------------------------------------------------------------------- folders
export interface Folder { folder: string; pattern?: string; /** Words that mean nothing here. */ rest: string }
const FULL_PATH = /^(?:[A-Za-z]:[\\/]|\\\\[^\\]|~(?:[\\/]|$)|\/(?!\/))/;
const PATH_START = /(?<![\p{L}\p{N}])[A-Za-z]:[\\/]|(?<=\p{Script=Han})[A-Za-z]:[\\/]|\\\\[^\\\s]|(?<!\S)~[\\/]|(?<=^|[\s:：,，])\/[\w.-]|(?<=\p{Script=Han})\/[A-Za-z._]/u;
const FILE_WORDS = new RegExp(`\\b(?:when(?:ever)?|once|if|as|soon|each|every|any|some|one|more|or|time|on|a|an|the|new|newly|files?|documents?|items?|is|are|was|has|have|been|gets?|got|arrives?|arrived|arriving|appears?|appeared|appearing|adds?|added|created?|saved?|dropped|drop|puts?|placed|lands?|landed|shows?|up|comes?|coming|came|into|in|to|at|under|inside|of|from|folder|directory|matching|match(?:es)?|named?|names?|called|like|with|whose|changes?|changed|changing|modified|updated?|and|there|then|runs?|start|it|for|watch(?:ing)?|by|this|that)\\b|`
  + '每当|每次|每个|当|只要|如果|一旦|一有|有|出现在?|收到|到达|到了|来了?|新增|新的?|增加|多了?|放进来?|放入|放到|存入|存到|进入|进来|保存到|复制到|下载到|落到|到|里面|里边|里|之中|中|内|下面|下|的|文件夹|目录|资料夹|文件|档案|表格|时候|时|之后|以后|后|就|马上|立即|立刻|自动|运行|执行|跑|启动|一次|了|变化|改变|修改|更新|变动|变|或者?|和|一个|监视|监控|监听|盯着|名为|叫|匹配|类型|格式|为|是|任何|任意|这个|在|去|被|把|将', 'g');
/** After a folder without quotes, in a text without spaces. */
const AFTER_FOLDER = /^(?:这个)?(?:文件夹|目录|资料夹)?(?:里面|里边|里头|里|之中|中|内|下面|下)?(?:一旦|一)?(?:有|出现|收到|新增|来了|多了|放进|放入|存入|进来|的新|新文件|变化|更新|改变)/;
const BELOW = /\b(?:and (?:all )?(?:its|the) sub-?folders|including sub-?folders|recursively|or below it|and below)\b|(?:包括|包含|以及|和|及)?(?:所有|它的)?子(?:文件夹|目录)/;
const GLOB = /(?:\*\*\/)?(?:(?<=^|[\s,，、:：])[\p{L}\p{N}_()[\]~.-]*|[\w()[\]~.-]*)[*?][\w()[\]~.*?-]*(?:\{[\w,. -]+\}[\w.*?-]*)?/gu;
const ENDINGS = 'csv|tsv|xlsx?|xlsm|pdf|txt|md|jsonl?|xml|html?|zip|7z|rar|gz|docx?|pptx?|jpe?g|png|gif|webp|heic|svg|mp4|mov|mkv|avi|mp3|wav|m4a|srt|ass|log|parquet|sqlite|epub|eml|psd';
const ENDING = new RegExp(`(?<![\\w*.])\\.([a-z0-9]{1,8})\\b|(?<![\\w*./\\\\])(${ENDINGS})(?![\\w/\\\\])`, 'gi');

function filesOf(text: string): { patterns: string[]; rest: string } {
  const patterns: string[] = [], below = BELOW.test(plain(text));
  let left = plainCase(text).replace(BELOW, ' ').replace(GLOB, glob => { patterns.push(glob); return ' '; });
  left = left.replace(ENDING, (_all, dotted?: string, bare?: string) => { patterns.push(`*.${dotted ?? bare}`); return ' '; });
  return { patterns: below ? (patterns.length ? patterns : ['*']).map(name => name.startsWith('**/') ? name : `**/${name}`) : patterns, rest: without(left, FILE_WORDS) };
}
const plainCase = (text: string): string => text.normalize('NFKC');

/** Without the slash at its end, except where the slash is all there is. */
const bare = (folder: string): string => folder.replace(/[。，,.;；、\s]+$/, '').replace(/(?<=[^\\/:])[\\/]+$/, '');

function folderOf(text: string): Folder | undefined {
  const quoted = quotedIn(text), named = quoted.find(({ said }) => FULL_PATH.test(said));
  if (named) {
    // Another name in quotes is that of the files.
    const files = quoted.filter(item => item !== named && /[*?]|\.[a-z\d]{1,8}$/i.test(item.said)), { patterns, rest } = filesOf([named, ...files].reduce((left, { whole }) => left.replace(whole, ' '), text)), all = [...files.map(({ said }) => said), ...patterns];
    return { folder: bare(named.said), ...(all.length ? { pattern: all.join(', ') } : {}), rest };
  }
  const start = PATH_START.exec(text);
  if (!start) return undefined;
  const lead = text.slice(0, start.index), tail = text.slice(start.index);
  // It may end at any space, or in Chinese where the sentence goes on. The first end after which every word means something is taken.
  const ends = [...tail].map((_sign, i) => i).filter(i => i > 1 && (/\s/.test(tail[i]) || !/[\\/]/.test(tail[i - 1]) && AFTER_FOLDER.test(tail.slice(i)))).concat(tail.length);
  const reads = [...new Set(ends)].map(end => ({ folder: bare(tail.slice(0, end)), ...filesOf(`${lead} ${tail.slice(end)}`) })), { folder, patterns, rest } = reads.find(read => !read.rest) ?? reads[0];
  return { folder, ...(patterns.length ? { pattern: patterns.join(', ') } : {}), rest };
}

/** The folder a sentence is about. `~` is the home folder. */
export function readFolder(text: string, home?: string): Folder | undefined {
  const found = folderOf(text);
  return found && home && /^~/.test(found.folder) ? { ...found, folder: home.replace(/[\\/]+$/, '') + found.folder.slice(1) } : found;
}
/** Whether it speaks of files that come, though it names no folder. */
export const speaksOfFiles = (text: string): boolean => /\bfiles?\b.*\b(?:arriv|appear|added|lands?|dropped|new)|\bnew\b.*\bfiles?\b|新.*文件|文件.*(?:到|出现|来)/.test(plain(text));

// ---------------------------------------------------------------------------------------------------- other schedules
export interface Follows { ids: string[]; name: string; on: 'success' | 'end'; /** It is to run when the other one has failed, and only then. */ onlyFailed: boolean; rest: string }
const ENDS_WORDS = new RegExp('\\b(?:right|directly|immediately|straight|after(?:wards)?|when(?:ever)?|once|as|soon|each|every|time|following|on|the|a|schedules?|automation|job|task|runs?|ran|of|has|have|is|been|was|it|ends?|ended|finish(?:es|ed)?|completes?|completed|succeeds?|succeeded|success(?:fully)?|done|over|stops?|stopped|and|or|fails?|failed|not|whatever|happens?|no|matter|what|how|whether|even|if|regardless|either|way|result|outcome|came|comes|then|start|this)\\b|'
  + '等到|等|当|每当|每次|只要|一旦|在|定时任务|任务|计划|自动化|运行|执行|跑|成功与否|是否成功|成功|顺利|结束|完成|做完|完|停止|之后|以后|后|的时候|时候|时|了|就|再|马上|立即|立刻|接着|开始|启动|无论|不管|不论|成败|如何|怎样|失败|还是|或者?|也|都|和|的|是', 'g');
const FOLLOWING = /\b(?:after|following|as soon as)\b|\b(?:when(?:ever)?|once|each time|every time)\b.*\b(?:ends?|ended|finish(?:es|ed)?|completes?|completed|succeeds?|succeeded|done|over|fails?|failed)\b|(?:之后|以后|后|完时?|成功时|结束时|完成时)(?:都|也|就|再|马上|立即|立刻|接着)*(?:运行|执行|跑|启动|开始)?[。.!！]?$/;
const FAILED = /\bfail(?:s|ed)?\b|失败/, EITHER = /\b(?:or|whatever|regardless|no matter|either way|even if|whether)\b|无论|不管|不论|成败|还是|或|也|成功与否|是否/, ENDED = /\b(?:ends?|ended|over|stops?|stopped)\b|结束|停止/;

const outcomeOf = (words: string): Pick<Follows, 'on' | 'onlyFailed'> => ({ on: ENDED.test(words) || FAILED.test(words) || EITHER.test(words) ? 'end' : 'success', onlyFailed: FAILED.test(words) && !EITHER.test(words) });

/** The schedule after which this one runs, by its name or its id. A name without quotes has to be one of those there are. */
export function readFollows(text: string, schedules: ReadonlyArray<{ id: string; name: string }>, inQuotes: boolean): Follows | undefined {
  const known = (name: string) => schedules.filter(item => item.id === name.trim() || plain(item.name) === plain(name)).map(({ id }) => id);
  if (inQuotes) {
    const [first] = quotedIn(text), words = first && plain(text.replace(first.whole, ' '));
    return first && FOLLOWING.test(words) ? { ids: known(first.said), name: first.said, ...outcomeOf(words), rest: without(words, ENDS_WORDS) } : undefined;
  }
  const said = plain(text);
  for (const name of new Set(schedules.flatMap(item => [item.id, plain(item.name)]).sort((a, b) => b.length - a.length))) {
    const at = said.indexOf(name), words = `${said.slice(0, Math.max(0, at))} ${said.slice(at + name.length)}`;
    if (!name || at < 0 || /\w/.test(name[0]) && /\w/.test(said[at - 1] ?? '') || /\w/.test(name.at(-1)!) && /\w/.test(said[at + name.length] ?? '')) continue;
    if (FOLLOWING.test(words.trim()) && !without(words, ENDS_WORDS)) return { ids: known(name), name, ...outcomeOf(words), rest: '' };
  }
  return undefined;
}

/** The name of a schedule that a sentence seems to mean and that there is not. */
export function meantSchedule(text: string): string | undefined {
  const said = plain(text);
  if (!FOLLOWING.test(said)) return undefined;
  const en = /^(?:(?:right|directly|immediately) )?(?:after|following|as soon as|when(?:ever)?|once|each time|every time)\s+(?:the )?(.+?)(?:\s+(?:has|is|have))?(?:\s+(?:ends?|ended|finish(?:es|ed)?|completes?|completed|succeeds?|succeeded|done|over|fails?|failed))?[.!]?$/.exec(said);
  const zh = /^(?:在|等到?|当|每当|每次)?\s*(.+?)\s*(?:运行|执行|跑)?(?:成功|顺利)?(?:结束|完成|做完|完|成功|失败)?(?:之后|以后|后|时)?(?:就|再|马上|立即|立刻|接着)?(?:运行|执行|跑|启动|开始)?[。.!！]?$/.exec(said);
  return (en ?? zh)?.[1]?.replace(/^["“'「]|["”'」]$/g, '').trim() || undefined;
}
