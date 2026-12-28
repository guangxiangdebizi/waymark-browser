import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../core/atomicWrite.js';
import { fromRoot } from '../core/paths.js';

const NAME = 'waymark-browser', MARK = '.waymark-skill.json', MORE = 'more.md';
interface Target { id: string; label: string; found: string[]; skills: string; also?: string[]; entries?: string[] }
/** kept: somebody edited the copy, so it stays. shared: the client reads the copy of another one. */
export interface SkillPlaced { client: string; label: string; path: string; status: 'installed' | 'updated' | 'current' | 'shared' | 'kept' | 'failed'; error?: string }

// An editor or git may have changed the line ends; that is no edit.
const digest = (data: Buffer) => createHash('sha256').update(Buffer.from(data.toString('latin1').replaceAll('\r\n', '\n'), 'latin1')).digest('hex');
const isFile = (path: string) => { try { return statSync(path).isFile(); } catch { return false; } };

const wordsOf = (text: string) => text.split(/\s+/).filter(Boolean).length;
/**
 * The skill at the length somebody wants, and what goes into the file beside it (`fit` in skill_install.py). There is no
 * length of its own: without `words` all of it is in one file. With a number the sections go in as they come while there
 * is room, and the others into more.md, named in the last line, so that an agent opens them when it needs them.
 */
export function fitSkill(text: string, words?: number): { text: string; more: string } {
  if (words === undefined || wordsOf(text) <= words) return { text, more: '' };
  const [head, ...sections] = text.replaceAll('\r\n', '\n').split(/^(?=## )/m), kept: string[] = [], moved: string[] = [];
  let room = words - wordsOf(head);
  for (const section of sections) {
    const size = wordsOf(section);
    if (size <= room) { room -= size; kept.push(section); } else moved.push(section);
  }
  const names = moved.map(section => section.split('\n', 1)[0].slice(3).trim()).join('; ');
  return { text: `${[head, ...kept].join('').replace(/\n+$/, '')}\n\n## The rest\n\nIn \`${MORE}\` beside this file. Open it when the task is about one of these: ${names}.\n`, more: moved.join('') };
}

/** The length that was chosen for a copy, so that an update keeps it. */
function chosen(folder: string): number | undefined {
  try { const { words } = JSON.parse(readFileSync(join(folder, MARK), 'utf8')) as { words?: unknown }; return Number.isSafeInteger(words) && (words as number) >= 0 ? words as number : undefined; } catch { return undefined; }
}

function place(folder: string, whole: Buffer, words: number | 'all' | undefined): SkillPlaced['status'] {
  const length = words === undefined ? chosen(folder) : words === 'all' ? undefined : words, fitted = fitSkill(whole.toString('utf8'), length), text = Buffer.from(fitted.text);
  const skill = join(folder, 'SKILL.md'), mark = join(folder, MARK), more = join(folder, MORE), before = isFile(skill) ? readFileSync(skill) : undefined;
  if (before) {
    if (digest(before) === digest(text) && chosen(folder) === length) return 'current';
    let ours: unknown;
    try { ours = (JSON.parse(readFileSync(mark, 'utf8')) as { sha256?: unknown }).sha256; } catch { /* not put there by Waymark */ }
    if (ours !== digest(before) && digest(before) !== digest(text)) return 'kept';
  }
  mkdirSync(folder, { recursive: true });
  if (fitted.more) atomicWriteFileSync(more, fitted.more);
  atomicWriteFileSync(skill, text);
  if (!fitted.more) rmSync(more, { force: true });
  atomicWriteFileSync(mark, `${JSON.stringify({ sha256: digest(text), ...(length !== undefined ? { words: length } : {}) })}\n`);
  return before ? 'updated' : 'installed';
}

/**
 * Copies the skill that teaches the cheap way to use Waymark to the coding agents of this computer (#110), as
 * `waymark install-skills` does (cli/src/waymark_browser/skill_install.py). The clients found here get it, or all of
 * them when none is found. Never a link, and never over a copy somebody edited. `words`: how long the main file may be,
 * 'all' for no limit; left out, each copy keeps the length it has.
 */
export function installSkills(home = homedir(), skills = fromRoot('skills'), words?: number | 'all'): SkillPlaced[] {
  const known = (JSON.parse(readFileSync(join(skills, 'install-targets.json'), 'utf8')) as { clients: Target[] }).clients;
  const text = readFileSync(join(skills, NAME, 'SKILL.md'));
  const found = known.filter(item => item.found.some(place => existsSync(join(home, place))));
  return (found.length ? found : known).map(({ id, label, skills: into, also = [], entries = [] }) => {
    const folder = join(home, into, NAME), path = join(folder, 'SKILL.md');
    const other = also.map(place => join(home, place, NAME, 'SKILL.md')).find(isFile);
    if (other && !existsSync(path)) return { client: id, label, path: other, status: 'shared' };
    try {
      let status = place(folder, text, words);
      if (status !== 'kept') for (const name of entries) {
        const entry = join(home, into, name), result = place(entry, readFileSync(join(skills, name, 'SKILL.md')), words);
        if (result === 'kept') return { client: id, label, path: join(entry, 'SKILL.md'), status: result };
        if (status === 'current' && result !== 'current') status = 'updated';
      }
      return { client: id, label, path, status };
    }
    catch (error) { return { client: id, label, path, status: 'failed', error: (error as NodeJS.ErrnoException).code ?? String(error) }; }
  });
}

/** How long the skill is, and the length chosen for the copies here: what the console asks with. */
export function skillLength(home = homedir(), skills = fromRoot('skills')): { whole: number; words?: number } {
  const known = (JSON.parse(readFileSync(join(skills, 'install-targets.json'), 'utf8')) as { clients: Target[] }).clients;
  const words = known.map(item => chosen(join(home, item.skills, NAME))).find(value => value !== undefined);
  return { whole: wordsOf(readFileSync(join(skills, NAME, 'SKILL.md'), 'utf8')), ...(words !== undefined ? { words } : {}) };
}
