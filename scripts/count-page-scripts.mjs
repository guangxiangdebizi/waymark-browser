import { createReadStream, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

/**
 * How much of what agents do is hand-written page scripts (#186), counted from the ledgers of one or more instances:
 *
 *   node scripts/count-page-scripts.mjs <audit folder> [<audit folder> ...] [--since 2026-12-24] [--until 2026-12-31] [--json]
 *
 * It only reads, also while an instance is writing. The ledger has no script texts and none are looked for: scripts are
 * told apart by their hash, and what they do is the class Waymark noted (0.33.0 and later). Nothing that is printed names
 * a site, an account or a session.
 */

const day = event => String(event.timestamp ?? '').slice(0, 10);
const share = (part, whole) => whole ? Math.round(1000 * part / whole) / 10 : 0;

/** The event files of a folder, and of the folders in it, for whoever names the folder of an instance. */
export function ledgerFiles(folder) {
  return readdirSync(folder, { recursive: true }).map(String).filter(name => /(^|[\\/])events(\.[\w-]+)*\.jsonl$/.test(name)).map(name => join(folder, name)).filter(path => statSync(path).isFile()).sort();
}

export async function countPageScripts(folders, { since = '', until = '\uffff' } = {}) {
  const tools = new Map(), classes = new Map(), hashes = new Map(), read = { calls: 0, withFields: 0, whole: 0, byName: 0 };
  let calls = 0, runs = 0, failed = 0, classed = 0, onlyReads = 0, broken = 0, first = '', last = '', files = 0;
  const add = (map, key, n = 1) => map.set(key, (map.get(key) ?? 0) + n);
  for (const path of folders.flatMap(ledgerFiles)) {
    files++;
    for await (const line of createInterface({ input: createReadStream(path, 'utf8'), crlfDelay: Infinity })) {
      // Most lines are neither, and a ledger has millions.
      if (!line.includes('"mcp.call"') && !line.includes('"evaluate"')) continue;
      let event;
      try { event = JSON.parse(line); } catch { broken++; continue; }
      const at = day(event), detail = event.detail ?? {};
      if (at < since || at > until) continue;
      if (event.action === 'mcp.call') {
        calls++;
        add(tools, detail.tool ?? 'unknown');
        first = !first || at < first ? at : first;
        last = at > last ? at : last;
        if (detail.tool !== 'read') continue;
        const { fields, options = [] } = detail.args ?? {};
        read.calls++;
        if (fields) read.withFields++;
        if (options.includes('whole')) read.whole++;
        if (options.includes('as') && !fields) read.byName++;
      } else if (event.action === 'evaluate' && (event.status === 'success' || event.status === 'failure')) {
        runs++;
        if (event.status === 'failure') failed++;
        if (detail.scriptHash) add(hashes, detail.scriptHash);
        if (!Array.isArray(detail.scriptClass)) continue;
        classed++;
        for (const name of detail.scriptClass) add(classes, name);
        if (detail.scriptClass.length === 1 && detail.scriptClass[0] === 'reads') onlyReads++;
      }
    }
  }
  const evaluate = tools.get('evaluate') ?? 0, times = [...hashes.values()].sort((a, b) => b - a), sum = list => list.reduce((a, b) => a + b, 0), hashed = sum(times);
  const sorted = map => Object.fromEntries([...map].sort((a, b) => b[1] - a[1]));
  return {
    files, from: first, to: last, ...(broken ? { unreadableLines: broken } : {}),
    calls, evaluate: { calls: evaluate, percentOfCalls: share(evaluate, calls) }, read: { ...read, percentOfCalls: share(read.calls, calls) }, tools: sorted(tools),
    scripts: { runs, failed, different: times.length, repeats: hashed - times.length, top20: sum(times.slice(0, 20)), withClass: classed, onlyRead: onlyReads, percentOnlyRead: share(onlyReads, classed), classes: sorted(classes) }
  };
}

function text({ files, from, to, unreadableLines, calls, evaluate, read, scripts }) {
  return [
    `${files} ledger files, ${from || 'no calls'}${to && to !== from ? ` to ${to}` : ''}${unreadableLines ? `, ${unreadableLines} lines that cannot be read` : ''}`,
    `${calls} tool calls: evaluate ${evaluate.calls} (${evaluate.percentOfCalls}%), read ${read.calls} (${read.percentOfCalls}%), of these ${read.withFields} with fields, ${read.byName} by name, ${read.whole} with whole`,
    `${scripts.runs} runs of ${scripts.different} different scripts, ${scripts.failed} failed; ${scripts.repeats} repeated one that had run before, the 20 most used make ${scripts.top20}`,
    `${scripts.withClass} runs have a class: ${scripts.onlyRead} (${scripts.percentOnlyRead}%) only read the page. ${Object.entries(scripts.classes).map(([name, n]) => `${name} ${n}`).join(', ')}`
  ].join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2), folders = [], options = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json') options.json = true;
    else if (args[i] === '--since' || args[i] === '--until') options[args[i].slice(2)] = args[++i];
    else folders.push(args[i]);
  }
  if (!folders.length || args.includes('--help')) { console.error('node scripts/count-page-scripts.mjs <audit folder> [...] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--json]'); process.exitCode = 2; }
  else {
    const result = await countPageScripts(folders, options);
    console.log(options.json ? JSON.stringify(result, null, 2) : text(result));
  }
}
