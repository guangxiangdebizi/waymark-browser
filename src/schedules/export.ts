import { localTime, onClock, type TableColumn, type TableInput } from '../core/tableExport.js';
import { metricKeys } from './metadata.js';
import { runEpochs, type RunContext } from './context.js';
import type { Plan } from './plan.js';
import { tablesOf, type ResultTable } from './results.js';
import type { Held } from './held.js';
import type { Starter } from './starter.js';
import type { Why } from './why.js';

/** What the store keeps of one run, as far as a table shows it. */
export interface RunReport {
  context?: RunContext;
  run?: string; at: string; status: string; message?: string; trigger?: string; startedBy?: Starter; arrived?: string[]; durationMs?: number; code?: string; why?: Why; latestAt?: string; netError?: string; held?: Held; recipeRun?: string; analysis?: string; review?: string; rows?: number; result?: unknown; summary?: string;
  features?: { characters: number; lines: number; numbers: number; metadata?: Record<string, unknown> };
  change?: { delta?: Record<string, number> };
  /** Times before it that came and went without a run, the first and the last of them. */
  missed?: number; missedFrom?: string; missedTo?: string;
  /** Its large result is gone, and `result` is only the beginning. */
  resultMissing?: boolean;
}
type Row = Record<string, unknown>;
export type Translate = (message: string, values?: unknown[]) => string;

/** The table a run was made for: the rows a module returned, or its first block that is a table. */
const returnedRows = ({ result }: RunReport): Row[] => tablesOf(result)[0]?.rows ?? [];
/** The table of a run that has all it read, where the first one shows what stands out. */
const wholeOf = ({ result }: RunReport): ResultTable | undefined => { const tables = tablesOf(result); return tables.find(({ whole }) => whole) ?? tables[0]; };
/** The columns the tables name themselves, those of all runs together, with their times as the clock on the wall says them. */
const namesOf = (tables: Array<Pick<ResultTable, 'columns'> | undefined>, zone: string): TableColumn[] => [...new Map(tables.flatMap(table => table?.columns ?? []).map(({ time, ...column }) => [column.key, { ...column, ...(time ? { label: `${column.label ?? column.key} (${zone})`, show: onClock(zone) } : {}) }])).values()];
/** On the screen a title leads to its page. In a file the address has a column of its own. */
const withAddress = (columns: TableColumn[], t: Translate): TableColumn[] => columns.some(({ key }) => key === 'url') ? columns : [...columns, { key: 'url', label: t('网址') }];

const METRICS: Readonly<Record<string, string>> = { views: '播放量', likes: '点赞', comments: '评论', shares: '分享', downloads: '下载次数', plays: '游玩 / 播放次数（按页面定义）', ratings: '评分次数', reviews: '评价数' };
const STATES: Readonly<Record<string, string>> = { running: '运行中', failed: '失败', succeeded: '已完成', interrupted: '运行中断', skipped: '已跳过' };
const REVIEWS: Readonly<Record<string, string>> = { adopt: '已采纳', reject: '未采纳' };
const TRIGGERS: Readonly<Record<string, string>> = { manual: '手动', scheduled: '定时', after: '接在另一个任务后面', files: '来了新文件' };
/** By the clock, by hand, or by what a schedule waits for: the end of another one, which `setOffBy` names, or files. */
const setOff = ({ trigger, startedBy, arrived }: RunReport): Row => startedBy?.by === 'after' ? { trigger: 'after', setOffBy: startedBy.name } : startedBy?.by === 'files' ? { trigger: 'files', setOffBy: arrived?.join('\n') } : { trigger };

/** One line for each run: what happened, what was counted and what was concluded. */
function runRow(run: RunReport, provenance: Row): Row {
  const { characters, lines, numbers, metadata = {} } = run.features ?? {};
  const row: Row = { at: run.at, status: run.status, message: run.message, ...setOff(run), seconds: run.durationMs === undefined ? undefined : Math.round(run.durationMs / 100) / 10, code: run.code, missed: run.missed || undefined };
  for (const key of metricKeys) { row[key] = metadata[key]; row[`${key}Change`] = run.change?.delta?.[key]; }
  Object.assign(row, { published: metadata.published, characters, lines, numbers, rows: run.rows, analysis: run.analysis, review: run.review, run: run.run });
  // What a module returned that is no list of rows still belongs to its run.
  if (run.result !== undefined && !returnedRows(run).length) row.result = run.result;
  return { ...Object.fromEntries(Object.entries(row).filter(([, value]) => value !== undefined)), ...provenance };
}

function runColumns(rows: readonly Row[], zone: string, t: Translate): TableColumn[] {
  const known: Record<string, Omit<TableColumn, 'key'>> = {
    at: { label: t('时间（{0}）', [zone]), show: localTime(zone) }, status: { label: t('状态'), show: value => Object.hasOwn(STATES, String(value)) ? t(STATES[String(value)]) : value },
    message: { label: t('说明') }, trigger: { label: t('触发方式'), show: value => Object.hasOwn(TRIGGERS, String(value)) ? t(TRIGGERS[String(value)]) : value }, seconds: { label: t('耗时（秒）') }, code: { label: t('错误代码') }, missed: { label: t('此前错过次数') }
  };
  for (const key of metricKeys) { known[key] = { label: t(METRICS[key] ?? key) }; known[`${key}Change`] = { label: t('{0}（变化）', [t(METRICS[key] ?? key)]) }; }
  Object.assign(known, {
    published: { label: t('发布时间') }, characters: { label: t('字符数') }, lines: { label: t('行数') }, numbers: { label: t('数字个数') }, rows: { label: t('返回行数') }, analysis: { label: t('AI 分析') },
    review: { label: t('评估'), show: (value: unknown) => Object.hasOwn(REVIEWS, String(value)) ? t(REVIEWS[String(value)]) : value }, run: { label: t('运行编号') }, result: { label: t('返回内容') }, setOffBy: { label: t('由什么触发') }
  });
  const present = new Set(rows.flatMap(Object.keys));
  return Object.entries(known).filter(([key]) => present.has(key)).map(([key, rest]) => ({ key, ...rest }));
}

/** Rows that one run or several returned; with several, each says when it was collected. A name the rows use themselves is theirs. */
function annotated(runs: readonly RunReport[], epochs: Map<string, number>) {
  // A module owns every column it returned, even one with the same name as ours.
  const names = new Set(runs.flatMap(run => tablesOf(run.result).flatMap(table => table.rows.flatMap(Object.keys))));
  let prefix = 'waymark';
  while ([...names].some(name => name.startsWith(prefix + '.'))) prefix = '_' + prefix;
  return ({ run, context }: RunReport): Row => {
    if (!context) return {};
    const fields: Row = { epoch: run && epochs.get(run), ...context };
    return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined).map(([name, value]) => [prefix + '.' + name, value]));
  };
}

/** The other tables of the runs, those of one title together. */
function furtherTables(runs: readonly RunReport[], rowOf: (run: RunReport, row: Row) => Row, zone: string, t: Translate): Array<{ name: string; rows: Row[]; columns: TableColumn[] }> {
  const named = new Map<string, { rows: Row[]; columns: TableColumn[] }>();
  for (const run of runs) for (const [index, table] of tablesOf(run.result).slice(1).entries()) {
    const name = table.title ?? t('表格 {0}', [index + 2]), before = named.get(name);
    named.set(name, { rows: [...(before?.rows ?? []), ...table.rows.map(row => rowOf(run, row))], columns: [...new Map([...(before?.columns ?? []), ...namesOf([table], zone)].map(column => [column.key, column])).values()] });
  }
  return [...named].map(([name, table]) => ({ name, ...table }));
}

/**
 * The runs of a schedule as a table (#121). Where runs returned rows, these are the table, because they are what the
 * plan was made for, and the runs stand beside it; otherwise the runs are. `omitted`: older runs that were left out.
 */
export function runsTable(plan: Pick<Plan, 'name' | 'timezone' | 'url' | 'module'> & { recipe?: { id: string } }, runs: readonly RunReport[], t: Translate, { omitted = 0, single = false, epochs = runEpochs(runs) } = {}): TableInput {
  const provenance = annotated(runs, epochs), context = new Map(runs.map(run => [run, provenance(run)]));
  const rowOf = (run: RunReport, row: Row) => ({ ...(single ? {} : { collectedAt: run.at }), ...row, ...context.get(run) });
  const zone = plan.timezone, history = runs.map(run => runRow(run, context.get(run)!)), rows = runs.flatMap(run => returnedRows(run).map(row => rowOf(run, row)));
  const columns = runColumns(history, zone, t);
  const failed = runs.filter(run => run.status !== 'succeeded' && run.status !== 'running').length;
  const cut = runs.filter(run => run.resultMissing).length;
  const summary = {
    [t('任务名称')]: plan.name, [t('来源')]: plan.url ?? plan.module ?? plan.recipe?.id, [t('时区')]: zone, [t('运行次数')]: runs.length, [t('未成功')]: failed,
    ...(omitted ? { [t('更早的运行（未包含）')]: omitted } : {}), ...(cut ? { [t('结果文件已删除、只剩开头的运行')]: cut } : {})
  };
  const ownTime = runs.some(run => returnedRows(run).some(row => Object.hasOwn(row, 'collectedAt')));
  const timed = single || ownTime ? [] : [{ key: 'collectedAt', label: t('采集时间（{0}）', [zone]), show: localTime(zone) }], whole = runs.map(wholeOf);
  return {
    title: plan.name, summary, summaryName: t('概要'),
    // Programs read the CSV of a module by its header, which has always been the names in its rows, in their order. What the module calls its columns is for people.
    ...(rows.length ? { rows, columns: [...timed, ...namesOf(runs.map(({ result }) => tablesOf(result)[0]), zone)], ...(plan.module ? { csvColumns: timed } : {}),
      ...(whole.some(table => table?.whole) ? { csv: { rows: runs.flatMap((run, i) => (whole[i]?.rows ?? []).map(row => rowOf(run, row))), columns: [...timed, ...withAddress(namesOf(whole, zone), t)] } } : {}),
      more: [...furtherTables(runs, rowOf, zone, t).map(table => ({ ...table, columns: [...timed, ...table.columns] })), { name: t('运行记录'), rows: history, columns }] } : { rows: history, columns })
  };
}
