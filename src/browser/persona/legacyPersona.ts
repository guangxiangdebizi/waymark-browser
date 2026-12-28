import { CHROME_MAX_DEVICE_MEMORY, hardwareSignature, hostOsFamily, personaOsToFamily } from '../../core/personaSpec.js';

type StoredPersona = Parameters<typeof hardwareSignature>[0] & { hardwareSignature?: string; deviceMemory: number; os: Parameters<typeof personaOsToFamily>[0]; allowCrossOs?: boolean };

/**
 * Personas stored before #97 were sampled from every OS and could claim more than 8 GiB. They carry no
 * `hardwareSignature`; every later persona does, so its absence identifies them. The strict pre-launch gate is for
 * new personas: sites already know a stored one, so it keeps its device instead of locking the profile out.
 *
 * Two fields change. `deviceMemory` becomes what Chrome reports on such a machine (capped at 8), and a persona of
 * another OS is marked `allowCrossOs`; the profiles listing shows `crossOsWarning` and `profiles --retire` replaces it.
 * Returns the same object when there is nothing to migrate.
 */
export function migrateLegacyPersona<P extends StoredPersona>(persona: P, hostPlatform?: NodeJS.Platform): P {
  if (persona.hardwareSignature) return persona;
  const deviceMemory = Math.min(persona.deviceMemory, CHROME_MAX_DEVICE_MEMORY);
  const crossOs = personaOsToFamily(persona.os) !== hostOsFamily(hostPlatform);
  return {
    ...persona,
    deviceMemory,
    ...(crossOs ? { allowCrossOs: true } : {}),
    hardwareSignature: hardwareSignature({ ...persona, deviceMemory })
  };
}
