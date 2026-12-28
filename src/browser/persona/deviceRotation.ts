import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fromRoot } from '../../core/paths.js';
import { deviceSettingsOf, profileNames, proxyPlan } from '../../profiles.js';
import type { AppConfig } from '../../types.js';
import { GEO_ECHO_URLS, type EgressGeo } from '../network/egressGeo.js';
import { exitsOf } from '../network/exits.js';
import type { AppliedDevice } from './identityLedger.js';
import { clearSiteData, deviceDue, routeName, withDeviceShape } from './deviceSettings.js';
import { identityDir, profileCrossOsOptions, readPersonaMode } from './IdentityResolver.js';
import { peekPersona, personaFile, redrawPersona, savePersona, type DevicePersona, type ExitMark } from './PersonaCatalog.js';

/**
 * When an anonymous profile's device changes (#144, `device.change`). It changes between two runs of its browser and
 * never during one: a page cannot see a card, a screen or a core count turn into another. The exit is compared twice,
 * by its route before the browser starts and by its address once the browser has asked.
 */
export type DeviceReason = 'start' | 'exit' | 'interval';

function stored(config: AppConfig, profile: string): DevicePersona | undefined {
  const dir = identityDir(config, profile);
  if (readPersonaMode(dir)?.mode !== 'persona' || !existsSync(personaFile(dir))) return undefined;
  return peekPersona(profile, dir);
}

const rootOf = ({ browser }: AppConfig) => browser.profilesRoot ? fromRoot(browser.profilesRoot) : join(fromRoot(browser.userDataDir), 'profiles');

/** How the profile leaves now, as far as that is known without asking: its pool node, or its proxy's address. */
export function routeOf(config: AppConfig, profile: string, poolNode?: string): string | undefined {
  const plan = proxyPlan(config, profile, 'DIRECT');
  return plan.mode === 'pool' ? poolNode && `pool:${poolNode}` : plan.mode === 'fixed' ? routeName(plan.server) : plan.mode === 'pac' ? undefined : plan.mode;
}

/** Whether a new device is due, and why; reads only. */
export function dueReason(config: AppConfig, profile: string, route: string | undefined): DeviceReason | undefined {
  const device = deviceSettingsOf(config, profile);
  if (!device || device.change.on === 'never') return undefined;
  const persona = stored(config, profile);
  return persona && deviceDue(persona, device, route);
}

/** Draws the profile's next device, another one than the last. `engineDir`: the browser folder its sites stored things in; the browser is closed. */
export async function changeDevice(config: AppConfig, profile: string, engineDir: string): Promise<void> {
  const device = deviceSettingsOf(config, profile), persona = stored(config, profile);
  if (!persona) return;
  // What is known before the engine has told its card: the screen, and the cores where they are set. A device of another system has all of it.
  const look = (item: DevicePersona) => {
    const { screen, hardwareConcurrency, webgl } = withDeviceShape(item, device);
    return [screen.width, screen.height, screen.dpr, (device?.cores || !item.gpu) && hardwareConcurrency, !item.gpu && webgl.unmaskedRenderer].join();
  };
  const last = look(persona), differs = device?.layout ? undefined : (next: DevicePersona) => look(next) !== last;
  redrawPersona(persona, identityDir(config, profile), { seeded: device?.seed, profilesRoot: rootOf(config), differs, ...profileCrossOsOptions(config, profile) });
  if (!device?.keepSiteData) await clearSiteData(engineDir);
}

/** The address the browser left through, for what lasts as long as it runs. No file of a profile gets it. */
export const addressOf = (egress: EgressGeo | undefined) => egress?.international?.ip ?? egress?.domestic?.ip;

/** The exit as persona.json may know it. A line with IPv6 shows itself with the one address to one site and with the other to the next, so both are marked. */
function marksOf(config: AppConfig, egress: EgressGeo | undefined): ExitMark | undefined {
  const book = exitsOf(config), side = egress?.international ?? egress?.domestic;
  return book && side ? { ...(side.other ? book.markOf(side.other) : {}), ...book.markOf(side.ip) } : undefined;
}

/** What is known of the last exit. The address that 0.38 wrote down is marked now as it would have been then. */
function lastMarks(config: AppConfig, { exit }: DevicePersona): ExitMark | undefined {
  return exit?.seen ?? (exit?.ip ? exitsOf(config)?.markOf(exit.ip) : undefined);
}

/**
 * Whether the browser left through another address than this device did before, behind the same route (a rotating
 * gateway). Two addresses of one family are compared; where only an IPv4 and an IPv6 address are known, or the last one
 * was marked by another Waymark, nobody can say that it moved.
 */
export function exitMoved(config: AppConfig, persona: DevicePersona, egress: EgressGeo | undefined): boolean {
  if (deviceSettingsOf(config, persona.profile)?.change.on !== 'exit') return false;
  const before = lastMarks(config, persona), now = marksOf(config, egress), saltOf = (mark = '') => mark.split('-', 1)[0];
  const both = (['v4', 'v6'] as const).filter(family => before?.[family] && now?.[family] && saltOf(before[family]) === saltOf(now[family]));
  return both.length > 0 && both.every(family => before![family] !== now![family]);
}

/** What a start presents, for the ledger. The exit is named as the listing of shared exits and the pacing answers name it (#342). */
export function appliedDevice(persona: DevicePersona, start: { config?: AppConfig; route?: string; changed?: DeviceReason; egress?: EgressGeo } = {}): AppliedDevice {
  const book = start.config && addressOf(start.egress) ? exitsOf(start.config) : undefined, id = book?.idOf(book.keyOf(persona.profile, GEO_ECHO_URLS[0]));
  return {
    generation: persona.generation, gpu: persona.webgl.unmaskedRenderer, gpuBasis: persona.gpu?.basis ?? 'kept',
    screen: `${persona.screen.width}x${persona.screen.height}@${persona.screen.dpr}`, cores: persona.hardwareConcurrency, memoryGb: persona.deviceMemory,
    ...(persona.phone ? { form: persona.phone.form, model: persona.phone.model, orientation: persona.phone.orientation, input: persona.phone.input, verifiedOnHardware: false } : {}),
    seed: String(persona.seed), ...(start.changed ? { changed: start.changed } : {}),
    ...(start.route || id ? { exit: { ...(start.route ? { route: start.route } : {}), ...(id ? { id } : {}) } } : {})
  };
}

/** Notes that sites are about to see this device, and through which exit. */
export function notePresented(config: AppConfig, profile: string, route: string | undefined, egress: EgressGeo | undefined): void {
  const device = deviceSettingsOf(config, profile);
  if (!device || device.change.on === 'never') return;
  const persona = stored(config, profile);
  if (!persona) return;
  // A start that shows an IPv4 address alone takes nothing away from what is known of the IPv6 one.
  const before = lastMarks(config, persona), now = marksOf(config, egress), seen = { ...before, ...now };
  if (persona.presentedAt && !persona.exit?.ip && persona.exit?.route === route && isDeepStrictEqual(persona.exit?.seen ?? {}, seen)) return;
  savePersona({ ...persona, presentedAt: persona.presentedAt ?? new Date().toISOString(), exit: { ...(route ? { route } : {}), ...(Object.keys(seen).length ? { seen } : {}) } }, identityDir(config, profile));
}

/** Up to 0.38 persona.json held the address a device had left through (#342). Every profile that still has one gets its mark instead, also one that nobody starts any more. */
export function markExits(config: AppConfig): void {
  if (!exitsOf(config)) return;
  for (const profile of profileNames(config)) {
    try {
      const dir = identityDir(config, profile), persona = existsSync(personaFile(dir)) ? peekPersona(profile, dir) : undefined;
      if (persona?.exit?.ip) savePersona({ ...persona, exit: { ...persona.exit, seen: lastMarks(config, persona) } }, dir);
    } catch { /* a folder that cannot be written now is tried at the next start */ }
  }
}
