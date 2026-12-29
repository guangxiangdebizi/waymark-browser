import { Worker } from 'node:worker_threads';
import { usage, WaymarkError } from '../../errors.js';

export interface SearchOptions {
  pattern: string;
  regex?: boolean;
  caseSensitive?: boolean;
  context?: number;
  limit?: number;
}

/** Visit split(/\r?\n/) lines without keeping an array of the entire page. A final LF starts an empty line. */
function visitLines(text: string, visit: (line: string, number: number) => void): void {
  for (let start = 0, number = 1; ; number++) {
    const end = text.indexOf('\n', start);
    if (end < 0) { visit(text.slice(start), number); return; }
    visit(text.slice(start, text[end - 1] === '\r' ? end - 1 : end), number);
    start = end + 1;
  }
}

/** read({ grep }) numbers nonblank hits in the original text, before paging or saving the result. */
export function matchingLines(text: string, match: (line: string) => boolean) {
  const hits: string[] = [];
  visitLines(text, (line, number) => {
    if (line.trim() && match(line)) hits.push(`${number}: ${line.length > 500 ? line.slice(0, 500) + '…' : line}`);
  });
  return { text: hits.join('\n'), matches: hits.length };
}

// Both functions are passed to the regex worker and must be self-contained.
function scan(text: string, options: SearchOptions, visit: typeof visitLines) {
  const { pattern, caseSensitive, regex, context = 0, limit = 50 } = options;
  const re = regex ? new RegExp(pattern, caseSensitive ? 'u' : 'iu') : undefined;
  const needle = caseSensitive ? pattern : pattern.toLowerCase();
  const matches: Array<{ line: number; text: string; match: boolean; clipped?: boolean }> = [];
  // Keep only unreported leading context. Through is the last line owed to a hit within the limit.
  const previous: string[] = [];
  let total = 0, through = 0;
  visit(text, (line, number) => {
    const found = re ? re.test(line) : (caseSensitive ? line : line.toLowerCase()).includes(needle);
    const hit = found && ++total <= limit;
    const from = hit ? Math.max(through + 1, number - context) : number;
    if (hit) through = number + context;
    if (number > through) {
      if (context && total < limit) previous[number % context] = line;
      return;
    }
    for (let i = Math.min(from, number); i <= number; i++) {
      const value = i === number ? line : previous[i % context];
      matches.push({ line: i, text: value.slice(0, 4000), match: hit && i === number, ...(value.length > 4000 ? { clipped: true } : {}) });
    }
  });
  return { total, truncated: total > limit, matches };
}

export async function searchLines(text: string, options: SearchOptions): Promise<ReturnType<typeof scan>> {
  if (!options.regex) return scan(text, options, visitLines);
  try { new RegExp(options.pattern, 'u'); } catch { throw usage('Invalid regular expression.'); }
  // A page and a caller can together supply an expression with unbounded backtracking.
  const worker = new Worker(`const { parentPort, workerData } = require('node:worker_threads');
    parentPort.postMessage((${scan.toString()})(...workerData, ${visitLines.toString()}));`, { eval: true, workerData: [text, options] });
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new WaymarkError('TIMEOUT', 'The regular expression exceeded the search time limit.')), 1500);
      worker.once('message', value => { clearTimeout(timer); resolve(value); });
      worker.once('error', error => { clearTimeout(timer); reject(error); });
    });
  } finally { void worker.terminate(); }
}
