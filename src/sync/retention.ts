import type { SyncStorage } from '../core/syncPorts.js';
import { ContentStore } from './content.js';
import type { ProfileState } from './state.js';
import { type Picture, piecesOf, treeOf, type Version, type VersionList } from './versions.js';

/** The last ten versions stay, and one of each day for thirty days; then those that nobody has to choose from go. */
export const KEEP_LAST = 10, KEEP_DAYS = 30;
const DAY = 86_400_000;

export function keptVersions(picture: Picture, now: number): Set<string> {
  const kept = new Set(picture.tips.map(({ id }) => id)), days = new Set<string>();
  picture.versions.forEach((version, at) => {
    const age = now - Date.parse(version.at), day = version.at.slice(0, 10);
    // A clock that is far off must not make a version look old: without a sensible date it stays.
    if (at < KEEP_LAST || Number.isNaN(age) || age <= KEEP_DAYS * DAY && !days.has(day)) { kept.add(version.id); days.add(day); }
  });
  return kept;
}

/**
 * Once a day, with the lease, after a version was sent: removes the versions that are not kept. A piece that no kept
 * version has goes a day later, if it is still so: another computer may just be sending a version made of it. When
 * something is on its way or cannot be read, nothing goes, since what it needs is not known.
 */
export async function clearOld(list: VersionList, picture: Picture, storage: SyncStorage, last: ProfileState['cleaned'], now = storage.clock?.() ?? Date.now()): Promise<ProfileState['cleaned']> {
  if (last && now - Date.parse(last.at) < DAY || picture.unread.length || picture.expected.length || picture.tips.length !== 1) return last;
  const kept = keptVersions(picture, now), needed = new Map<Version['space'], Set<string>>();
  for (const version of picture.versions.filter(({ id }) => kept.has(id))) {
    const tree = await treeOf(version, storage);
    if (!tree) return last;
    const pieces = needed.get(version.space) ?? new Set<string>();
    needed.set(version.space, pieces);
    for (const piece of piecesOf(version, tree)) pieces.add(piece);
  }
  for (const version of picture.versions.filter(({ id }) => !kept.has(id))) await list.drop(version);
  const loose: string[] = [], before = new Set(last?.loose);
  for (const [space, pieces] of needed) loose.push(...await new ContentStore(space, storage).sweep(pieces, before));
  return { at: new Date(now).toISOString(), loose };
}
