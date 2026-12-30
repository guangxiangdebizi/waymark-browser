import type { TableColumn, TableInput, TableSheet } from '../core/tableExport.js';
import type { InsightReport } from './Insights.js';

type Translate = (message: string, values?: unknown[]) => string;

/** What each metric is called where people read it; the id stays in a column of its own. */
export const METRIC_NAMES: Readonly<Record<string, string>> = {
  agents: 'AI 数量', sessions: '会话数', tabs: '标签页数', calls: '工具调用次数', actions: '动作次数', navigations: '打开页面次数', snapshots: '快照次数', reads: '读取次数', scriptsRun: '运行的网页脚本', scriptsReadOnly: '其中只读取的', screenshots: '截图数量',
  successRate: '动作成功率', failures: '失败次数', challengesDetected: '遇到的人机验证', ocrRuns: '本地识别次数', ocrSolved: '本地识别成功', ocrSuccessRate: '本地识别成功率', humanHandoffs: '交给人处理', blockedByChallenge: '被验证拦下的操作',
  pointerPaths: '鼠标轨迹条数', pointerClicks: '鼠标点击次数', humanKeystrokes: '键入字符数', isolatedPastes: '隔离粘贴次数', idleBehaviours: '空闲行为次数', idleMoves: '空闲移动次数', idleScrolls: '空闲滚动次数', idleVisits: '空闲浏览次数',
  pacingSeconds: '拟人节奏等待', browserSeconds: '浏览器执行时间', thinkSeconds: 'AI 思考时间', waitSeconds: '等待页面时间', tokensBrowserIo: '浏览器往返 Token', tokensReported: 'AI 上报的 Token',
  tokensSavedCaptcha: '本地识别验证码省下的 Token', secondsSavedCaptcha: '本地识别验证码省下的时间', tokensSavedDiffs: '返回变化而非整页省下的 Token', tokensSavedTruncation: '长页面未发送的 Token', tokensSavedVsScreenshots: '文字快照代替截图省下的 Token',
  tokensSavedBatch: '合并步骤省下的 Token', tokensWastedRedundantSnapshots: '重复快照浪费的 Token'
};
const UNITS: Readonly<Record<string, string>> = { percent: '%', ms: '毫秒', tokens: 'Token', chars: '字符', seconds: '秒' };

const columns = (t: Translate, names: Readonly<Record<string, string>>): TableColumn[] => Object.entries(names).map(([key, label]) => ({ key, label: t(label) }));
/** Only the columns that are named: the rest of the report is for programs, which take JSON. */
const pick = (rows: ReadonlyArray<object>, names: Readonly<Record<string, string>>) => rows.map(row => Object.fromEntries(Object.keys(names).map(key => [key, (row as Record<string, unknown>)[key]])));

/** Those that are no AI, as the pages call them (src/app/shell/charts.js). */
const OWN: Readonly<Record<string, string>> = { 'waymark-scheduler': '定时任务', human: '人工', unknown: '未知' };

const TABLES: ReadonlyArray<{ name: string; names: Readonly<Record<string, string>>; rows: (report: InsightReport, t: Translate) => ReadonlyArray<object> }> = [
  { name: 'AI 对比', names: { label: 'AI', sessions: '会话数', calls: '工具调用次数', actions: '动作次数', failures: '失败次数', successRate: '动作成功率', tokensEstimated: 'Token（估算）', lastSeen: '最近活动' }, rows: (report, t) => report.agents.map(one => Object.hasOwn(OWN, one.agent) ? { ...one, label: t(OWN[one.agent]) } : one) },
  { name: '每日', names: { day: '日期', calls: '工具调用次数', actions: '动作次数', failures: '失败次数', challenges: '遇到的人机验证', tokens: 'Token（估算）' }, rows: report => report.daily },
  { name: '网站', names: { host: '网站', navigations: '打开页面次数', actions: '动作次数', failures: '失败次数', challenges: '遇到的人机验证', p50NavigateMs: '加载 p50（毫秒）', p90NavigateMs: '加载 p90（毫秒）' }, rows: report => report.sites },
  { name: '工具', names: { tool: '工具', calls: '工具调用次数', failures: '失败次数', avgMs: '平均耗时（毫秒）', tokens: 'Token（估算）' }, rows: report => report.tools },
  { name: '失败原因', names: { category: '原因', count: '次数' }, rows: report => report.failures.byCategory }
];

/** The report as a table of its metrics, with the breakdowns behind it (#121). Estimates stay marked as such. */
export function insightsTable(report: InsightReport, t: Translate): TableInput {
  const more: TableSheet[] = TABLES.map(({ name, names, rows }) => ({ name: t(name), rows: pick(rows(report, t), names), columns: columns(t, names) })).filter(sheet => sheet.rows.length);
  return {
    title: t('数据面板（最近 {0} 天）', [report.range.days]),
    rows: report.metrics.map(({ id, value, unit, estimate }) => ({ name: Object.hasOwn(METRIC_NAMES, id) ? t(METRIC_NAMES[id]) : id, value, unit: Object.hasOwn(UNITS, unit) ? t(UNITS[unit]) : undefined, estimate, id })),
    columns: [{ key: 'name', label: t('指标') }, { key: 'value', label: t('数值') }, { key: 'unit', label: t('单位') }, { key: 'estimate', label: t('估算'), show: value => value ? t('是') : '' }, { key: 'id', label: 'ID' }],
    more, summaryName: t('概要'),
    summary: { [t('开始')]: report.range.from, [t('结束')]: report.range.to, [t('生成时间')]: report.generatedAt, ...(report.filter.agent ? { AI: report.filter.agent } : {}) }
  };
}
