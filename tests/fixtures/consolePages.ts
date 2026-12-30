import { readFileSync } from 'node:fs';
import type { Page } from 'playwright-core';
import { BUILTIN_RECIPES } from '../../src/core/plaza/builtinPacks.js';
import { summaryOf } from '../../src/ecosystem/recipes/receipt.js';
import { importOptions, installLink } from '../../src/tasks/clientSetup.js';
import { clients, clientTargets } from '../../src/tasks/clients.js';
import { consoleLoad, serveConsole, type ConsoleLoad, type Served } from './consoleLoad.js';

/**
 * Every page of the console with something on it, for tests of how pages are laid out (layout_e2e.ts). The lists have
 * their rows from consoleLoad.ts; here are the automations, the skills, the AI apps, the numbers, the rules and a task.
 * Shapes and words are the ones of Waymark, taken from its own packages where there are some.
 */
const MCP = 'http://127.0.0.1:9550/mcp', GB = 1024 ** 3;
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const times = <T>(count: number, make: (index: number) => T) => Array.from({ length: count }, (_, index) => make(index));
/** A number between 0 and 1 for a place in a chart: the same at every run. */
const wave = (index: number) => (Math.sin(index * 12.9898) * 43758.5453 % 1 + 1) % 1;

const PLACES: Record<string, string[]> = {
  'watch.hot-lists': ['GitHub', 'Reddit', 'Weibo', 'Bilibili', 'Douyin', 'Zhihu', 'Baidu', 'Toutiao', 'Hacker News', 'Kuaishou', 'Tieba', 'Tencent News', 'NetEase News', 'Sina News', 'The Paper', 'Hupu', 'Wallstreetcn', 'V2EX', 'Google Trends (US)'],
  'watch.accounts': ['GitHub', 'YouTube', 'Reddit', 'Bilibili', 'Douyin', 'TikTok', 'Instagram', 'Threads', 'Telegram', 'Hacker News'], 'watch.words': ['YouTube', 'Bilibili', 'Hacker News', 'News']
};

function automations(language: string) {
  const shipped = BUILTIN_RECIPES.map(manifest => ({ ...summaryOf({ manifest, hash: 'a'.repeat(64), source: { kind: 'builtin' } as never, permissions: [], installed: { version: manifest.version, hash: 'a'.repeat(64) }, update: false, ready: true }, manifest.id.startsWith('creators') ? ['https://www.bilibili.com', 'https://space.bilibili.com', 'https://www.douyin.com'] : []),
    ...(manifest.words?.[language] ? { words: manifest.words[language] } : {}), ...(PLACES[manifest.id] ? { places: PLACES[manifest.id] } : {}) }));
  const own = (id: string, name: string, description: string, file: string, effects = 'draft') => ({ id, name, description, version: '1.0.0', effects, sites: [], phases: [{ name: 'run', title: 'Run', effect: effects }], inputs: { type: 'object', properties: { shop: { type: 'string', title: 'Address of the shop' }, days: { type: 'number', title: 'Days', default: 7 } }, required: ['shop'] },
    permissions: ['code'], installed: { version: '1.0.0' }, update: false, mounted: { file, with: 'python', own: true } });
  const recipes = [...shipped, own('own.stock', 'Stock of the three shops', 'Looks at three shops and tells of what runs low.', 'C:\\scripts\\shops\\stock.py'), own('own.orders', 'Orders of the day', 'Writes the orders of yesterday into the shared table.', 'orders.py', 'publish')];
  const phase = (status: string) => [{ name: 'run', title: 'Run', effect: 'read', status }];
  const run = (index: number, id: string, status: string, more: object) => ({ run: `run${index}`, recipe: { id, name: recipes.find(one => one.id === id)?.name }, status, startedAt: ago(4 + index * 95), durationMs: 41_000 + index * 9_000, grant: 'draft', profile: 'default', checks: [], phases: phase(status === 'running' ? 'running' : 'done'), ...more });
  return {
    recipes, proposals: [],
    runs: [
      run(0, 'watch.prices', 'running', { counted: { done: 7, total: 20, now: 'https://shop.example/products/a-rather-long-name-of-a-printer' }, about: ['Printer', 'Paper'] }),
      run(1, 'own.stock', 'succeeded', { programs: [{}], rows: { count: 3 }, report: { summary: '3 things run low: shoes, hats and the blue bag that sold out twice this month' }, files: [{ name: 'stock.csv' }] }),
      run(2, 'watch.hot-lists', 'succeeded', { report: { summary: '14 new on 6 lists, 2 about printers' }, about: ['GitHub', 'Reddit', 'Hacker News', 'Zhihu'] }),
      run(3, 'own.stock', 'failed', { programs: [{}], error: { reason: 'PACKAGE_MISSING', message: 'exit 1', about: { package: 'requests', python: 'C:\\Python312\\python.exe', said: "ModuleNotFoundError: No module named 'requests'" } } }),
      run(4, 'creators.works-tracker', 'needs_look', { phase: 'run', sites: { bilibili: { read: 8, due: 10, failed: 1, refused: 1, works: 64, missed: [] } } }),
      run(5, 'watch.pages', 'succeeded', { report: { summary: 'Nothing changed on 4 pages' }, about: ['Terms'] })
    ],
    /** What came before, by a timer: only the page of that automation asks for it. */
    earlier: times(11, i => run(12 + i * 15, 'own.stock', i % 4 === 2 ? 'failed' : 'succeeded', { run: `old${i}`, schedule: 'stock-daily', programs: [{}], ...(i % 4 === 2 ? { error: { reason: 'PROGRAM_FAILED', message: 'exit 1', about: { exit: 1, said: 'The shop did not answer' } } } : { rows: { count: 3 }, report: { summary: `${2 + i % 3} things run low` } }) }))
  };
}
/** The tables of a run, which only the whole receipt has. */
const TABLE = [{ type: 'table', title: 'What runs low', columns: [{ key: 'item', label: 'Item', link: 'url' }, { key: 'left', label: 'Left' }, { key: 'shop', label: 'Shop' }],
  rows: [['Shoes, size 42, the brown ones that everybody wants', 2, 'Harbour street'], ['Hats', 4, 'Old town'], ['The blue bag', 0, 'Harbour street']].map(([item, left, shop], i) => ({ item, left, shop, url: `https://shop.example/${i}` })) }];

const SKILLS = [['invoice-download', 'Collects the invoices of last month from the shop and names them by date', 'https://shop.example'], ['hn-digest', "Today's stories about browsers, as a short digest", 'https://news.ycombinator.com'], ['issue-triage', 'Sorts new issues by label and marks those that need a way to reproduce them', 'https://github.com'],
  ['weekly-report', 'Fills the numbers of the week into the report', 'https://docs.google.com'], ['price-check', 'Compares the price of a product in three shops', 'https://store.steampowered.com']] as const;

function apps() {
  const known = clients({ ordered: () => [] } as never, MCP, clientTargets('/nowhere', {}, 'linux')).map(client => ({ ...client, installed: ['codex', 'claude-code', 'cursor', 'gemini-cli', 'vscode'].includes(client.kind), installUrl: installLink(client.kind, MCP, false) }));
  for (const client of known) {
    if (client.kind === 'claude-code') Object.assign(client, { active: true, connected: true, configured: true, lastSeen: ago(2) });
    if (client.kind === 'cursor') Object.assign(client, { connected: true, configured: true });
    if (client.kind === 'codex') Object.assign(client, { elsewhere: 'http://127.0.0.1:9562/mcp' });
  }
  return { mcp: MCP, clients: known, imports: importOptions(MCP, false).map(entry => ({ ...entry, active: false, installed: false, connected: false, lastSeen: null })) };
}

function numbers() {
  const values: Record<string, number> = { calls: 18_420, actions: 14_210, failures: 312, successRate: 97.8, agents: 4, sessions: 96, tabs: 214, tokensBrowserIo: 6_420_000, tokensReported: 0, tokensSavedCaptcha: 180_000, tokensSavedDiffs: 4_260_000, tokensSavedVsScreenshots: 5_400_000, tokensSavedBatch: 960_000, tokensSavedTruncation: 42_000, tokensWastedRedundantSnapshots: 8_000,
    ocrRuns: 71, ocrSolved: 63, ocrSuccessRate: 88.7, pointerPaths: 1420, pointerClicks: 880, humanKeystrokes: 19_200, idleMoves: 460, idleScrolls: 140, idleVisits: 40, idleBehaviours: 180, pacingSeconds: 6400, challengesDetected: 80, humanHandoffs: 14, blockedByChallenge: 9, isolatedPastes: 52, screenshots: 360, snapshots: 2400, reads: 1800, thinkSeconds: 42_000, browserSeconds: 19_000, waitSeconds: 4500 };
  const agents = [['claude-code', 'Claude Code'], ['codex', 'Codex'], ['cli', 'Waymark CLI'], ['waymark-scheduler', 'waymark-scheduler']];
  return {
    range: { from: ago(30 * 1440), to: ago(0) }, metrics: Object.entries(values).map(([id, value]) => ({ id, value, ...(/^tokens/.test(id) ? { estimate: true } : {}) })),
    agents: agents.map(([agent, label], i) => ({ agent, label, sessions: 40 - i * 9, actions: 6400 - i * 1500, successRate: 99 - i, tokensPerSession: 7200 - i * 900 })),
    daily: times(30, day => ({ day: new Date(Date.now() - (29 - day) * 86_400_000).toISOString().slice(0, 10), actions: 600, agents: Object.fromEntries(agents.map(([agent], i) => [agent, Math.round(wave(day * 7 + i) * 260 / (i + 1))])) })),
    heatmap: times(7, day => times(24, hour => (hour < 7 ? 0 : Math.round(wave(day * 24 + hour) * 40)))),
    tools: ['act', 'snapshot', 'read', 'tabs', 'batch', 'schedules', 'extract', 'download'].map((tool, i) => ({ tool, calls: 4200 >> i, avgMs: 210 + i * 40 })),
    failures: { byCategory: [['timeout', 120], ['stale_ref', 84], ['network', 61], ['bad_input', 30]].map(([category, count]) => ({ category, count, example: 'Timeout 5000ms' })), recent: times(3, i => ({ action: 'act', at: ago(60 + i * 300), error: 'Timeout 5000ms exceeded while waiting for the page to answer', sessionKey: `s${i}`, eventId: `e${i}` })) },
    sites: ['github.com', 'mail.google.com', 'a-rather-long-name-of-a-machine.department.example.com', 'weibo.com', 'news.ycombinator.com'].map((host, i) => ({ host, navigations: 120 >> i, actions: 640 >> i, failures: i, p50NavigateMs: 650 + i * 90, p90NavigateMs: 1200 + i * 400, challenges: i % 2 }))
  };
}

const RULES = [{ name: 'Videos', when: { domainSuffix: ['douyin.com', 'douyinpic.com', 'ixigua.com'] }, underlay: 'direct', fallback: ['via:http-7890', 'system'], limit: { bytesPerDay: 2 * GB, then: 'next' } }, { when: { purpose: 'download' }, underlay: 'direct' }, { enabled: false, when: { kind: 'anonymous', virtual: true }, underlay: 'system' }];
const WAYS = [{ id: 'system', underlay: 'system', rules: [] }, { id: 'no-vpn', underlay: 'direct', rules: [{ underlay: 'direct' }] }, { id: 'save-vpn', underlay: 'direct', rules: [{ when: { purpose: 'download' }, underlay: 'direct' }, { when: { purpose: 'browser' }, underlay: 'direct', fallback: ['system'] }] }, { id: 'through', underlay: 'via:first', rules: [{ underlay: 'via:first' }], needs: 'hop' }];
const ROADS = {
  adapters: { system: 'Meta', physical: 'WLAN', virtual: true, interfaces: ['Meta', 'WLAN', 'Ethernet'], choices: [{ name: 'WLAN', virtual: false }, { name: 'Ethernet', virtual: false }, { name: 'Meta', virtual: true }] }, profileUnderlays: { 'acct-02': 'interface:Ethernet' },
  traffic: { day: '2026-12-27', roads: [{ road: 'system', adapter: 'Meta', virtual: true, up: 80_000_000, down: 1.9 * GB }, { road: 'direct', adapter: 'WLAN', virtual: false, up: 9_000_000, down: 400_000_000, rule: 1, limit: { bytesPerDay: 2 * GB, then: 'next', used: 409_000_000 } }] }
};

/** Some years of steps end as this many on a page. */
const STEPS: [action: string, text: string, status?: string, error?: string][] = [['navigate', 'Open the list of orders'], ['read', 'Read the text of the page · 11.2 KB'], ['click', 'Click “Next page”'], ['snapshot', 'Read the structure of the page · 96 elements one can use'], ['fill', 'Fill in “Order number”'], ['click', 'Click “Export”', 'failure', 'Timeout 5000ms exceeded while waiting for the export to begin'], ['click', 'Click “Export”'], ['wait', 'Wait for the file'], ['tabs.close', 'Close the tab']];
function detail(load: ConsoleLoad, id: string) {
  const task = [...load.running, ...load.ended].find(one => one.id === id)!;
  return { task, tabs: times(4, i => ({ url: load.tabs[i].url, title: load.tabs[i].title, state: ['loaded', 'suspended', 'waiting'][i % 3], open: i < 3 })),
    steps: times(18, i => { const [action, text, status = 'success', error] = STEPS[i % STEPS.length]; return { id: `step${i}`, at: ago(20 - i), action, text, status, durationMs: 180 + i * 260, url: `${load.tabs[i % 4].url}?order=1042&from=2026-12-01&to=2026-12-24`, ...(error ? { error } : {}), ...(i % 3 === 1 ? { screenshot: `shot-${i}.jpg` } : {}) }; }).reverse() };
}

/** What each page asks for, answered. Give the returned `load` other values before the page is opened. */
export async function serveEveryPage(page: Page, language = 'en', scale: 1 | 4 = 1): Promise<{ load: ConsoleLoad; served: Served }> {
  const load = consoleLoad(scale);
  Object.assign(load.network, ROADS);
  for (const profile of load.network.profiles as { route: string; path?: object }[]) if (profile.route.startsWith('pool:')) profile.path = { underlay: 'system', adapter: 'Meta', virtual: true };
  load.schedules.push({ ...load.schedules[0], id: 'watching', name: 'Printer and paper', recipe: { id: 'watch.prices' }, last: { status: 'succeeded', at: ago(200), summary: '1 of 2 changed: Printer' } } as never);
  load.schedules.push({ ...load.schedules[0], id: 'stock-daily', name: 'Stock every morning', url: undefined, recipe: { id: 'own.stock', version: '1.0.0', inputs: {}, effects: 'draft' }, last: { status: 'succeeded', at: ago(1144), summary: '1 thing runs low' } } as never);
  const served = await serveConsole(page, load, language), { earlier, ...whole } = automations(language), report = numbers(), runs = [...whole.runs, ...earlier];
  const answers: Record<string, (body: unknown, query: URLSearchParams) => unknown> = {
    'GET recipes': () => whole, 'GET recipes/runs': (_body, query) => ({ runs: runs.filter(({ recipe, schedule }) => query.get('recipe') ? recipe.id === query.get('recipe') : !schedule) }), ...Object.fromEntries(runs.map(run => [`GET recipes/runs/${run.run}`, () => run.rows ? { ...run, report: { ...run.report, blocks: TABLE } } : run])), 'GET recipes/runs/run0/log': () => ({ text: '' }), 'GET skills': () => SKILLS.map(([name, description, site], i) => ({ name: `waymark-${name}`, description, sites: [site], runs: i * 3, createdAt: ago(9000), ...(i ? { lastRunAt: ago(i * 700) } : {}) })), 'GET clients': apps, 'GET insights': () => report,
    'GET claims': () => ({ claims: [{ id: 'c1', object: 'basket', site: 'https://shop.example', kind: 'form', task: { name: load.running[0].name } }] }),
    'POST network': body => {
      const { action, op } = body as { action?: string; op?: string };
      if (action === 'rules') return op === 'get' ? { rules: RULES, hops: { 'http-7890': { type: 'http', port: 7890 } }, underlay: 'system', presets: WAYS } : { ok: true };
      return action === 'nodes' ? { nodes: load.nodes, total: load.nodes.length } : { ok: true };
    }
  };
  for (const [path, answer] of Object.entries(answers)) served.answers.set(path, answer);
  for (const { id } of [...load.running, ...load.ended.slice(0, 5)]) served.answers.set(`GET tasks/${id}`, () => detail(load, id));
  return { load, served };
}

/** Every page of the console by its address, for whoever goes through all of them. Those of the places are read from the page itself. */
export const PLACE_NAMES = [...readFileSync('src/app/shell/console-places.js', 'utf8').matchAll(/^\s+(?:'?[\w-]+'?: \{ label: .*)$/gm)].flatMap(([line]) => [...line.matchAll(/(?:^|, )\s*'?([\w-]+)'?: \{ label:/g)].map(([, name]) => name));
