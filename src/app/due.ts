import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { openExits } from '../browser/network/exits.js';
import { cadenceOptions } from '../capabilities/providers/SessionCadence.js';
import { fromRoot, loadConfig } from '../config.js';
import { instanceId } from '../core/instanceId.js';
import { isLockHolderAlive, LOCK_FILE, type UserDataLockInfo } from '../core/userDataLock.js';
import { discoverWorkflows } from '../ecosystem/workflowManifests.js';
import { DEFAULT_PROFILE, isAnonymousProfile } from '../profiles.js';
import { holdOf } from '../schedules/due.js';
import { paceOf } from '../schedules/pace.js';
import { advance, nextSlot, type Job } from '../schedules/plan.js';
import { MAX_LATE, ScheduleStore } from '../schedules/store.js';
import type { AppConfig } from '../types.js';

/**
 * What `waymark run` has to know before it starts a browser (#141), answered from the files of this installation:
 *   node dist/app/due.js <schedule id or name, or workflow> [--due] [--data DIR]
 * Which schedule or workflow is meant, whether a Waymark already runs on this data, and with --due whether there is
 * anything to do now. A due time that something keeps off is used up here, as the scheduler would do it.
 */
export interface Answer {
  dataDir: string; instance: string; config?: string;
  running?: { pid: number; port: number };
  /** `minute`: of this computer's hour, at which it is due; the operating system's scheduler asks then. */
  plan?: { id: string; name: string; enabled: boolean; module?: string; url?: string; minute: number };
  module?: string;
  /** `waitMs`: the site it needs is free again after that long. */
  due?: boolean; waitMs?: number; code?: string; message?: string; next?: string;
}

/** A data folder of its own: settings, sign-ins, history and pace are kept there and apart from the usual ones. */
export function privateConfig(dir: string): string {
  const usual = loadConfig('desktop', { quiet: true }), file = join(dir, 'waymark.json');
  mkdirSync(dir, { recursive: true });
  // The workflows this person trusts hold here too; written at every start, so that a withdrawn trust is withdrawn here.
  writeFileSync(file, JSON.stringify({
    settingsFile: join(dir, 'settings.json'), browser: { headless: false, userDataDir: join(dir, 'profile') }, audit: { directory: join(dir, 'audit') },
    ecosystem: { ...usual.ecosystem, ...(usual.ecosystem?.pluginsDir ? { pluginsDir: resolve(usual.ecosystem.pluginsDir) } : {}) }
  }, null, 2));
  return file;
}

function holder(dataDir: string): Answer['running'] {
  try {
    const lock = JSON.parse(readFileSync(join(dataDir, LOCK_FILE), 'utf8')) as UserDataLockInfo;
    return lock.port !== undefined && isLockHolderAlive(lock) ? { pid: lock.pid, port: lock.port } : undefined;
  } catch { return undefined; }
}

function openStore(config: AppConfig, scope: string): ScheduleStore | undefined {
  const file = join(config.taskDirectory ?? resolve(dirname(resolve(config.audit.directory)), 'tasks'), `schedules-${scope}.sqlite`);
  if (!existsSync(file)) return undefined;
  const exits = openExits(config);
  const store = new ScheduleStore(file, plan => exits.keyOf(plan.profile ?? DEFAULT_PROFILE, plan.url));
  store.pace = paceOf(cadenceOptions(config.browser.cadence));
  store.visits.exits = exits;
  store.visits.isGuest = profile => isAnonymousProfile(config, profile);
  exits.bind(store.visits.exitMemory(), () => undefined);
  return store;
}

/** The schedule of this id, or the one of this name. Two of one name are not guessed between. */
function findPlan(store: ScheduleStore, target: string) {
  const plans = store.list(), named = plans.filter(plan => plan.name === target);
  const plan = plans.find(({ id }) => id === target) ?? (named.length === 1 ? named[0] : undefined);
  if (!plan && named.length) throw new Error(`${named.length} schedules are called "${target}". Give the id of one: ${named.map(({ id }) => id).join(', ')}.`);
  return plan;
}

export function dueNow(store: ScheduleStore, id: string, now: number): Pick<Answer, 'due' | 'waitMs' | 'code' | 'message' | 'next'> {
  const plan = store.list().find(item => item.id === id)!, done = plan.last?.code === 'DONE';
  if (!plan.enabled) return { due: false, code: done ? 'DONE' : 'PAUSED', message: done ? 'Its work is done for good.' : 'The schedule is paused.' };
  if (!store.due(now).includes(id)) return { due: false, code: 'NOT_DUE', message: 'It is not its time.', next: plan.nextAt };
  const job = { ...store.get(id), id } as Job, late = now - advance(job, Date.parse(plan.nextAt!), now).latest > MAX_LATE;
  const hold = late ? { skip: { code: 'MISSED', message: 'Its time was more than 6 hours ago.' } } : holdOf(store, job, now);
  if (!hold) return { due: true };
  if ('at' in hold) return { due: true, waitMs: hold.at - now };
  store.skip(id, now, hold.skip);
  const { nextAt } = store.list().find(item => item.id === id)!;
  return { due: false, code: hold.skip.code, message: hold.skip.message, next: nextAt };
}

export function answer(target: string, { due = false, data }: { due?: boolean; data?: string } = {}, now = Date.now()): Answer {
  const own = data ? privateConfig(resolve(data)) : undefined;
  if (own) process.env.WAYMARK_CONFIG = own;
  else process.env.WAYMARK_CONFIG ??= process.env.AGENT_BROWSER_CONFIG ?? './config/electron.json';
  const config = loadConfig('desktop', { quiet: true }), dataDir = fromRoot(config.browser.userDataDir);
  mkdirSync(dataDir, { recursive: true });
  const found: Answer = { dataDir, instance: instanceId(dataDir), running: holder(dataDir), ...(own ? { config: own } : {}) };
  if (!target) return found; // a job in a file: only where its data is
  const store = openStore(config, found.instance);
  try {
    const plan = store && findPlan(store, target);
    if (store && plan) return { ...found, plan: { id: plan.id, name: plan.name, enabled: plan.enabled, module: plan.module, url: plan.url, minute: new Date(nextSlot(plan, now)).getMinutes() }, ...(due ? dueNow(store, plan.id, now) : {}) };
  } finally { store?.close(); }
  const dirs = [config.ecosystem?.pluginsDir, './plugins', './examples/workflows'].filter((dir): dir is string => Boolean(dir)).map(dir => resolve(dir));
  const known = discoverWorkflows([...new Set(dirs)]).plugins.filter(({ module }) => module).map(({ id }) => id);
  if (known.includes(target)) return { ...found, module: target };
  throw new Error(`No schedule and no workflow with code is called "${target}". Schedules: waymark schedules list. Workflows: ${known.join(', ') || 'none found'}.`);
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const args = process.argv.slice(2), at = args.indexOf('--data');
  const data = at < 0 ? undefined : args.splice(at, 2)[1], due = args.includes('--due');
  try { console.log(JSON.stringify(answer(args.find(arg => arg !== '--due') ?? '', { due, data }))); }
  catch (error) { console.log(JSON.stringify({ error: (error as Error).message })); process.exitCode = 1; }
}
