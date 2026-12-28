import { TOOL_NOTES } from './toolNotes.js';

/**
 * Finds tools by what someone would call the job, in English or Chinese (#184). There are about forty tools, so this
 * counts words and needs no index: Latin words match from their start, so that "schedule" finds "schedules"; Chinese has
 * no spaces, so it is compared in pairs of characters.
 */
const NOISE = new Set(['the', 'an', 'to', 'of', 'in', 'on', 'for', 'and', 'or', 'my', 'me', 'is', 'it', 'with', 'from', 'how', 'can', 'do', 'use', 'tool', 'tools', 'this', 'that', 'all', 'get']);
const CHINESE_NOISE = /怎么|如何|怎样|什么|可以|一个|一下|工具|我想|帮我|需要|使用|[的了吗呢我你请把在用]/g;
const HAN = /\p{Script=Han}+/gu, HAN_WORD = /\p{Script=Han}+/u;

function terms(query: string): string[] {
  const text = query.toLowerCase();
  const words = (text.match(/[a-z0-9]+/g) ?? []).filter(word => word.length > 1 && !NOISE.has(word));
  const runs = text.replace(CHINESE_NOISE, ' ').match(HAN) ?? [];
  const pairs = runs.flatMap(run => run.length < 3 ? [run] : Array.from({ length: run.length - 1 }, (_, at) => run.slice(at, at + 2)));
  return [...new Set([...words, ...pairs])];
}

const isLatin = (term: string) => /^[a-z0-9]/.test(term);
/** The same word, or one that starts with the other when that is long enough to mean the same thing. */
const alike = (a: string, b: string) => a === b || Math.min(a.length, b.length) >= 4 && (a.startsWith(b) || b.startsWith(a));
const has = (text: string, term: string) => isLatin(term) ? (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).some(word => alike(word, term)) : text.includes(term);

/** Whether it is the first of the words in its language: the one the tool is known by, where others share it. */
const leads = (words: string, term: string) => has((isLatin(term) ? /[a-z0-9]+/ : HAN_WORD).exec(words)?.[0] ?? '', term);

export interface Searchable { name: string; description?: string }

/** Names, best first. What only a long description mentions comes after what a tool is for. */
export function searchTools(query: string, tools: readonly Searchable[], limit = 8): string[] {
  const wanted = terms(query);
  const scored = tools.map(({ name, description = '' }) => {
    const { purpose = '', words = '' } = TOOL_NOTES[name] ?? {};
    const fields: Array<[string, number]> = [[name.replaceAll('_', ' '), 6], [words, 4], [purpose, 3], [description, 1]];
    const score = wanted.reduce((sum, term) => sum + Math.max(0, ...fields.map(([text, weight]) => has(text, term) ? weight : 0)) + (leads(words, term) ? 1 : 0), 0);
    return { name, score: name === query.trim().toLowerCase() ? Infinity : score };
  }).filter(tool => tool.score > 0).sort((a, b) => b.score - a.score);
  // A tool that only shares a side word with the question would send the reader the wrong way.
  return scored.filter(tool => tool.score >= Math.min(scored[0].score, 1000) / 3).slice(0, limit).map(tool => tool.name);
}
