import type { ProfileOptions } from '../core/options.js';
import type { Computer } from './claims.js';
import type { AskReason } from './problems.js';
import type { Version } from './versions.js';

/**
 * What a person has to agree to once before a version from another computer is used here (#123). A profile that is
 * signed in keeps its device, so each of these is about what its sites, or its data, may meet on this computer.
 */
export interface Reason { reason: Exclude<AskReason, 'arriving' | 'review'>; detail: Record<string, unknown>; key: string }
interface Here { me: Computer; browserVersion?: string; options?: ProfileOptions; agreed: string[] }

const SYSTEMS: Record<string, string> = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };
const major = (version: string | undefined): number | undefined => { const value = Number.parseInt(version ?? '', 10); return Number.isFinite(value) ? value : undefined; };

export function reasonsFor(version: Version, { me, browserVersion, options, agreed }: Here): Reason[] {
  const from = version.computer.name, reasons: Reason[] = [];
  if (version.computer.id === me.id) return [];
  if (version.computer.os !== me.os) reasons.push({ reason: 'other-system', detail: { from, system: SYSTEMS[version.computer.os] ?? version.computer.os }, key: `other-system:${version.computer.os}` });
  if (version.shows === 'host') reasons.push({ reason: 'own-device', detail: { from }, key: 'own-device' });
  // Without a proxy of its own here, its sites would suddenly see this computer's address.
  if (version.here?.includes('proxy') && options && !options.proxy) reasons.push({ reason: 'proxy', detail: { from }, key: 'proxy' });
  const theirs = major(version.browser?.version), here = major(browserVersion);
  if (theirs && here && theirs > here) reasons.push({ reason: 'older-browser', detail: { from, theirs, here }, key: `older-browser:${theirs}` });
  return reasons.filter(({ key }) => !agreed.includes(key));
}
export const agreementOf = ({ key }: Reason): string => key;
