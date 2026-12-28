import { existsSync } from 'node:fs';
import type { Page } from 'playwright-core';
import { experiment } from '../../core/experiment.js';
import { drawHabits, setPageHabits, type ProfileHabits } from '../../core/profileHabits.js';
import type { AppConfig } from '../../core/options.js';
import { resolveCadenceOptions, wordsPerMinute } from '../../capabilities/providers/typingCadence.js';
import { resolveActionTyping } from '../actions/typingResolver.js';
import { cardName } from '../../core/gpuFamilies.js';
import { personaOsToFamily, type HostOsFamily } from '../../core/personaSpec.js';
import { deviceSettingsOf } from '../../profiles.js';
import { identityDir, prepareIdentityMode, profileCrossOsOptions } from '../persona/IdentityResolver.js';
import { peekPersona, personaFile, type DevicePersona } from '../persona/PersonaCatalog.js';
import { habitSeedOf } from './ProfileLifecycle.js';

let warned = false;

/** How a profile types and points (#180). Without a store to read, none: its tabs then use the common ones. */
export function habitsOf(config: AppConfig, profile: string): ProfileHabits | undefined {
  // The runs of an experiment are one person each time (#199).
  const seed = experiment()?.seed;
  try { return drawHabits(seed ?? habitSeedOf(config, profile)); }
  catch (error) {
    if (!warned) console.warn(`[waymark] the habits of profile ${profile} could not be read, so its tabs type and point like the average: ${error instanceof Error ? error.message : error}`);
    warned = true;
    return undefined;
  }
}

/** Gives a new tab the habits of its profile, before anything moves or types in it. */
export function adoptHabits(s: { config: AppConfig; profileOf(id: number): Promise<string> }, page: Page, id: number, profile: string | undefined): void {
  if (profile) { setPageHabits(page, habitsOf(s.config, profile)); return; }
  void s.profileOf(id).then(name => setPageHabits(page, habitsOf(s.config, name))).catch(() => undefined);
}

/** What the console says about a profile in one line: the device its sites see, and how fast it types. */
export interface ProfilePerson {
  device: { phone: string } | { computer: 'host' | HostOsFamily };
  /** The graphics card they see, and whether it is this computer's own: any other takes a script that sites can find (#213). Left out until a start has settled it. */
  card?: { name: string; own: boolean };
  /** Words a minute, or that text goes in at once. Left out where a plugin types: Waymark does not know its speed. */
  typing?: number | 'at-once';
}

/** Reads and decides without writing anything but the seed of the habits. */
export function personOf(config: AppConfig, profile: string): ProfilePerson {
  const layout = deviceSettingsOf(config, profile)?.layout;
  if (layout) return { device: { phone: layout.model }, ...(layout.input === 'touch' ? { typing: 'at-once' as const } : typingOf(config, profile)) };
  if (prepareIdentityMode(config, profile, false).mode !== 'persona') return { device: { computer: 'host' }, ...typingOf(config, profile) };
  // As stored; before the first launch, the one it will draw.
  const persona = peekPersona(profile, identityDir(config, profile), { ...profileCrossOsOptions(config, profile) });
  return { device: { computer: personaOsToFamily(persona.os) }, ...cardOf(config, persona), ...typingOf(config, profile) };
}

/** Which of several cards in `device.gpu` a start takes is known only once the engine has told its own, so none is named here then. */
function cardOf(config: AppConfig, persona: DevicePersona): Pick<ProfilePerson, 'card'> {
  const chosen = deviceSettingsOf(config, persona.profile)?.gpu, basis = persona.gpu?.basis, name = cardName(persona.webgl.unmaskedRenderer);
  if (Array.isArray(chosen)) return chosen.length === 1 ? { card: { name: chosen[0].device.name, own: false } } : {};
  // The next start changes it, or draws it.
  const due = chosen === 'host' ? basis !== 'host' : chosen === 'random' && basis === 'host';
  return !name || basis === 'unsettled' || due || !existsSync(personaFile(identityDir(config, persona.profile))) ? {} : { card: { name, own: basis === 'host' } };
}

function typingOf(config: AppConfig, profile: string): Pick<ProfilePerson, 'typing'> {
  return config.capabilities?.keyboard === 'action.keyboard.human' ? { typing: Math.round(typingSpeedOf(config, profile)) } : {};
}

/** The words a minute a profile's tabs come to in running text, whatever sets them: its habits, its settings or everyone's. */
export function typingSpeedOf(config: AppConfig, profile: string): number {
  const { speed, typing } = resolveActionTyping(config, profile, 'about:blank');
  return wordsPerMinute(resolveCadenceOptions(config.browser?.typing, speed, typing, habitsOf(config, profile)));
}
