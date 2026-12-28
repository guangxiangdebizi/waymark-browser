import type { Claim } from './claims.js';
import type { AskReason } from './problems.js';
import type { SyncedProfile } from './profile.js';
import type { Version } from './versions.js';

/** Where a synced profile stands, as one word that the console and the command line put into a sentence (#123). */
export type SyncStanding =
  /** Off, or on and nothing to do. */
  | 'synced' | 'waiting' | 'sending'
  /** Open here; open here and somewhere else as well; open somewhere else. */
  | 'open' | 'overlap' | 'in-use'
  /** Not sent yet; newer elsewhere and taken at the next start; still on its way. */
  | 'unsent' | 'newer' | 'arriving'
  /** A person has to decide. */
  | 'conflict' | 'review' | 'review-there' | 'ask'
  | 'offline' | 'problem';

export interface VersionInfo { id: string; computer: string; at: string; files: number; bytes: number; newest?: true; here?: true; chosen?: true; aside?: true }
export interface ProfileSyncStatus {
  profile: string;
  state: SyncStanding;
  /** One sentence in English. */
  text: string;
  /** A person has to do something. */
  needsPerson?: true;
  where: string;
  place: string;
  computer?: string;
  since?: string;
  /** When this computer's copy was last the same as the storage's. */
  at?: string;
  reasons?: Array<{ reason: Exclude<AskReason, 'arriving' | 'review'>; detail: Record<string, unknown> }>;
  versions?: VersionInfo[];
  message?: string;
  /** Why the storage cannot be reached, where it says so: `sign-in`, `full`. */
  cause?: string;
  /** When the storage was last asked. */
  checkedAt?: string;
}

const time = (iso: string) => iso.replace(/:\d\d\.\d+Z$/, ' UTC').replace('T', ' ');
export const infoOf = (version: Version, tips: readonly Version[], base?: string): VersionInfo => ({
  id: version.id.slice(0, 12), computer: version.computer.name, at: version.at, files: version.files, bytes: version.bytes,
  ...(tips.some(tip => tip.id === version.id) ? { newest: true as const } : {}), ...(version.id === base ? { here: true as const } : {}),
  ...(version.why === 'chosen' ? { chosen: true as const } : {}), ...(version.why === 'aside' ? { aside: true as const } : {})
});

type Found = { state: SyncStanding; computer?: string; since?: string };

function stateOf({ now, view, problem, overlap, busy }: SyncedProfile): Found {
  const blocking = view?.claims.filter(claim => (now.over?.[claim.computer.id] ?? -1) < claim.seq) ?? [];
  const other = (claims: Claim[], state: SyncStanding): Found => ({ state, computer: claims[0].computer.name, since: claims[0].since });
  if (now.open) return overlap.length ? other(overlap, 'overlap') : { state: 'open', since: now.open.since };
  if (now.review) return { state: 'review', since: now.review.since };
  if (busy) return { state: 'sending' };
  if (view?.standing.kind === 'several' || view?.standing.kind === 'apart') return { state: 'conflict' };
  if (problem?.code === 'SYNC_OFFLINE') return { state: 'offline' };
  if (problem && !['SYNC_NEEDS_PERSON', 'PROFILE_SYNC_LOCKED', 'SYNC_CONFLICT'].includes(problem.code)) return { state: 'problem' };
  const crashed = blocking.filter(claim => claim.phase === 'review');
  if (crashed.length) return other(crashed, 'review-there');
  if (blocking.length) return other(blocking, 'in-use');
  if (now.changed) return now.base ? { state: 'unsent' } : { state: 'waiting' };
  if (!view) return { state: now.base ? 'synced' : 'waiting' };
  const { standing } = view;
  if (standing.kind === 'arriving') return { state: 'arriving' };
  if (standing.kind === 'newer' || standing.kind === 'foreign') return { state: view.reasons.length ? 'ask' : 'newer', computer: standing.tip.computer.name, since: standing.tip.at };
  return { state: now.base ? 'synced' : 'waiting' };
}

const TEXTS: Record<SyncStanding, (status: Omit<ProfileSyncStatus, 'text'>) => string> = {
  synced: ({ at }) => `up to date${at ? ` (${time(at)})` : ''}`,
  waiting: () => 'the first version has not been sent yet',
  sending: () => 'is being sent',
  open: ({ since }) => `open here since ${time(since!)}; it is sent when its browser closes`,
  overlap: ({ computer, since }) => `open here and on ${computer} (since ${time(since!)}) at the same time: close one of them, or there will be two versions to choose from`,
  'in-use': ({ computer, since }) => `in use on ${computer} since ${time(since!)}`,
  unsent: () => 'what was done here has not been sent yet; it is tried again',
  newer: ({ computer, since }) => `newer on ${computer} (${time(since!)}); taken when it is opened here`,
  arriving: () => 'a newer version is on its way to this computer and not complete yet',
  conflict: () => 'two versions: choose the one to go on with',
  review: ({ since }) => `its browser ended unexpectedly (${time(since!)}): choose whether to keep this computer's copy`,
  'review-there': ({ computer, since }) => `its browser on ${computer} ended unexpectedly; what was done there since ${time(since!)} has not been sent`,
  ask: ({ computer, reasons }) => `newer on ${computer}, but something has to be agreed first (${reasons?.map(({ reason }) => reason).join(', ')})`,
  offline: ({ where }) => `${where} cannot be reached`,
  problem: ({ message }) => message ?? 'something went wrong'
};
const FOR_PEOPLE: readonly SyncStanding[] = ['conflict', 'review', 'review-there', 'ask', 'overlap'];

export function statusOf(synced: SyncedProfile, place: { id: string; where: string }): ProfileSyncStatus {
  const { now, view, problem } = synced, found = stateOf(synced), { standing } = view ?? {};
  const tips = standing && 'tips' in standing ? standing.tips : standing && 'tip' in standing ? [standing.tip] : [];
  const status: Omit<ProfileSyncStatus, 'text'> = {
    profile: synced.name, ...found, where: place.where, place: place.id, ...(FOR_PEOPLE.includes(found.state) ? { needsPerson: true as const } : {}),
    ...(now.base ? { at: now.base.at } : {}), ...(view?.reasons.length && found.state === 'ask' ? { reasons: view.reasons.map(({ reason, detail }) => ({ reason, detail })) } : {}),
    ...(view ? { versions: view.versions.slice(0, 20).map(version => infoOf(version, tips.length ? tips : view.versions.filter(({ id }) => id === now.base?.id), now.base?.id)), checkedAt: view.at } : {}),
    ...(problem && ['offline', 'problem'].includes(found.state) ? { message: problem.message, ...(problem.reason ? { cause: problem.reason } : {}) } : {})
  };
  return { ...status, text: TEXTS[found.state](status) };
}
