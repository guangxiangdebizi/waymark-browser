import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Skill } from '../web/consoleApi.js';

const validName = /^[a-z0-9][a-z0-9_-]{0,127}$/i;
export function readSkill(root: string, name: string): Skill | undefined {
  if (!validName.test(name)) return;
  const directory = join(root, name);
  const file = join(directory, 'SKILL.md');
  try {
    if (!lstatSync(directory).isDirectory()) return;
    const stat = lstatSync(file);
    if (!stat.isFile()) return;
    const markdown = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
    const description = header?.[1].match(/^description:\s*([^\r\n]+)$/m)?.[1].trim().replace(/^(["'])(.*)\1$/, '$2');
    const firstParagraph = markdown.slice(header?.[0].length ?? 0).split(/\r?\n/).find(line => line.trim() && !line.startsWith('#'));
    return { name, markdown, description: description || firstParagraph?.trim() || '', sites: [], runs: 0, createdAt: stat.birthtime.toISOString() };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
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
