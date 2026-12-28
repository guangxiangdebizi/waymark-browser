/**
 * The network record (#196, #140): what sites received from the browser and what they answered, kept on this computer
 * only (docs/network-record.md). It is on by default, because what a refused request said cannot be read afterwards.
 */
export interface NetlogOptions {
  enabled?: boolean;
  /** Days a record is kept. */
  retentionDays?: number;
  /** All records together, in MB; the oldest go first. */
  maxMb?: number;
  /** The largest body kept of one request or one refused answer, in KB. Longer ones are cut and marked. */
  maxBodyKb?: number;
  /** Profiles that are signed in to something and whose answers may be kept all the same; an agent cannot add one. */
  keepSignedIn?: string[];
}

export const NETLOG_DEFAULTS = { enabled: true, retentionDays: 14, maxMb: 512, maxBodyKb: 256, keepSignedIn: [] as string[] };
export type NetlogSettings = typeof NETLOG_DEFAULTS;

export function netlogSettings(input: unknown): NetlogSettings {
  const given = (input && typeof input === 'object' ? input : {}) as NetlogOptions;
  const positive = (value: unknown, fallback: number) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
  return {
    enabled: given.enabled !== false,
    retentionDays: positive(given.retentionDays, NETLOG_DEFAULTS.retentionDays),
    maxMb: positive(given.maxMb, NETLOG_DEFAULTS.maxMb),
    maxBodyKb: positive(given.maxBodyKb, NETLOG_DEFAULTS.maxBodyKb),
    keepSignedIn: Array.isArray(given.keepSignedIn) ? given.keepSignedIn.filter(name => typeof name === 'string') : []
  };
}
