import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { WaymarkError } from '../../errors.js';
import { atomicWriteFileSync, settleWrites } from '../atomicWrite.js';
import { runtimeBuildInfo } from '../buildInfo.js';
import { LastCount, type Counted } from '../lastCount.js';
import { inThread } from '../thread.js';
import { isLockHolderAlive, LOCK_FILE, type UserDataLockInfo } from '../userDataLock.js';
import { copyState, putBack } from './copies.js';
import { lostBetween, stateFiles, statePlaces, takeInventory, writtenFolders, type Inventory, type StateConfig } from './inventory.js';
import { STATE_REGISTRY, type StateEntry, type StatePlaces } from './registry.js';

/** Which release wrote the data last and in which formats. It lies in browser.userDataDir and moves with it, like the instance's id. */
export const STATE_FILE = 'waymark-state.json';
const HISTORY = 20;

export interface StateUpgrade { at: string; from: string; to: string; changed: string[]; copy?: string }
export interface StateManifest { version: 1; app: string; formats: Record<string, number>; upgrades: StateUpgrade[] }
export interface StateStart { inventory: Inventory; manifest: StateManifest; /** When `inventory` was counted (ms). */ countedAt: number; /** This start came from another release. */ upgraded?: StateUpgrade; problem?: string }

/** Releases up to 0.30 wrote no such file; their data is in format 1 throughout. */
const BEFORE = 'before 0.31';

export function readManifest(places: StatePlaces): StateManifest | undefined {
  const file = join(places.profiles.default, STATE_FILE);
  if (!existsSync(file)) return undefined;
  try {
    const data = JSON.parse(readFileSync(file, 'utf8')) as StateManifest;
    if (typeof data.app === 'string' && data.formats && typeof data.formats === 'object') return { ...data, upgrades: Array.isArray(data.upgrades) ? data.upgrades : [] };
  } catch { /* reported below */ }
  throw new WaymarkError('USAGE', `${file} is damaged, so Waymark cannot tell which release wrote its data. Restore it from a backup, or delete it if the data comes from 0.30 or earlier.`);
}

/** Another process works with these files; the start is about to be refused for that (userDataLock.ts). */
function inUseElsewhere(places: StatePlaces): boolean {
  try {
    const holder = JSON.parse(readFileSync(join(places.profiles.default, LOCK_FILE), 'utf8')) as UserDataLockInfo;
    return holder.pid !== process.pid && isLockHolderAlive(holder);
  } catch { return false; }
}

function migrate(places: StatePlaces, entry: StateEntry, from: number): boolean {
  let changed = false;
  for (const file of stateFiles(places, [entry]).flatMap(({ files }) => files)) {
    const old = readFileSync(file, 'utf8');
    let text = old;
    for (let format = from + 1; format <= entry.format; format++) text = entry.steps?.[format]?.(text) ?? text;
    if (text !== old) { atomicWriteFileSync(file, text, { mode: 0o600 }); changed = true; }
  }
  return changed;
}

/** What is stored in a newer form than this release knows. */
export const newerForms = (formats: Record<string, number> | undefined, registry: readonly StateEntry[] = STATE_REGISTRY): string[] =>
  registry.filter(({ id, format }) => (formats?.[id] ?? 1) > format).map(({ title }) => title);

export interface StateOptions { registry?: readonly StateEntry[]; version?: string; now?: Date }

/**
 * At every start, before anything reads what is stored:
 * - data in a newer form than this release knows stops the start, because writing to it would damage it;
 * - after a change of release, what people would miss is copied, and files in an older form are brought to the new one;
 * - what is there is counted before and after. If anything is missing then, the copy goes back and the start stops.
 */
export function prepareState(config: StateConfig, { registry = STATE_REGISTRY, version = runtimeBuildInfo().version, now = new Date() }: StateOptions = {}): StateStart | undefined {
  const places = statePlaces(config);
  if (inUseElsewhere(places)) return undefined;
  for (const folder of writtenFolders(places, registry)) settleWrites(folder);
  const known = readManifest(places);
  const newer = newerForms(known?.formats, registry);
  if (newer.length) throw new WaymarkError('USAGE', `This data was last used by Waymark ${known!.app}, which stores it in a newer form (${newer.join(', ')}). Waymark ${version} would damage it. Start ${known!.app} or later, or go back to the copy in ${join(places.data, 'state-backups')} that was made before the upgrade.`);
  const before = takeInventory(places, registry);
  const empty = !known && before.items.every(({ keep, files }) => keep !== 'must' || files === 0);
  const older = empty ? [] : registry.filter(({ id, format }) => (known?.formats[id] ?? 1) < format);
  // A kind of file this release adds, made from what is there; once it exists it is in its own form.
  const adopting = empty ? [] : registry.filter(entry => entry.adopt && known?.formats[entry.id] === undefined && stateFiles(places, [entry]).every(({ files }) => !files.length));
  const from = known?.app ?? BEFORE;
  const formats = { ...known?.formats, ...Object.fromEntries(registry.map(({ id, format }) => [id, format])) };
  if (empty || (from === version && !older.length && !adopting.length)) return save(places, { version: 1, app: version, formats, upgrades: known?.upgrades ?? [] }, before, known);

  let copy: string | undefined, problem: string | undefined;
  const absent = [...(known ? [] : [{ area: 'profile' as const, profile: 'default', path: STATE_FILE }]), ...adopting.map(entry => ({ area: entry.area, path: entry.files[0] }))];
  try { copy = copyState(places, registry, from, version, absent, now); }
  catch (error) {
    problem = `Waymark could not copy its data before the upgrade: ${message(error)}`;
    if (older.length || adopting.length) throw new WaymarkError('USAGE', `${problem} Nothing was changed.`);
  }
  let inventory = before;
  const changed: string[] = [];
  try {
    for (const entry of older) if (migrate(places, entry, known?.formats[entry.id] ?? 1)) changed.push(entry.id);
    for (const entry of adopting) if (entry.adopt!(places)) changed.push(entry.id);
    if (changed.length) inventory = takeInventory(places, registry);
    const lost = lostBetween(before, inventory);
    if (lost.length) throw new Error(`it would lose ${lost.join('; ')}`);
  } catch (error) {
    putBack(places, copy!);
    throw new WaymarkError('USAGE', `Waymark ${version} could not take over the data of ${from}: ${message(error)}. Everything was put back as it was.`);
  }
  const upgraded: StateUpgrade = { at: now.toISOString(), from, to: version, changed, ...(copy ? { copy } : {}) };
  return { ...save(places, { version: 1, app: version, formats, upgrades: [...(known?.upgrades ?? []), upgraded].slice(-HISTORY) }, inventory, known), upgraded, ...(problem ? { problem } : {}) };
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function save(places: StatePlaces, manifest: StateManifest, inventory: Inventory, known: StateManifest | undefined): StateStart {
  const start = { inventory, manifest, countedAt: Date.now() };
  if (JSON.stringify(known) === JSON.stringify(manifest)) return start;
  try { atomicWriteFileSync(join(places.profiles.default, STATE_FILE), JSON.stringify(manifest, null, 2)); }
  catch (error) { return { ...start, problem: `Waymark could not note the form of its data: ${message(error)}` }; }
  return start;
}

/** The copy the last upgrade of this data left. */
export const lastCopy = (config: StateConfig): string | undefined => readManifest(statePlaces(config))?.upgrades.at(-1)?.copy;

/** Takes back the last upgrade, for a release that is to run on the data again. False: there is none since `seen`, the lastCopy of before. */
export function undoUpgrade(config: StateConfig, seen?: string): boolean {
  const copy = lastCopy(config);
  if (!copy || copy === seen) return false;
  putBack(statePlaces(config), copy);
  return true;
}

const starts = new WeakMap<object, StateStart>();

/** What the start prints; what it found stays with the configuration for GET /api/state. */
export function startState(config: StateConfig): string[] {
  const start = prepareState(config);
  if (!start) return [];
  starts.set(config, start);
  const { upgraded, problem, inventory } = start;
  return [
    ...(upgraded ? [`Waymark took over the data of ${upgraded.from}${upgraded.changed.length ? `, with a new form for: ${upgraded.changed.join(', ')}` : ''}.${upgraded.copy ? ` A copy from before is in state-backups/${upgraded.copy}.` : ''}`] : []),
    ...(problem ? [problem] : []),
    ...(inventory.unknown.length ? [`These files in Waymark's folders are not from this release: ${inventory.unknown.join(', ')}`] : [])
  ];
}

/** `now` was true at `countedAt`; while `counting`, a newer count is on its way (core/lastCount.ts). */
export interface StoredState extends Omit<Counted<Inventory>, 'found'> { app: string; atStart?: Inventory; now?: Inventory; upgrades: StateUpgrade[] }

const counts = new WeakMap<object, LastCount<Inventory>>();
const INVENTORY = new URL('./inventory.js', import.meta.url).href;

export function storedState(config: StateConfig): StoredState {
  const start = starts.get(config);
  let count = counts.get(config);
  if (!count) counts.set(config, count = new LastCount(() => inThread<typeof takeInventory>(INVENTORY, 'takeInventory', statePlaces(config)), start && { found: start.inventory, at: start.countedAt }));
  const { found, ...state } = count.ask();
  return { app: start?.manifest.app ?? runtimeBuildInfo().version, ...(start ? { atStart: start.inventory } : {}), ...(found ? { now: found } : {}), ...state, upgrades: start?.manifest.upgrades ?? [] };
}
