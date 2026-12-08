import { existsSync, lstatSync, readdirSync, readFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Task } from './TaskStore.js';
import type { AuditEvent, AuditLog } from '../audit/AuditLog.js';
import { usage } from '../errors.js';

const validName = /^[a-z0-9][a-z0-9_-]{0,127}$/i;
const safeName = (name: string) => validName.test(name) && !/^(?:con|prn|aux|nul|com\d|lpt\d)$/i.test(name);
export const skillName = z.string().refine(safeName, 'Use letters, numbers, dashes and underscores in a skill name.');
export const skillFields = z.object({
  name: skillName,
  description: z.string().trim().min(1).max(500),
  goal: z.string().trim().min(1).max(2000).optional(),
  steps: z.array(z.string().trim().min(1).max(1000)).max(40).optional(),
  notes: z.array(z.string().trim().min(1).max(1000)).max(20).optional()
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

export class SkillStore {
  constructor(readonly root: string, private readonly audit: AuditLog) {}

  list() { return listSkills(this.root); }
  get(name: string) { return readSkill(this.root, name); }

  async save(task: Task, input: SkillInput): Promise<Skill> {
    const values = skillFields.parse(input);
    const events = (await this.audit.read(task.startedAt)).filter(event => event.actor?.taskId === task.id && event.status === 'success');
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
      renameSync(staging, folder);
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
    const temp = join(directory, `.meta-${randomUUID()}`);
    const { sites, runs, createdAt, lastRunAt, fromTask } = result;
    try {
      writeFileSync(temp, JSON.stringify({ sites, runs, createdAt, lastRunAt, fromTask }), { flag: 'wx' });
      renameSync(temp, join(directory, 'meta.json'));
    } finally { rmSync(temp, { force: true }); }
    return result;
  }
}

export function listSkills(root: string): Omit<Skill, 'markdown'>[] {
  let names: string[];
  try { names = readdirSync(root); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return names.sort().flatMap(name => {
    const skill = readSkill(root, name);
    if (!skill) return [];
    const { markdown: _markdown, ...metadata } = skill;
    return [metadata];
  });
}
