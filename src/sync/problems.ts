import { WaymarkError } from '../errors.js';
import type { Claim } from './claims.js';
import type { Version } from './versions.js';

/**
 * What stops a synced profile from opening (#123), said so that a person or an agent knows what happened, that nothing
 * was changed, and what to do. `reason` is what the console looks up to say it in the person's language.
 */
const time = (iso: string) => iso.replace(/:\d\d\.\d+Z$/, ' UTC').replace('T', ' ');
const how = (profile: string) => `a person can do that in the console (Accounts & proxies) or with \`waymark sync resolve ${profile}\``;

export type AskReason = 'arriving' | 'review' | 'other-system' | 'own-device' | 'proxy' | 'older-browser';

export const lockedBy = (profile: string, claim: Claim): WaymarkError => {
  const { computer, since, seen, phase } = claim;
  const what = phase === 'review' ? `was open on ${computer.name}, where its browser ended unexpectedly; what was done there since ${time(since)} has not been sent` : `is in use on ${computer.name} since ${time(since)} (last sign of life ${time(seen)})`;
  return new WaymarkError('PROFILE_SYNC_LOCKED', `Profile ${profile} ${what}. Nothing was opened here. Close it there first. If that computer cannot do so any more, open it here anyway: ${how(profile)} --open-anyway; what was done there then becomes a second version.`,
    { profile, reason: phase === 'review' ? 'review-there' : 'in-use', computer: computer.name, since, lastSeen: seen });
};

export const severalVersions = (profile: string, tips: readonly Version[]): WaymarkError => new WaymarkError('SYNC_CONFLICT',
  `Profile ${profile} has ${tips.length} versions: ${tips.map(tip => `${tip.computer.name}, ${time(tip.at)}`).join('; ')}. ${tips.length > 2 ? 'All' : 'Both'} are kept, and nothing was overwritten. Choose the one to go on with: ${how(profile)} --keep VERSION. ${tips.length > 2 ? 'The others stay' : 'The other stays'} available.`,
  { profile, reason: 'several', versions: tips.map(({ id, at, computer }) => ({ id, at, computer: computer.name })) });

const ASKS: Record<AskReason, (detail: Record<string, unknown>) => string> = {
  arriving: ({ from }) => `the newest version, from ${from ?? 'another computer'}, has not arrived here completely yet. Wait until the folder is up to date, then try again`,
  review: () => 'its browser ended unexpectedly on this computer, so its state was not sent. Choose whether to keep this computer\'s copy or go back to the last version that was sent',
  'other-system': ({ from, system }) => `its newest version comes from ${from}, a ${system} computer. Sites may notice that the device they know runs on another system. Agree once to use it here as well`,
  'own-device': ({ from }) => `it shows sites the computer it runs on, not a device of its own, so to them ${from} and this computer are two devices. Agree once to use it here as well`,
  proxy: ({ from }) => `on ${from} it goes out through a proxy of that computer, which this one does not have. Set a proxy for it here (or \`direct\`), or agree to use this computer's own connection`,
  'older-browser': ({ from, theirs, here }) => `its newest version was written by version ${theirs} of the browser on ${from}, and this computer has version ${here}, which may not read the data and drop it. Update the browser here, or agree to go on`
};
export const needsPerson = (profile: string, reason: AskReason, detail: Record<string, unknown> = {}): WaymarkError =>
  new WaymarkError('SYNC_NEEDS_PERSON', `Profile ${profile} was not opened: ${ASKS[reason](detail)}. Nothing was changed; ${how(profile)}.`, { profile, reason, ...detail });

export const offlineOpen = (profile: string, cause: WaymarkError): WaymarkError => new WaymarkError('SYNC_OFFLINE',
  `${cause.message}. Whether profile ${profile} is open on another computer, or newer there, cannot be known now, so it was not opened. It can be opened anyway: ${how(profile)} --open-anyway; if it was used elsewhere as well, that gives two versions to choose from later, and none is lost.`,
  { ...cause.data, profile, reason: 'offline' });
