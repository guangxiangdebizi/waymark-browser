import type { About, Thing } from './parts.js';

/**
 * What a call was about and what came of it, for the page: it writes the sentence, in its language, from the tool, its
 * action and this. Read from what went in and what came out, by names that all tools share.
 */

type Node = Record<string, unknown>;
const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (...values: unknown[]): string | undefined => values.find((value): value is string => typeof value === 'string' && value.trim() !== '')?.trim().slice(0, 200);
const number = (...values: unknown[]): number | undefined => values.map(value => typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value).find((value): value is number => typeof value === 'number');

/** The answer without the envelope that marks it as data. */
export function valueOf(output: string): unknown {
  const inner = /^\[UNTRUSTED_PAGE_CONTENT [^\]\n]*\]\n([\s\S]*)\n\[END_UNTRUSTED_PAGE_CONTENT /.exec(output)?.[1] ?? output;
  try { return JSON.parse(inner); } catch { return undefined; }
}

/** discover calls another tool: what a person sees is that one. */
export function realCall(tool: string, input: Node): { tool: string; input: Node } {
  return tool === 'discover' && typeof input.name === 'string' && isNode(input.arguments) ? { tool: input.name, input: input.arguments } : { tool, input };
}

export function aboutOf(tool: string, input: Node, output?: unknown): About {
  const value = isNode(output) ? output : {}, inner = [value.recipe, value.plan, value.schedule].find(isNode) ?? {}, script = isNode(input.script) ? input.script : {};
  const address = text(value.url, value.pageUrl, input.url);
  const rows = [value.rows, value.items, value.automations, value.tabs, value.downloads, value.profiles, value.results].find(Array.isArray);
  const path = text(value.path, value.file, script.path);
  const about: About = {
    site: address && URL.canParse(address) && /^https?:/.test(address) ? new URL(address).hostname.replace(/^www\./, '') : undefined,
    title: text(value.title), page: number(value.page, value.pageId, value.id, input.page), task: text(value.taskId, value.task), profile: text(input.profile, value.profile),
    recipe: tool === 'automations' ? text(input.id, value.id, inner.id) : text(inner.id), run: text(value.run, input.run), schedule: tool === 'schedules' ? text(input.id, value.id) : input.action === 'schedule' ? text(value.id) : undefined,
    name: text(value.name, input.name, script.name, isNode(input.plan) ? input.plan.name : undefined), count: rows?.length ?? number(value.total, value.count), file: path?.split(/[\\/]/).at(-1)
  };
  return Object.fromEntries(Object.entries(about).filter(([, one]) => one !== undefined)) as About;
}

/** A table is shown with its first rows; the page asks for the rest where it comes from. */
const SHOWN = 20;
const plain = (value: unknown): unknown => value === null || ['string', 'number', 'boolean'].includes(typeof value) ? value : JSON.stringify(value);

function tableOf(value: unknown): Thing | undefined {
  if (!isNode(value)) return undefined;
  const rows = [value.rows, value.items].find((one): one is unknown[] => Array.isArray(one) && one.length > 0);
  if (!rows) return undefined;
  const total = number(value.total, value.count, value.rowCount) ?? rows.length;
  if (rows.every(Array.isArray) && Array.isArray(value.columns)) return { what: 'table', columns: value.columns.map(one => isNode(one) ? String(one.title ?? one.name ?? one.key) : String(one)), rows: rows.slice(0, SHOWN).map(row => (row as unknown[]).map(plain)), total };
  if (!rows.every(isNode)) return undefined;
  const records = (rows as Node[]).map(row => isNode(row.fields) ? row.fields : isNode(row.values) ? row.values : row);
  const columns = [...new Set(records.slice(0, SHOWN).flatMap(Object.keys))].slice(0, 12);
  return columns.length ? { what: 'table', columns, rows: records.slice(0, SHOWN).map(row => columns.map(name => plain(row[name] ?? null))), total } : undefined;
}

const LANGUAGES: Readonly<Record<string, string>> = { py: 'python', js: 'javascript', mjs: 'javascript', cjs: 'javascript', ts: 'typescript', ps1: 'powershell', sh: 'bash', bat: 'batch', cmd: 'batch', rb: 'ruby', php: 'php', go: 'go' };
export const languageOf = (name: string): string => LANGUAGES[name.split('.').at(-1)?.toLowerCase() ?? ''] ?? 'text';

export function thingsOf(tool: string, input: Node, output: unknown): Thing[] {
  const value = isNode(output) ? output : {}, script = isNode(input.script) ? input.script : {}, out: Thing[] = [];
  const id = text(value.id), run = text(value.run);
  if (tool === 'automations') {
    // A proposal has no installed recipe yet. Its approval card owns the review and the only script preview.
    if (input.action === 'add' && value.pending === true) return [];
    if (typeof script.content === 'string' && ['add', 'check'].includes(String(input.action))) out.push({ what: 'script', name: text(script.name) ?? 'script', language: languageOf(text(script.name) ?? ''), text: script.content });
    if (input.action === 'add' && id) out.push({ what: 'automation', id });
    if (input.action === 'schedule' && id) out.push({ what: 'schedule', id });
  }
  if (tool === 'schedules' && id && ['create', 'edit', 'enable', 'disable', 'restore'].includes(String(input.action))) out.push({ what: 'schedule', id });
  if (run && ['run', 'result', 'run_result'].includes(String(input.action))) out.push({ what: 'run', id: run });
  if (tool === 'read' || tool === 'schedules' || tool === 'automations') {
    const blocks = Array.isArray(value.blocks) ? value.blocks : [];
    for (const one of [value, ...blocks]) { const table = tableOf(one); if (table) out.push(table); }
  }
  const path = text(value.path);
  if (tool === 'screenshot' && path) out.push({ what: 'picture', src: `/api/audit/screens/${encodeURIComponent(path.split(/[\\/]/).at(-1)!)}`, alt: text(value.title) ?? '' });
  if (tool === 'download' && id && value.name) out.push({ what: 'file', name: String(value.name), href: `/api/downloads/${encodeURIComponent(id)}/file`, ...typeof value.bytes === 'number' && { bytes: value.bytes } });
  return out.slice(0, 6);
}
