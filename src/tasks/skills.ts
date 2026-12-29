import { existsSync, lstatSync, readdirSync, readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { atomicRenameSync, atomicWriteFileSync } from '../core/atomicWrite.js';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import type { Task } from './TaskStore.js';
import type { AuditEvent, AuditLog } from '../audit/AuditLog.js';
import { entryWith } from '../audit/ledgerRead.js';
import { usage } from '../errors.js';

const validName = /^[a-z0-9][a-z0-9_-]{0,127}$/i;
const safeName = (name: string) => validName.test(name) && !/^(?:con|prn|aux|nul|com\d|lpt\d)$/i.test(name);
export const skillName = z.string().refine(safeName, 'Use letters, numbers, dashes and underscores in a skill name.');
export const skillFields = z.object({
  name: skillName,
  description: z.string().trim().min(1).max(500),
  goal: z.string().trim().min(1).max(2000).optional(),
  steps: z.array(z.string().trim().min(1).max(1000)).optional(),
  notes: z.array(z.string().trim().min(1).max(1000)).optional()
});
type SkillInput = z.infer<typeof skillFields>;
const skillMeta = z.object({
  sites: z.array(z.string()), createdAt: z.string(), runs: z.number().int().nonnegative(),
  lastRunAt: z.string().optional(), fromTask: z.string().optional()
});
type SkillMeta = z.infer<typeof skillMeta>;
interface Skill extends SkillMeta { name: string; description: string; markdown?: string }

export const skillDirectory = (auditRoot: string, taskRoot?: string) => join(dirname(resolve(taskRoot ?? join(dirname(auditRoot), 'tasks'))), 'skills');

function metadata(directory: string): Partial<SkillMeta> {
  try {
    const file = join(directory, 'meta.json');
    if (!lstatSync(file).isFile()) return {};
    const result = skillMeta.safeParse(JSON.parse(readFileSync(file, 'utf8')));
    return result.success ? result.data : {};
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
}

export function readSkill(root: string, name: string): Skill | undefined {
  if (!safeName(name)) return;
  const directory = join(root, name);
  const file = join(directory, 'SKILL.md');
  try {
    if (!lstatSync(directory).isDirectory()) return;
    const stat = lstatSync(file);
    if (!stat.isFile()) return;
    const markdown = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
    let description = header?.[1].match(/^description:[ \t]*([^\r\n]+)$/m)?.[1].trim();
    if (description?.startsWith('"')) {
      try { description = JSON.parse(description); } catch { /* legacy front matter */ }
    } else description = description?.replace(/^'(.*)'$/, '$1');
    const firstParagraph = markdown.slice(header?.[0].length ?? 0).split(/\r?\n/).find(line => line.trim() && !line.startsWith('#'));
    return { name, markdown, description: description || firstParagraph?.trim() || '', sites: [], runs: 0, createdAt: stat.birthtime.toISOString(), ...metadata(directory) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

const reusable: Record<string, string> = {
  'tabs.new': 'Open a tab', navigate: 'Navigate', snapshot: 'Inspect the visible controls', read: 'Read the page',
  click: 'Click the required control', fill: 'Fill the form with the current inputs', press: 'Use the required keyboard shortcut',
  select: 'Select the required option', grep: 'Search the page', diff: 'Compare page snapshots', upload: 'Select the required files', pdf: 'Save the page as PDF'
};

function originOf(event: AuditEvent) {
  try {
    const url = new URL((event.after ?? event.before)?.url ?? '');
    return ['http:', 'https:'].includes(url.protocol) ? url.origin : undefined;
  } catch { return; }
}

const oneLine = (line: string) => line.replace(/\s+/g, ' ').trim();
function skillMarkdown(input: SkillInput, sites: string[], traceSteps: string[]) {
  const bullets = (lines: string[]) => lines.map(line => '- ' + oneLine(line));
  return [
    '---', `name: ${input.name}`, `description: ${JSON.stringify(oneLine(input.description))}`, '---', '',
    '# Sites', ...bullets(sites), '', '# Goal', oneLine(input.goal ?? input.description), '',
    '# Steps', ...(input.steps ?? traceSteps).map((line, i) => `${i + 1}. ${oneLine(line)}`), '',
    ...(input.steps?.length && traceSteps.length ? ['## Recorded browser actions', ...bullets(traceSteps), ''] : []),
    '# Notes', ...bullets(input.notes ?? []), ''
  ].join('\n');
}

const INDEXED = 60;
const hostOf = (site: string) => { try { return new URL(site.includes('://') ? site : `https://${site}`).hostname.replace(/^www\./, ''); } catch { return site.toLowerCase(); } };
/** One is the other, or below it: a skill for example.com helps on shop.example.com. */
const sameSite = (a: string, b: string) => a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);

export class SkillStore {
  constructor(readonly root: string, private readonly audit: AuditLog) {}

  /** Texts already read, by the stamps of their files, so an edit on disk counts at the next call. */
  private readonly known = new Map<string, { stamp: string; skill: Skill | undefined }>();

  list(): Omit<Skill, 'markdown'>[] { return this.names().flatMap(name => { const skill = this.get(name); if (!skill) return []; const { markdown: _markdown, ...rest } = skill; return [rest]; }); }
  get(name: string): Skill | undefined {
    if (!safeName(name)) return undefined;
    const stamp = ['SKILL.md', 'meta.json'].map(file => { try { const { mtimeMs, ctimeMs, size, ino } = lstatSync(join(this.root, name, file)); return [mtimeMs, ctimeMs, size, ino].join(); } catch { return '-'; } }).join();
    const known = this.known.get(name);
    if (known?.stamp === stamp) return known.skill && { ...known.skill };
    const skill = readSkill(this.root, name);
    this.known.set(name, { stamp, skill });
    return skill && { ...skill };
  }
  private names(): string[] {
    const names = skillNames(this.root), here = new Set(names);
    for (const name of this.known.keys()) if (!here.has(name)) this.known.delete(name);
    return names;
  }

  /** What an agent needs to choose one: a line each, the ones used most first. Nobody gets this without asking for it. */
  indexPrompt(site?: string): { count: number; index: string; hint?: string } {
    const all = this.list(), wanted = site === undefined ? undefined : hostOf(site);
    const fitting = (wanted === undefined ? all : all.filter(({ sites }) => sites.some(origin => sameSite(hostOf(origin), wanted)))).sort((a, b) => b.runs - a.runs || a.name.localeCompare(b.name));
    const lines = fitting.slice(0, INDEXED).map(({ name, description, sites }) => {
      const hosts = [...new Set(sites.map(hostOf))], text = oneLine(description);
      return `${name}: ${text.length > 140 ? `${text.slice(0, 139)}…` : text}${hosts.length ? ` [${hosts.slice(0, 3).join(', ')}${hosts.length > 3 ? `, +${hosts.length - 3}` : ''}]` : ''}`;
    });
    const hint = fitting.length > INDEXED ? `${fitting.length - INDEXED} more. Pass site to see those for one site.` : !fitting.length && all.length ? `None is for ${wanted}; there are ${all.length} for other sites.` : undefined;
    return { count: fitting.length, index: lines.join('\n'), ...(hint ? { hint } : {}) };
  }

  async save(task: Task, input: SkillInput): Promise<Skill> {
    const values = skillFields.parse(input);
    const events = await this.audit.read(task.startedAt, event => event.actor?.taskId === task.id && event.status === 'success', entryWith('taskId', task.id));
    const actions = events.filter(event => Object.hasOwn(reusable, event.action)).map(event => {
      const origin = originOf(event);
      return reusable[event.action] + (origin ? ` on ${origin}` : '');
    }).filter((line, i, all) => line !== all[i - 1]).slice(0, 40);
    const sites = [...new Set([...task.sites, ...events.flatMap(event => originOf(event) ?? [])])];
    if (!actions.length && !values.steps?.length) throw usage('Supply steps or complete at least one recorded browser action before saving this skill.');
    const folder = join(this.root, values.name);
    if (existsSync(folder)) throw usage('A skill with that name already exists.');
    mkdirSync(this.root, { recursive: true });
    const staging = mkdtempSync(join(this.root, '.skill-'));
    const meta: SkillMeta = { sites, runs: 0, createdAt: new Date().toISOString(), fromTask: task.id };
    try {
      writeFileSync(join(staging, 'SKILL.md'), skillMarkdown(values, sites, actions), { flag: 'wx' });
      writeFileSync(join(staging, 'meta.json'), JSON.stringify(meta), { flag: 'wx' });
      atomicRenameSync(staging, folder);
    } finally { rmSync(staging, { recursive: true, force: true }); }
    return this.get(values.name)!;
  }

  markRun(name: string): Omit<Skill, 'markdown'> {
    const skill = this.get(name);
    if (!skill) throw usage('Unknown skill.');
    const { markdown: _markdown, ...result } = skill;
    result.runs++;
    result.lastRunAt = new Date().toISOString();
    const directory = join(this.root, name);
    const { sites, runs, createdAt, lastRunAt, fromTask } = result;
    atomicWriteFileSync(join(directory, 'meta.json'), JSON.stringify({ sites, runs, createdAt, lastRunAt, fromTask }));
    return result;
  }
}

function skillNames(root: string): string[] {
  try { return readdirSync(root).sort(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}
