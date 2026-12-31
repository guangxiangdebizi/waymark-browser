import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { adoptProfiles, PROFILE_STORE_FILE } from '../profileStore.js';
import { ALIVE_FILE } from '../downtime.js';
import { SITE_PERMISSIONS_FILE } from '../sitePermissions.js';
import { SYNC_JAR_FILE, SYNC_STATE_FILE } from '../syncPorts.js';

/** Registration lives above the data areas. It is not part of a profile backup or a sync. */
export const INSTANCE_ENTRY = { directory: 'instances', settings: 'config.json', windows: 'launch.cmd', posix: 'launch.sh', switching: 'switching.lock' } as const;

/** The folders of one instance. `profiles` maps each profile's name to its own folder, `default` included. */
export interface StatePlaces { data: string; records: string; tasks: string; audit: string; skills: string; downloads: string; settingsFile: string; profiles: Record<string, string> }
export type StateArea = Exclude<keyof StatePlaces, 'profiles' | 'settingsFile'> | 'profile';

/** null: the file is there but could not be read, for example because a browser holds it. */
export type Counts = Record<string, number | null>;

/**
 * must: people would miss it; copied before an upgrade changes anything, and an upgrade that loses some is taken back.
 * history: what happened; it ages out by its own rules. cache: Waymark makes it again.
 */
export type StateKeep = 'must' | 'history' | 'cache';

export interface StateEntry {
  id: string;
  /** What it is, for people. */
  title: string;
  area: StateArea;
  /** Paths inside the area. `*` stands for any part of one name; a pattern that names a folder covers all in it. */
  files: string[];
  keep: StateKeep;
  /** Raise it when an older release would misread the new form, and add the step that gets there. */
  format: number;
  /** One step per format after the first. A step may meet a file that is already in the new form and must leave it as it is. */
  steps?: Record<number, (file: string) => string>;
  sealed?: boolean;
  count?: (files: string[]) => Counts;
  /**
   * Makes the entry's files from what an older release kept, at the first start that finds none: after the copy of what
   * people would miss, counted like a step, and taken back with everything else if it throws. True when it wrote.
   */
  adopt?: (places: StatePlaces) => boolean;
  /** The browser writes these while it runs. A profile whose browser stays open for the next start (#142) is not counted, copied or put back in them. */
  byBrowser?: true;
  /** Those of the paths that hold files people and agents work with. An agent may send them to a site, and nothing else here (browser/media/uploadPaths.ts). */
  forUse?: string[];
}

type Json = Record<string, unknown>;
const json = (file: string) => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as Json;
const size = (value: unknown): number => Array.isArray(value) ? value.length : value && typeof value === 'object' ? Object.keys(value).length : 0;
const inJson = (read: (data: Json) => Record<string, unknown>) => (files: string[]): Counts => {
  const counts: Counts = {};
  for (const file of files) for (const [name, value] of Object.entries(read(json(file)))) counts[name] = (counts[name] ?? 0) + size(value);
  return counts;
};

/** Rows per table. A table that an older release did not have yet counts as none. */
const inTables = (tables: Record<string, string>) => (files: string[]): Counts => {
  const { DatabaseSync: Database } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const counts: Counts = {};
  for (const file of files) {
    let db: DatabaseSync | undefined;
    try {
      db = new Database(file, { readOnly: true });
      const known = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => String((row as { name: unknown }).name)));
      for (const [name, table] of Object.entries(tables)) {
        const rows = known.has(table) ? Number((db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n) : 0;
        counts[name] = (counts[name] ?? 0) + rows;
      }
    } finally { db?.close(); }
  }
  return counts;
};

/** The settings files of a data folder: the configured one, and both names a desktop or server start may have used. */
export const settingsFiles = (places: Pick<StatePlaces, 'data' | 'settingsFile'>): string[] =>
  [...new Set([...['settings.json', 'electron-settings.json'].map(name => join(places.data, name)), places.settingsFile])].filter(file => existsSync(file));

const each = (name: string) => (files: string[]): Counts => ({ [name]: files.length });

/** Up to format 1 a pin named its node by an id that changed with the feed; `key` names it by the node's own name. */
const pinsByName = (text: string): string => JSON.stringify(Object.fromEntries(
  Object.entries(JSON.parse(text) as Record<string, { id: string; key?: string }>).map(([profile, pin]) => [profile, { ...pin, key: pin.key ?? pin.id }])));

/**
 * Everything Waymark keeps on disk, one entry per kind (docs/local-data.md). Upgrades work from this list alone: what is
 * copied first, which files are brought to a new form, and what is counted before and after. A test fails for a file
 * name in the source that no entry covers, so a new kind of file gets its place here on the day it is written.
 */
export const STATE_REGISTRY: readonly StateEntry[] = [
  // uiLanguage and uiTimezone are optional reader preferences in these existing files (settingsSchema.ts).
  { id: 'settings', title: 'Settings, accounts and proxies', area: 'data', files: ['settings.json', 'electron-settings.json'], keep: 'must', format: 1,
    count: inJson(data => {
      const network = (data.network ?? {}) as Json, proxy = (data.proxy ?? {}) as Json;
      return { profiles: data.profiles, feeds: network.subscriptions, publicLists: network.publicLists, nodes: network.nodes, proxyRules: proxy.rules };
    }) },
  { id: 'profile-store', title: 'Groups, templates, trash and habits of profiles', area: 'data', files: [PROFILE_STORE_FILE, `${PROFILE_STORE_FILE}-*`], keep: 'must', format: 1,
    adopt: places => adoptProfiles(join(places.data, PROFILE_STORE_FILE), settingsFiles(places)),
    count: files => inTables({ profileRecords: 'profiles', trashedProfiles: 'trashed_profiles', templates: 'profile_templates', groups: 'profile_groups', pendingCleanups: 'pending_profile_cleanups', habits: 'profile_habits' })(files.filter(file => file.endsWith('.sqlite'))) },
  { id: 'interface', title: 'Layout of the interface', area: 'data', files: ['ui-config.json', 'ui-rollback.json'], keep: 'must', format: 1 },
  { id: 'assistant', title: 'Assistant conversations and tool results', area: 'data', files: ['assistant'], keep: 'must', format: 1 },
  { id: 'secrets', title: 'Keys and sealed settings', area: 'data', files: ['secrets'], keep: 'must', format: 1, sealed: true },
  { id: 'pool-nodes', title: 'Nodes of the proxy pool', area: 'data', files: ['network/nodes.enc', 'network/nodes.json'], keep: 'must', format: 1, sealed: true },
  { id: 'public-nodes', title: 'Nodes of lists that anybody can read', area: 'data', files: ['network/public-nodes.json'], keep: 'cache', format: 1 },
  { id: 'road-usage', title: 'Daily managed traffic by road and rule', area: 'data', files: ['network/road-usage.json'], keep: 'must', format: 1 },
  { id: 'exits', title: 'Which account leaves through which node', area: 'data', files: ['network/assignments.json'], keep: 'must', format: 2, steps: { 2: pinsByName }, count: inJson(data => ({ exits: data })) },
  // #513: ICU's table of time zones, one for each zone that a browser was started with.
  { id: 'zones', title: 'Time zones that browsers are started with', area: 'data', files: ['zones'], keep: 'cache', format: 1 },
  { id: 'proxy-core', title: 'Proxy core', area: 'data', files: ['network/run-*', 'network/v*'], keep: 'cache', format: 1 },
  { id: 'interface-use', title: 'How the interface is used', area: 'data', files: ['ui-behavior.jsonl', 'ui-behavior-ack.json'], keep: 'history', format: 1 },
  { id: 'extensions', title: 'Extensions of the profiles', area: 'data', files: ['extensions'], keep: 'must', format: 1, count: files => ({ extensions: files.length ? (readdirSync(files[0]).filter(name => /^[a-p]{32}$/.test(name)).length) : 0 }) },
  { id: 'sync', title: 'Where profiles are kept in sync', area: 'data', files: ['sync'], keep: 'must', format: 1 },
  { id: 'backups', title: 'Backups made on request', area: 'data', files: ['backups'], keep: 'history', format: 1, sealed: true },
  { id: 'experiments', title: 'Results of experiments', area: 'data', files: ['experiments'], keep: 'history', format: 1 },
  { id: 'experiment-mark', title: 'Mark of a data folder made for an experiment', area: 'data', files: ['waymark-experiment.json'], keep: 'cache', format: 1 },
  { id: 'state-copies', title: 'Copies made before upgrades', area: 'data', files: ['state-backups'], keep: 'history', format: 1, sealed: true },

  { id: 'breakers', title: 'Stopped workflows', area: 'records', files: ['workflow-breakers.json'], keep: 'must', format: 1 },
  // #125: what is installed from the plaza, with its grants, trusted hashes, previous versions and copies, and the slots it fills.
  { id: 'plaza', title: 'Plaza packages and their grants', area: 'records', files: ['plaza/registry.json', 'plaza/active.json', 'plaza/packages'], keep: 'must', format: 1,
    count: files => ({ plazaPackages: files.filter(file => file.endsWith('registry.json')).reduce((n, file) => n + Object.keys((json(file).installed ?? {}) as object).length, 0) }) },
  // #186: what is read from a site by name, saved by the agents that worked there: one site pack for each site, and its versions before.
  { id: 'own-site-packs', title: 'Values to read from sites, by name', area: 'records', files: ['site-packs/*/*.json'], keep: 'must', format: 1,
    count: files => ({ savedExtractions: files.filter(file => file.endsWith('waymark-package.json')).reduce((n, file) => n + size((json(file).sitePack as Json | undefined)?.extractions), 0) }) },
  // #94: one journal per recipe run (checkpoints, the intents of irreversible phases, the receipt), its screenshots and
  // rows, full report and recipes a person saved from a script. Losing an intent could repeat a publish, so it is kept like grants.
  { id: 'recipe-runs', title: 'Recipe runs, their checkpoints and receipts', area: 'records', files: ['recipes/runs/*.json', 'recipes/runs/*/rows.jsonl', 'recipes/runs/*/report.json', 'recipes/runs/*/*.png', 'recipes/local'], keep: 'must', format: 1,
    count: files => ({ recipeRuns: files.filter(file => file.endsWith('.json') && basename(dirname(file)) === 'runs').length }) },
  // Files a script left with its run may be videos, so an upgrade leaves them where they are, like downloads. What a person
  // removed waits here for a month (recipes/mounted.ts).
  { id: 'recipe-files', title: 'What scripts left and said, and automations that were removed', area: 'records', files: ['recipes/runs/*/files', 'recipes/runs/*/log.txt', 'recipes/removed'], keep: 'history', format: 1, forUse: ['recipes/runs/*/files'] },
  // #330: what strategies read of sites, every reading of it, and the answers of the sites as they came. The database is
  // what "new since the last time" is told by. The answers are many times its size, so an upgrade leaves them where they are.
  { id: 'collected', title: 'What was read of sites, and when', area: 'records', files: ['collected/collected.sqlite', 'collected/collected.sqlite-*'], keep: 'must', format: 1,
    count: files => inTables({ collectedTargets: 'targets', collectedItems: 'items', collectedReadings: 'readings' })(files.filter(file => file.endsWith('.sqlite'))) },
  { id: 'collected-answers', title: 'Answers of sites as they came', area: 'records', files: ['collected/raw'], keep: 'history', format: 1 },
  { id: 'uploads', title: 'Files to upload', area: 'records', files: ['uploads'], keep: 'history', format: 1, forUse: ['uploads'] },
  { id: 'downloads', title: 'Downloads', area: 'downloads', files: ['*/download.json'], keep: 'history', format: 1, count: each('downloads') },
  // Still format 1 with the times that 0.42 brought (once, after another schedule, when files arrive, within the hour): an
  // older Waymark finds a time it knows in the place it reads (schedules/stored.ts), and leaves the new tables alone.
  { id: 'schedules', title: 'Schedules and their results', area: 'tasks', files: ['schedules-*.sqlite', 'schedules-*.sqlite-*'], keep: 'must', format: 1,
    count: files => inTables({ schedules: 'plans', scheduleRuns: 'runs', sitePauses: 'pauses', siteRefusals: 'refusals', guestRefusals: 'guest_refusals', siteVisits: 'visits', scheduleItems: 'items', tracks: 'tracks', watchedFolders: 'watched_folders' })(files.filter(file => file.endsWith('.sqlite'))) },
  // #220: what runs left beside their records: files their modules made, and results too large for a record. They go with
  // their schedule, or after schedules.resultRetentionDays (schedules/retention.ts). An upgrade
  // leaves them where they are; copying them before each one would cost their size five times over (copies.ts).
  { id: 'schedule-files', title: 'Files of schedule runs', area: 'tasks', files: ['schedules-*-files'], keep: 'history', format: 1,
    count: folders => ({ runsWithFiles: folders.flatMap(folder => names(folder).map(plan => names(join(folder, plan)).length)).reduce((all, n) => all + n, 0) }) },
  { id: 'tokens', title: 'Access tokens', area: 'tasks', files: ['access-*.sqlite', 'access-*.sqlite-*'], keep: 'must', format: 1,
    count: files => inTables({ tokens: 'tokens' })(files.filter(file => file.endsWith('.sqlite'))) },
  { id: 'tasks', title: 'Task history', area: 'tasks', files: ['*.json'], keep: 'history', format: 1, count: each('tasks') },
  { id: 'skills', title: 'Skills', area: 'skills', files: ['*'], keep: 'must', format: 1, count: files => ({ skills: files.filter(file => existsSync(join(file, 'SKILL.md'))).length }) },
  { id: 'scripts', title: 'Saved step sequences', area: 'audit', files: ['declarative-scripts.json'], keep: 'must', format: 1, count: inJson(data => ({ scripts: data })) },
  { id: 'audit', title: 'Audit ledger, page snapshots and screenshots', area: 'audit', files: ['events*.jsonl', 'snapshots', 'screens', 'recordings'], keep: 'history', format: 1 },
  { id: 'netlog', title: 'What sites received and answered', area: 'audit', files: ['netlog/2*', 'netlog/exports'], keep: 'history', format: 1, count: files => ({ networkDays: files.filter(file => /\d{8}$/.test(file)).length }) },
  { id: 'netlog-rules', title: 'What to keep of the answers of sites', area: 'audit', files: ['netlog/keep.json'], keep: 'must', format: 1 },

  { id: 'identity', title: 'Identity of the instance and of each account', area: 'profile', keep: 'must', format: 1,
    files: ['waymark-instance.json', 'persona.json', 'persona-mode.json', 'engine-mode.json'], count: files => ({ personas: files.filter(file => file.endsWith('persona.json')).length }) },
  { id: 'cookies', title: 'Cookies', area: 'profile', keep: 'must', format: 1, byBrowser: true,
    files: ['Network/Cookies', 'Cookies', 'Default/Network/Cookies', 'engine-*/Default/Network/Cookies', 'engine-*/cookies.sqlite'],
    count: files => [['cookies', '/Cookies'], ['moz_cookies', '.sqlite']].reduce<Counts>((all, [table, end]) => {
      const found = files.filter(file => file.replaceAll('\\', '/').endsWith(end));
      return { cookies: Number(all.cookies) + (found.length ? Number(inTables({ n: table })(found).n) : 0) };
    }, { cookies: 0 }) },
  { id: 'session-cookies', title: 'Sign-ins that end with the browser', area: 'profile', files: ['waymark-session-cookies.enc', 'waymark-session-cookies.json'], keep: 'must', format: 1, sealed: true,
    count: files => ({ sessionCopies: files.length ? 1 : 0 }) },
  { id: 'engine-cookies', title: 'Sign-ins that a browser does not save', area: 'profile', files: ['waymark-engine-cookies.enc'], keep: 'must', format: 1, sealed: true,
    count: files => ({ engineCopies: files.length ? 1 : 0 }) },
  // #123: which version of a synced profile this computer holds, and its cookies between two browsers.
  { id: 'sync-profile', title: 'Sync of a profile between computers', area: 'profile', files: [SYNC_STATE_FILE, SYNC_JAR_FILE], keep: 'must', format: 1, sealed: true,
    count: files => ({ syncedProfiles: files.filter(file => file.endsWith(SYNC_STATE_FILE)).length }) },
  // Format 2 names a site and not one form of it. The file is sealed, so LoginVault takes format 1 over when it opens it.
  { id: 'login', title: 'Saved sign-ins', area: 'profile', files: ['waymark-login.bin', 'waymark-login-policy.json'], keep: 'must', format: 2, sealed: true,
    count: files => ({ passwordStores: files.filter(file => file.endsWith('.bin')).length }) },
  { id: 'memory', title: 'What is remembered about an account', area: 'profile', files: ['waymark-memory.json'], keep: 'must', format: 1, count: inJson(data => ({ memories: data.facts })) },
  { id: 'site-permissions', title: 'What sites may use of this computer', area: 'profile', files: [SITE_PERMISSIONS_FILE], keep: 'must', format: 1, count: inJson(data => ({ siteAnswers: data.answers })) },
  { id: 'workspace', title: 'Open tabs', area: 'profile', files: ['waymark-workspace.json'], keep: 'must', format: 1 },
  { id: 'state', title: 'Formats of these files', area: 'profile', files: ['waymark-state.json'], keep: 'must', format: 1 },
  { id: 'handover', title: 'Browsers left open for the next start', area: 'profile', files: ['waymark-handover.json', 'waymark-browser-handover.json', 'engine-*/waymark-browser-handover.json'], keep: 'cache', format: 1, sealed: true },
  { id: 'old-caches', title: 'Browser caches on their way out', area: 'profile', files: ['waymark-old-caches', '*/waymark-old-caches'], keep: 'cache', format: 1 },
  { id: 'alive', title: 'When this instance last ran', area: 'profile', files: [ALIVE_FILE], keep: 'cache', format: 1 },
  { id: 'window', title: 'Whether an update finds the window on the desktop', area: 'profile', files: ['waymark-window.json'], keep: 'cache', format: 1 },
  { id: 'lock', title: 'Mark of the running process', area: 'profile', files: ['waymark-userdata.lock', '*/waymark-userdata.lock'], keep: 'cache', format: 1 }
];

const wild = (part: string) => new RegExp(`^${part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')}$`, process.platform === 'win32' ? 'i' : '');
const names = (folder: string): string[] => { try { return readdirSync(folder).sort(); } catch { return []; } };

/** The paths that exist for one pattern below a folder. */
export function matching(folder: string, pattern: string): string[] {
  return pattern.split('/').reduce<string[]>((found, part) => part.includes('*')
    ? found.flatMap(base => names(base).filter(name => wild(part).test(name)).map(name => join(base, name)))
    : found.map(base => join(base, part)).filter(path => existsSync(path)), [folder]);
}

export const filesIn = (entry: Pick<StateEntry, 'files'>, folder: string): string[] => [...new Set(entry.files.flatMap(pattern => matching(folder, pattern)))];

/** Whether a name directly inside an area, or inside its `network` folder, belongs to an entry of these. */
export const covers = (entries: readonly StateEntry[], path: string): boolean => entries.some(({ files }) => files.some(pattern => {
  const parts = pattern.split('/'), given = path.split('/');
  return given.every((name, i) => i >= parts.length || wild(parts[i]).test(name));
}));
