import type { Page, Route } from 'playwright-core';
import { calledBy, nextTimes, parseWhen, sayWhen } from '../../src/schedules/when.js';
import { BulkJobs, Kept, type BulkAct } from '../../src/tasks/BulkJobs.js';
import { consoleHtml } from '../../src/web/console.js';
import { settingsAnswers } from './consoleSettings.js';
import { shellAsset } from './shellAsset.js';

/**
 * The console with a lot in it (#231): its real page and scripts, and an API answered at the browser's edge. The rows are
 * made up and only there for layout and interaction. `PEAK` is the largest count of each kind seen on one of eight real
 * instances on 2026-12-24; when an instance outgrows it, raise it here.
 */
export const PEAK = { accounts: 12, tabs: 26, nodes: 46, schedules: 6, running: 3, requests: 2, tasks: 200 } as const;
export type Scale = 1 | 4;
/** Nobody has counted these; it is some weeks of an instance whose tasks export a few files a day. */
const FILES = 60;
const FILE_NAMES = ['orders-2026-12.xlsx', 'invoice 1042.pdf', 'Lieferschein und Rechnung für die Bestellung vom 24. Dezember 2026 (endgültige Fassung).pdf', '达人数据_每日汇总.csv', 'product-photos.zip', 'setup-helper.exe', 'cover.png', 'interview.mp4', 'price-list.csv', 'notes'];

const SITES = ['https://www.bilibili.com', 'https://www.xiaohongshu.com', 'https://github.com', 'https://store.steampowered.com', 'https://news.ycombinator.com', 'https://mail.google.com', 'https://www.douyin.com', 'https://weibo.com'];
const CLIENTS = [['claude-code', 'Claude Code'], ['codex', 'Codex'], ['cli', 'Waymark CLI'], ['unknown', 'Waymark Scheduler']] as const;
const NAMES = ['Creator metrics, every channel on the list', 'Order export from the shop', 'Competitor prices', 'Replies that wait for a yes', 'Material for the weekly report', '每日视频数据采集（按达人名单）', 'Sign-in check of all accounts', 'New products, facts compared'];
const REGIONS = ['HK', 'JP', 'SG', 'US', 'TW', 'KR', 'DE', 'GB', 'FR', 'NL', 'CA', 'AU', 'IN', 'TR', 'BR', 'AR'];
const at = <T>(list: readonly T[], index: number): T => list[index % list.length];
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const times = <T>(count: number, make: (index: number) => T) => Array.from({ length: count }, (_, index) => make(index));

/** Every state a run can end in or wait for, so that none is drawn for the first time on somebody's screen. */
const RUNS: ((minutes: number) => Record<string, unknown>)[] = [
  m => ({ status: 'succeeded', at: ago(m), run: `r${m}`, summary: '14 of 14 channels read, 3 with new videos' }),
  m => ({ status: 'succeeded', at: ago(m), run: `r${m}`, excerpt: { title: 'Top sellers', text: 'First line\nSecond line' }, features: { characters: 4046, lines: 95, numbers: 136 } }),
  m => ({ status: 'failed', at: ago(m), run: `r${m}`, message: 'Timeout 30000ms exceeded while waiting for the page', before: { status: 'succeeded', at: ago(m + 1440), run: `b${m}`, summary: '212 orders exported' } }),
  m => ({ status: 'succeeded', at: ago(m), run: `r${m}`, mode: 'module', rows: 212 }),
  m => ({ status: 'running', at: ago(3), run: `r${m}` }),
  m => ({ status: 'skipped', code: 'NOTHING_NEW', at: ago(m), run: `r${m}` }),
  m => ({ status: 'failed', code: 'FAILING', at: ago(m), latestAt: ago(m), retryAfterMs: 3_600_000, times: 4, run: `r${m}` }),
  m => ({ status: 'interrupted', code: 'DIED', at: ago(m), run: `r${m}`, message: 'Worker stopped before completion.' }),
  m => ({ status: 'skipped', code: 'SITE_PACED', at: ago(m), run: `r${m}` }),
  m => ({ status: 'failed', code: 'SITE_PUSHBACK', at: ago(m), run: `r${m}`, message: '429 Too Many Requests' }),
  m => ({ status: 'failed', code: 'ENGINE_BUSY', at: ago(m), run: `r${m}` }),
  m => ({ status: 'failed', code: 'HTTP_502', at: ago(m), run: `r${m}`, message: 'The site answered 502: something is wrong on its side.' }),
  m => ({ status: 'failed', code: 'NAME_NOT_RESOLVED', netError: 'ERR_NAME_NOT_RESOLVED', at: ago(m), run: `r${m}`, message: 'No server was found for this address (ERR_NAME_NOT_RESOLVED).' }),
  m => ({ status: 'failed', code: 'OFFLINE', netError: 'ERR_INTERNET_DISCONNECTED', at: ago(m), run: `r${m}`, message: 'This computer has no connection (ERR_INTERNET_DISCONNECTED).' }),
  m => ({ status: 'interrupted', code: 'MISSED', at: ago(m), run: `r${m}`, message: 'Missed window (>6h); skipped.', missed: 3, missedFrom: ago(m + 4 * 1440), missedTo: ago(m + 2 * 1440) })
];
/** Who set a run off, in every form (src/schedules/starter.ts). */
const STARTERS = [{ by: 'clock' }, { by: 'person', via: 'console' }, { by: 'agent', name: 'Claude Code', via: 'mcp', task: 'done0' }, { by: 'catch-up' }, { by: 'trigger', via: 'cli' }, { by: 'clock' }];
const ORDER = [0, 1, 2, 3, 0, 1, 4, 5, 6, 0, 7, 8, 9, 10, 11, 12, 13, 14];

export function consoleLoad(scale: Scale) {
  const accounts = times(PEAK.accounts * scale, i => ({
    browserMode: 'original', kernelBlockedBySync: false, modeLocked: !i || i % 5 !== 0,
    name: i ? `acct-${String(i).padStart(2, '0')}` : 'default', label: i ? `${at(['Shop', 'Media', 'Collector', 'Service', 'Trial'], i)} ${i}` : 'default', isDefault: !i, engine: 'chrome', effectiveEngine: 'chrome',
    openTabs: i % 5, ...(i % 3 ? { group: at(['Stores', 'Media', 'Research'], i) } : {}), ...(i % 11 === 7 ? { workflowStopped: { reason: 'Three sign-in pages in a row', since: ago(90) } } : {})
  }));
  const task = (i: number, status: string) => ({
    id: `${status}${i}`, name: `${at(NAMES, i)} ${i + 1}`, client: { kind: at(CLIENTS, i)[0], label: at(CLIENTS, i)[1] }, profile: at(accounts, i).name, status, startedAt: ago(i * 37 + 3), lastActivityAt: ago(i * 37 + 1),
    ...(status === 'working' ? {} : { endedAt: ago(i * 37) }), sites: [at(SITES, i)], stats: { actions: 12 + i, failed: i % 7 ? 0 : 2, tokensEst: 900, secondsSaved: 40 }, thumbnails: i % 3 ? [`shot-${i}.jpg`] : [], currentStep: 'read', tabs: 1 + i % 4, tabStates: { loaded: 1, suspended: 0, waiting: 0 }
  });
  const running = times(PEAK.running * scale, i => task(i, 'working'));
  const ended = times(PEAK.tasks, i => task(i, at(['done', 'done', 'idle', 'failed', 'stopped'], i)));
  const requests = times(PEAK.requests * scale, i => ({
    id: `help${i}`, taskId: at(running, i).id, taskName: at(running, i).name, client: at(running, i).client, kind: at(['login', 'captcha', 'approval'], i), reason: at(['The site wants a new sign-in', 'A slider puzzle has appeared', 'Look at the text before it is posted'], i),
    origin: at(SITES, i), status: 'pending', createdAt: ago(i * 9 + 2), page: i + 1, pageId: i + 1
  }));
  const schedules = times(PEAK.schedules * scale, i => ({
    id: `plan${i}`, revision: 'r', name: `${at(NAMES, i)} ${i + 1}`, enabled: i % 6 !== 5, time: `${String(6 + i % 16).padStart(2, '0')}:${at(['00', '20', '40'], i)}`, timezone: 'Europe/Berlin', days: i % 4 ? [1, 2, 3, 4, 5, 6, 7] : [1, 3, 5],
    ...(i % 7 === 3 ? { module: 'price-watch' } : { url: `${at(SITES, i)}/list` }), profile: at(accounts, i).name, ...(i % 5 === 2 ? { cohort: 'Games' } : {}), nextAt: ago(-(i * 23 + 5)), last: { ...at(RUNS, at(ORDER, i))(i * 31 + 4), startedBy: at(STARTERS, i) },
    ...(i === 9 ? { waiting: { code: 'MODULES_FULL', limit: 3 } } : {})
  }));
  const tabs = times(PEAK.tabs * scale, i => {
    const owner = i % 3 ? ended[i % 9] : at(running, i), state = at(['loaded', 'loaded', 'suspended', 'waiting'], i);
    return { id: i + 1, url: `${at(SITES, i)}/p/${i}`, title: `${at(NAMES, i + 3)}, page ${i + 1}`, profile: at(accounts, i).name, taskId: owner.id, agent: owner.client.kind, idleMs: i * 400_000, state, ...(i % 3 ? { tidy: 'close' } : { keep: 'active_task' }) };
  });
  const nodes = times(PEAK.nodes * scale, i => ({ id: `n${i}`, name: `${at(REGIONS, i)} node ${i + 1}`, type: at(['vmess', 'trojan', 'hysteria2'], i), region: at(REGIONS, i), delay: 60 + i * 37 % 400, usedBy: i && i < accounts.length / 2 ? [accounts[i].name] : [] }));
  const regions = nodes.reduce<Record<string, number>>((all, { region }) => ({ ...all, [region]: (all[region] ?? 0) + 1 }), {});
  const signIns = times(PEAK.accounts * scale, i => ({
    id: `s${i}`, profile: at(accounts, i % 7).name, origin: at(SITES, i), account: `per***${i}@example.test`, savedAt: ago(i * 900 + 60), signedInAt: ago(i * 700 + 30), current: i < 7,
    ...(i % 4 ? { usedAt: ago(i * 300 + 5), usedBy: at(NAMES, i) } : {}), ...(i % 9 === 4 ? { refusedAt: ago(40) } : {}), ...(i % 9 === 6 ? { paused: true } : {})
  }));
  const downloads = times(FILES * scale, i => {
    const name = at(FILE_NAMES, i), owner = i % 4 === 3 ? undefined : at(ended, i % 9), status = i % 17 === 5 ? 'quarantined' : i % 29 === 3 ? 'not_saved' : i === 0 ? 'running' : 'saved', id = `file${i}`;
    return { id, name: i < FILE_NAMES.length ? name : name.replace(/(\.\w+)?$/, ` ${i + 1}$1`), bytes: status === 'running' || status === 'not_saved' ? 0 : 900 + i * i * 7919 % 90_000_000, sha256: 'e3b0', url: i % 7 === 6 ? 'waymark:schedule' : `${i % 5 === 4 ? 'blob:' : ''}${at(SITES, i)}/export/${i}?token=***`, profile: at(accounts, i).name, ...(owner ? { taskId: owner.id } : {}),
      createdAt: ago(i * 97 + 2), scan: status === 'quarantined' ? 'flagged' : 'not-scanned', executable: name.endsWith('.exe'), status, ...(status === 'saved' ? { path: `C:\\Users\\person\\.waymark\\data\\downloads\\${id}\\file\\${name}` } : {}), ...(status === 'not_saved' ? { note: 'It was cancelled, or its browser was closed, before the whole file had arrived.', stopped: true } : {}) };
  });
  const count = (state: string) => tabs.filter(tab => tab.state === state).length;
  return {
    theme: 'light', ui: { preset: 'standard', density: 'comfortable', consoleWidth: 'auto', modules: {} as Record<string, boolean> },
    accounts, signIns, running, ended, requests, schedules, tabs, nodes, downloads, binned: [] as typeof schedules,
    summary: { now: ago(0), period: 'evening', working: running.length, savedSeconds: 48_000, secondsSaved: 48_000, savedTokens: 812_000, degraded: false, happeningNow: running, needsLook: requests, recent: ended.slice(0, 5), connected: [{ kind: 'claude-code', label: 'Claude Code' }] },
    tabList: { counts: { loaded: count('loaded'), suspended: count('suspended'), waiting: count('waiting') }, tabs, tasks: [...running, ...ended.slice(0, 9)].map(({ id, name, client, status }) => ({ id, name, client, status })) },
    network: { pool: { state: 'running' }, configured: true, directHosts: ['*.corp.example.com', '10.0.0.0/8', 'a-rather-long-name-of-a-machine.department.example.com'], subscriptions: [{ subscription: 1, provider: 'provider.example', nodes: nodes.length }], ownNodes: 0, nodes: nodes.length, alive: nodes.length - 3, regions, failover: 'off', refreshMinutes: 60,
      profiles: accounts.map((account, i) => ({ profile: account.name, label: account.label, ...(i ? { route: `pool:${at(nodes, i).name}`, node: at(nodes, i).name, region: at(nodes, i).region, delay: at(nodes, i).delay } : { route: 'system' }) })) }
  };
}
export type ConsoleLoad = ReturnType<typeof consoleLoad>;

const PICTURE = '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#dfe6f5"/><rect x="20" y="24" width="180" height="16" fill="#8aa0c8"/><rect x="20" y="56" width="280" height="90" fill="#fff"/></svg>';
export interface Served {
  /** What the page asked to have done, in order. */
  sent: { method: string; path: string; body: unknown }[];
  /** Answers in place of the made-up ones: path without /api/, for one method or all. */
  answers: Map<string, (body: unknown, query: URLSearchParams) => unknown>;
  /** The server's part of acts on several rows: the real one (src/tasks/BulkJobs.ts), and here why it keeps some. A slow one has `bulk.wait`. */
  bulk: { jobs: BulkJobs; keeps: Map<string, string>; wait: number };
}

/** Acts on several rows as the server does them, on the made-up ones. */
function severalOf(load: ConsoleLoad, served: Served): BulkJobs {
  const slow = async () => { if (served.bulk.wait) await new Promise(done => setTimeout(done, served.bulk.wait)); };
  const kept = async (id: string) => { await slow(); const reason = served.bulk.keeps.get(id); if (reason) throw new Kept(reason); };
  const act = (work: (id: string) => void = () => undefined, undo?: (id: string) => void): BulkAct => ({ options: raw => raw, why: id => { const reason = served.bulk.keeps.get(id); return reason ? { reason } : undefined; }, run: async id => { await kept(id); work(id); }, ...(undo ? { undo } : {}) });
  const plan = (id: string) => load.schedules.find(item => item.id === id)!, enable = (enabled: boolean) => (id: string) => { plan(id).enabled = enabled; };
  const drop = <T>(list: T[], fits: (item: T) => boolean) => { const at = list.findIndex(fits); return at < 0 ? undefined : list.splice(at, 1)[0]; };
  const binned = load.binned as unknown as Array<Record<string, unknown>>;
  return new BulkJobs({
    schedules: { nameOf: id => plan(id)?.name, acts: { pause: act(enable(false), enable(true)), resume: act(enable(true), enable(false)), run: act(),
      trash: act(id => binned.push({ ...drop(load.schedules, item => item.id === id)!, trashedAt: ago(0) }), id => load.schedules.push(drop(binned, item => item.id === id) as never)), restore: act(id => load.schedules.push(drop(binned, item => item.id === id) as never)) } },
    accounts: { nameOf: id => load.accounts.find(({ name }) => name === id)?.label, acts: { group: act(), exit: act(), trash: act(id => { drop(load.accounts, ({ name }) => name === id); }, () => undefined), restore: act() } },
    tabs: { nameOf: id => load.tabs.find(tab => String(tab.id) === id)?.title, acts: { close: act(id => { drop(load.tabs, tab => String(tab.id) === id); }, () => undefined), suspend: act(id => { load.tabs.find(tab => String(tab.id) === id)!.state = 'suspended'; }) } },
    downloads: { nameOf: id => load.downloads.find(file => file.id === id)?.name, acts: { remove: act(id => { drop(load.downloads, file => file.id === id); }) } }
  });
}

/** Serves the console and `load` to a page under http://waymark.test/. Nothing is asked of a network or a Waymark. */
export async function serveConsole(page: Page, load: ConsoleLoad, language = 'en'): Promise<Served> {
  const served = { sent: [], answers: new Map(), bulk: { keeps: new Map(), wait: 0 } } as unknown as Served;
  served.bulk.jobs = severalOf(load, served);
  const own = settingsAnswers(language, load);
  const answer = (path: string, query: URLSearchParams): unknown => {
    if (path === 'schedules') return { items: load.schedules, ...(load.binned.length ? { trash: load.binned } : {}), scripts: ['daily'], modules: [{ id: 'price-watch', description: 'Prices of two shops', trusted: true }], profiles: load.accounts.map(({ name, label }) => ({ name, label })), agentReady: true };
    if (/^schedules\/[^/]+\/runs$/.test(path)) { const plan = load.schedules.find(({ id }) => id === path.split('/')[1])!; return { runs: [plan.last, ...times(6, i => ({ ...RUNS[0]((i + 1) * 1440), startedBy: at(STARTERS, i) }))] }; }
    if (path === 'tasks') {
      const all = [...load.running, ...load.ended], q = (query.get('q') ?? '').toLowerCase(), before = query.get('before'), status = query.get('status')?.split(',');
      const found = all.filter(task => (!q || `${task.name} ${task.sites}`.toLowerCase().includes(q)) && (!status || status.includes(task.status)) && (!query.get('profile') || task.profile === query.get('profile')) && (!before || task.startedAt < before)).sort((a, b) => b.startedAt.localeCompare(a.startedAt)), most = Number(query.get('limit')) || 30;
      return { tasks: found.slice(0, most), nextBefore: found.length > most ? found[most - 1].startedAt : null };
    }
    if (/^tasks\/[^/]+$/.test(path)) { const task = [...load.running, ...load.ended].find(({ id }) => id === path.split('/')[1]); return task ? { task, steps: [], tabs: [] } : {}; }
    if (path === 'downloads') { const asked = new Set(load.downloads.map(({ taskId }) => taskId)); return { folder: true, files: load.downloads, tasks: load.ended.filter(({ id }) => asked.has(id)).map(({ id, name, client }) => ({ id, name, client })) }; }
    const fixed: Record<string, unknown> = {
      ...own.answers, summary: load.summary, 'human-help': load.requests, tabs: load.tabList, network: load.network, clients: { mcp: 'http://127.0.0.1:9550/mcp', clients: [{ kind: 'claude-code', label: 'Claude Code', installed: true, connected: true, lastSeen: ago(1) }] },
      claims: { claims: [] }, health: { status: 'healthy' }, 'ui-behavior/insights': { suggestions: [] }, 'safety/pending': { pending: [] }, 'profiles/trash': { trash: [{ name: 'old-shop', trashedAt: ago(6000), folderUnchanged: true }, { name: 'trial-2', trashedAt: ago(9000), folderUnchanged: false }], pendingRemovals: [] }, sync: { profiles: [], places: [], storages: [] }, skills: [], recipes: { recipes: [], runs: [] }
    };
    return Object.hasOwn(fixed, path) ? fixed[path] : {};
  };
  await page.route('**/*', async (route: Route) => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname.replace(/^\/api\//, ''), method = request.method();
    if (url.pathname === '/home') return await route.fulfill({ contentType: 'text/html', body: consoleHtml(language, { mcp: 'http://127.0.0.1:9550/mcp', version: '0.36.0' }) });
    if (url.pathname.startsWith('/assets/')) return await route.fulfill(shellAsset(url.pathname));
    if (path === 'events') return await route.fulfill({ contentType: 'text/event-stream', body: ': connected\n\n' });
    // Some pictures are gone, as retention leaves it.
    if (path.startsWith('audit/screens/')) return /[05]\.jpg$/.test(path) ? await route.fulfill({ status: 404, json: { error: 'not found' } }) : await route.fulfill({ contentType: 'image/svg+xml', body: PICTURE });
    const body: unknown = request.postData() ? request.postDataJSON() : undefined, given = served.answers.get(`${method} ${path}`) ?? served.answers.get(path);
    if (method !== 'GET' && !path.startsWith('ui-behavior')) served.sent.push({ method, path, body });
    const saw = method === 'POST' && /^schedules\/([^/]+)\/seen$/.exec(path);
    if (saw) Object.assign(load.schedules.find(({ id }) => id === saw[1])!, { seen: true });
    if (given) return await route.fulfill({ json: given(body, url.searchParams) ?? null });
    if (method === 'POST' && path === 'schedules/when') {
      const { text, timezone } = body as { text: string; timezone: string }, now = Date.now();
      const result = parseWhen(text, { now, zone: timezone, schedules: load.schedules });
      return await route.fulfill({ json: 'problem' in result ? result : {
        ...result, said: sayWhen(result.when, calledBy(load.schedules)), next: nextTimes(result.when, now)
      } });
    }
    const several = /^bulk(?:\/([^/]+)\/(undo|dismiss))?$/.exec(path);
    if (several) {
      const { jobs } = served.bulk, [, id, verb] = several, asked = body as { kind: string; act: string; items: unknown; options?: Record<string, unknown>; look?: boolean };
      try {
        return await route.fulfill({ json: method === 'GET' ? { jobs: jobs.list() } : verb === 'undo' ? jobs.undo(id) : verb ? (jobs.dismiss(id), { ok: true }) : asked.look ? { items: await jobs.look(asked.kind, asked.act, asked.items, asked.options) } : jobs.start(asked.kind, asked.act, asked.items, asked.options) });
      } catch (error) { return await route.fulfill({ status: 409, json: { error: (error as Error).message, reason: (error as { data?: { reason?: string } }).data?.reason } }); }
    }
    if (path === 'network' && (body as { action?: string } | undefined)?.action === 'nodes') return await route.fulfill({ json: { nodes: load.nodes, total: load.nodes.length } });
    return await route.fulfill({ json: method === 'GET' ? answer(path, url.searchParams) ?? null : own.save(path, (body ?? {}) as Record<string, unknown>) ?? { ok: true } });
  });
  return served;
}
