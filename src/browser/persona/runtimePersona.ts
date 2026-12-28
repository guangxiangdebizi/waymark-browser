import { join } from 'node:path';
import type { AuditLog } from '../../audit/AuditLog.js';
import { fromRoot } from '../../core/paths.js';
import { checkProfile, profileDataDir, profileNames } from '../../profiles.js';
import type { AppConfig } from '../../types.js';
import { alignPersonaGeo, loadOrCreatePersona, retireProfilePersona, summarizePersona, type DevicePersona } from './PersonaCatalog.js';
import { assertValidPersona } from './PersonaValidator.js';
import { profileCrossOsOptions, resetPersonaMode } from './IdentityResolver.js';
import { identityLedger } from './identityLedger.js';
import { SYSTEM_ACTOR } from '../../audit/Actor.js';
import { forgetSignIns } from '../cookies/engineCookies.js';
import { runFpAgentBenchmark } from './FpAgentHarness.js';

function profilesRootOf(config: AppConfig): string {
  return config.browser.profilesRoot ? fromRoot(config.browser.profilesRoot) : join(fromRoot(config.browser.userDataDir), 'profiles');
}

export function ensureProfilePersona(config: AppConfig, profile: string, regionHint?: string): DevicePersona {
  const name = checkProfile(config, profile);
  const dir = profileDataDir(config, name);
  let persona = loadOrCreatePersona(name, dir, { region: regionHint, profilesRoot: profilesRootOf(config), ...profileCrossOsOptions(config, name) });
  if (regionHint) persona = alignPersonaGeo(persona, dir, { region: regionHint, source: 'node' });
  assertValidPersona(persona);
  return persona;
}

export function rotateProfilePersona(config: AppConfig, audit: AuditLog, profile: string, regionHint?: string) {
  const name = checkProfile(config, profile);
  const dir = profileDataDir(config, name);
  const persona = retireProfilePersona(name, dir, { region: regionHint, chromeVersion: identityLedger.latest(name)?.engineChrome, profilesRoot: profilesRootOf(config), ...profileCrossOsOptions(config, name) });
  identityLedger.forget(name);
  // Its browser may run on until the next launch, and would keep the sign-ins of the old device for the new one.
  forgetSignIns(config, name);
  assertValidPersona(persona);
  // A new device identity is a deliberate change: the profile presents it from its next launch, on every engine (#15).
  const mode = resetPersonaMode(dir);
  audit.record({
    action: 'profile.retired',
    status: 'info',
    detail: { profile: name, visitorId: persona.visitorId, generation: persona.generation, templateId: persona.templateId, identityMode: mode.mode }
  });
  return { profile: name, retired: true, identityMode: mode.mode, appliesFrom: 'next-launch', persona: summarizePersona(persona) };
}

export async function benchmarkAllPersonas(config: AppConfig, audit: AuditLog) {
  const names = profileNames(config);
  const profilesRoot = profilesRootOf(config);
  const first = names.map(name => loadOrCreatePersona(name, profileDataDir(config, name), { profilesRoot, ...profileCrossOsOptions(config, name) }));
  const reloaded = names.map(name => loadOrCreatePersona(name, profileDataDir(config, name), { profilesRoot, ...profileCrossOsOptions(config, name) }));
  for (const persona of first) assertValidPersona(persona);
  const events = await audit.read();
  return runFpAgentBenchmark(first, reloaded, events);
}

/**
 * The ledger entry of each identity an engine applied (issue #15): one `persona.applied` per profile, engine and
 * identity, not one per tab.
 */
export function watchIdentityApplications(audit: AuditLog): () => void {
  const seen = new Map<string, string>();
  return identityLedger.onRecord(({ exitAddress: _address, ...entry }) => {
    const key = [entry.engine, entry.mode, entry.reason, entry.visitorId ?? '', entry.timezone ?? '', entry.engineChrome ?? '', entry.geoAlignment ?? '', JSON.stringify(entry.device ?? '')].join('|');
    if (seen.get(entry.profile) === key) return;
    seen.set(entry.profile, key);
    audit.record({ action: 'persona.applied', status: 'info', actor: SYSTEM_ACTOR, detail: { ...entry } });
  });
}
