import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createMcpServer } from '../src/mcp/server.js';

/**
 * What the release and its documentation say about the code (#117). Gates that existed before:
 * package.json == npm/package.json == the Python CLI (tests/npm_launcher.test.ts), error codes == CLI exit codes
 * (tests/page_target.test.ts), every route and tool in its policy table (tests/access_policy.test.ts).
 */

const app = JSON.parse(readFileSync('package.json', 'utf8')).version as string;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mcp = () => createMcpServer({ audit: {} } as any, {} as any) as any;

test('#117 the MCP server and the lock file report the version of package.json', () => {
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
  const server = mcp().server._serverInfo as { version: string };
  assert.deepEqual({ server: server.version, lock: lock.version, lockRoot: lock.packages[''].version }, { server: app, lock: app, lockRoot: app }, 'src/mcp/server.ts, package-lock.json');
});

/** Names the README lists for the smaller tool lists, where `full` has other names (docs/tool-profiles.md). */
const SMALLER_LISTS_ONLY = new Set(['skills', 'discover']);

test('#117 the MCP tool table of README.md lists every registered tool and no other', () => {
  const lines = readFileSync('README.md', 'utf8').split(/\r?\n/);
  const start = lines.indexOf('## MCP tools');
  const listed = new Map<string, number>();
  for (let i = start; i < lines.length && !(i > start && lines[i].startsWith('## ')); i++) {
    const cell = /^\| ([^|]+) \|/.exec(lines[i])?.[1] ?? '';
    for (const [, name] of cell.matchAll(/`([a-z_]+)`/g)) listed.set(name, i + 1);
  }
  const tools = Object.keys(mcp()._registeredTools);
  assert.ok(tools.length > 30, `found ${tools.length} tools`);
  assert.deepEqual(tools.filter(name => !listed.has(name)), [], 'README.md: add a row to the MCP tools table for each');
  assert.deepEqual([...listed].filter(([name]) => !tools.includes(name) && !SMALLER_LISTS_ONLY.has(name)).map(([name, line]) => `README.md:${line}: ${name}`), [], 'README.md lists tools that are not registered');
});

/** Paths the documentation names that a person makes, not the repository. */
const MADE_BY_YOU = new Set(['config/local.json']);
const REPO_PATH = /^(?:src|docs|scripts|tests|cli|config|examples|npm|bench|benchmarks|python)\//;

test('#117 every repository path the documentation names in backticks exists', () => {
  const docs = ['README.md', 'README.zh-CN.md', 'CONTRIBUTING.md', 'CONTRIBUTING.zh-CN.md', 'ROADMAP.md', 'cli/README.md',
    ...(readdirSync('docs', { recursive: true }) as string[]).filter(name => name.endsWith('.md')).map(name => join('docs', name))].filter(file => existsSync(file));
  const missing: string[] = [];
  let checked = 0;
  for (const file of docs) {
    readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
      for (const [, quoted] of line.matchAll(/`([^`\s]+)`/g)) {
        // `src/x.ts:12` and `docs/a.md#part` name the file; placeholders such as <name> and globs are not paths.
        const path = quoted.replace(/[:#].*$/, '').replace(/[.,;)]$/, '');
        if (!REPO_PATH.test(path) || /[<>*{}$|]|\.\.\./.test(path) || MADE_BY_YOU.has(path)) continue;
        checked++;
        if (!existsSync(path)) missing.push(`${file}:${index + 1}: ${quoted}`);
      }
    });
  }
  assert.ok(checked > 100, `${checked} paths checked`);
  assert.deepEqual(missing, [], 'fix the path, or add a file a person makes to MADE_BY_YOU');
});

/** The end-to-end files a command runs, through the scripts of package.json and the runners in scripts/. */
function filesRun(command: string, scripts: Record<string, string>): string[] {
  const names = [...command.matchAll(/tests\/(\w+)_e2e\.ts/g)].map(found => found[1]);
  for (const [, script] of command.matchAll(/npm run ([\w:-]+)/g)) names.push(...filesRun(scripts[script] ?? '', scripts));
  for (const [, words] of command.matchAll(/scripts\/run-e2e\.mjs ([^&]+)/g)) names.push(...words.trim().split(/\s+/).map(word => word.replace(/^isolated\//, '').replace(/:.*$/, '')));
  if (/test-electron-isolated\.mjs(?! tests)/.test(command)) names.push('electron_mcp');
  return names;
}

test('every end-to-end file is run by a check of a release, or says why not', () => {
  const { scripts } = JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> };
  const { checks, byHand } = JSON.parse(readFileSync('scripts/release-checks.json', 'utf8')) as { checks: Array<{ command: string[] }>; byHand: Record<string, string> };
  const files = readdirSync('tests').flatMap(name => /^(\w+)_e2e\.ts$/.exec(name)?.[1] ?? []);
  const run = new Set(checks.flatMap(check => filesRun(check.command.join(' '), scripts)));
  assert.deepEqual(files.filter(name => !run.has(name) && !byHand[name]), [], 'put each into a group of package.json (test:agents, test:window, test:pages ...), or into byHand of scripts/release-checks.json with the reason');
  assert.deepEqual([...run, ...Object.keys(byHand)].filter(name => !files.includes(name)), [], 'these files are gone');
  assert.deepEqual(Object.keys(byHand).filter(name => run.has(name)), [], 'these are run after all');
});
