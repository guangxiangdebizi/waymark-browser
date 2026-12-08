import { Worker } from 'node:worker_threads';
import { usage, WaymarkError } from '../../errors.js';

export interface SearchOptions {
  pattern: string;
  regex?: boolean;
  caseSensitive?: boolean;
  context?: number;
  limit?: number;
}

function scan(text: string, options: SearchOptions) {
  const { pattern, caseSensitive, regex, context = 0, limit = 50 } = options;
  const re = regex ? new RegExp(pattern, caseSensitive ? 'u' : 'iu') : undefined;
  const needle = caseSensitive ? pattern : pattern.toLowerCase();
  const lines = text.split(/\r?\n/);
  const selected = new Set<number>();
  const hits = new Set<number>();
  let total = 0;
  for (const [index, line] of lines.entries()) {
    if (!(re ? re.test(line) : (caseSensitive ? line : line.toLowerCase()).includes(needle))) continue;
    if (++total > limit) continue;
    hits.add(index);
    for (let i = Math.max(0, index - context); i <= Math.min(lines.length - 1, index + context); i++) selected.add(i);
  }
  return { total, truncated: total > limit, matches: [...selected].sort((a, b) => a - b).map(i => ({
    line: i + 1, text: lines[i].slice(0, 4000), match: hits.has(i), ...(lines[i].length > 4000 ? { clipped: true } : {})
  })) };
}

export async function searchLines(text: string, options: SearchOptions): Promise<ReturnType<typeof scan>> {
  if (!options.regex) return scan(text, options);
  try { new RegExp(options.pattern, 'u'); } catch { throw usage('Invalid regular expression.'); }
  // A page and a caller can together supply an expression with unbounded backtracking.
  const worker = new Worker(`const { parentPort, workerData } = require('node:worker_threads');
    parentPort.postMessage((${scan.toString()})(...workerData));`, { eval: true, workerData: [text, options] });
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new WaymarkError('TIMEOUT', 'The regular expression exceeded the search time limit.')), 1500);
      worker.once('message', value => { clearTimeout(timer); resolve(value); });
      worker.once('error', error => { clearTimeout(timer); reject(error); });
    });
  } finally { void worker.terminate(); }
}
