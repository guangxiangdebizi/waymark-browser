import type { ConcreteEngine } from '../../core/options.js';
import type { GeoAlignment } from '../network/egressGeo.js';
import type { IdentityMode } from './IdentityResolver.js';

/**
 * Issue #15: what each profile's engine actually applied, written by the appliers after they succeed (the Electron
 * personaApplier, the chrome/edge stealth proxy, camoufox/firefox launch) and read by the profiles listing. In memory:
 * it answers "did sites see the identity in this run", which a configuration file cannot.
 */
export interface IdentityApplication {
  profile: string;
  engine: ConcreteEngine;
  mode: IdentityMode;
  reason: string;
  appliedAt: string;
  engineChrome?: string;
  geoAlignment?: GeoAlignment;
  countries?: { domestic?: string; international?: string };
  visitorId?: string;
  timezone?: string;
  /** What sites were shown (#144): the record an experiment reads. */
  device?: AppliedDevice;
  /** The address the browser left through, for the network record that is kept while it runs (docs/network-record.md). The ledger does not get it (#342). */
  exitAddress?: string;
}

export interface AppliedDevice {
  generation: number;
  gpu: string;
  gpuBasis: string;
  screen: string;
  cores: number;
  memoryGb: number;
  /** A phone (#181): its template, which was not recorded from a real one. */
  form?: string;
  model?: string;
  orientation?: string;
  input?: string;
  verifiedOnHardware?: false;
  seed?: string;
  /** Why this start drew a new device. */
  changed?: string;
  /** The exit it left through: its route, and the short name that shared exits and the pacing answers have for it. */
  exit?: { route?: string; id?: string };
}

const jumps = new Map<string, { stored: string; engine: string }>();
const latest = new Map<string, IdentityApplication>();
const listeners = new Set<(entry: IdentityApplication) => void>();

export const identityLedger = {
  record(entry: Omit<IdentityApplication, 'appliedAt'> & { appliedAt?: string }): IdentityApplication {
    const full: IdentityApplication = { ...entry, appliedAt: entry.appliedAt ?? new Date().toISOString() };
    latest.set(entry.profile, full);
    for (const listener of listeners) { try { listener(full); } catch { /* a listener never breaks an applier */ } }
    return full;
  },
  latest(profile: string): IdentityApplication | undefined { return latest.get(profile); },
  /** The browser a profile was last started in, with its version: "chrome 159.0.7321.12". */
  browserOf(profile: string): string | undefined { const at = latest.get(profile); return at && [at.engine, at.engineChrome].filter(Boolean).join(' '); },
  /** Called with every new application (the runtime records them in the ledger). */
  onRecord(listener: (entry: IdentityApplication) => void): () => void { listeners.add(listener); return () => listeners.delete(listener); },
  noteVersion(name: string, stored?: string, engine?: string) {
    if (stored && engine && Math.abs(parseInt(engine, 10) - parseInt(stored, 10)) > 1) jumps.set(name, { stored, engine });
    else jumps.delete(name);
  },
  versionJump(name: string) { return jumps.get(name); },
  forget(name: string) { latest.delete(name); jumps.delete(name); },
  clear(): void { latest.clear(); jumps.clear(); }
};
