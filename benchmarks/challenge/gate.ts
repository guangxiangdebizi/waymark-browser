import type { Share } from './metrics.js';

export interface Count { hits: number; n: number }
interface Measured { version: string; commit: string }
/** What a release may not get worse at. Every set has its own seed and its own rule. */
export interface Baseline {
  /** Pages that only ask for a one-time code and are held up as a challenge. */
  seed: string; templates: number; measured: Measured; otpMisLock: Count; otpFlowBlocked: Count;
  /** The layered set: false alarms and checks that nobody notices. */
  layers?: { set: string; measured: Measured; counts: Record<LayerCount, Count> };
  /** Right at the first try, by kind. The numbers belong to a version of the picture library. */
  solvers?: { seed: string; measured: Measured; library: string; kinds: Record<string, Count> };
}

export interface GateInput { seed: string; templates: number; otpMisLock: Share; otpFlowBlocked: Share }
const worse = (what: string, now: Count, before: Count, at: Measured) => now.hits > before.hits ? [`${what}: ${now.hits} of ${now.n}, and ${before.hits} of ${before.n} at ${at.version} (${at.commit}).`] : [];
/** Why the gate is shut, or nothing. The set is the same for the same seed, so one page more is already a change. */
export function gate(now: GateInput, baseline: Baseline): string[] {
  if (now.seed !== baseline.seed || now.templates !== baseline.templates) return [`The baseline is for seed ${baseline.seed} and ${baseline.templates} templates, and this run was with ${now.seed} and ${now.templates}. Run it with those, or write a new baseline.`];
  return [...worse('One-time-code pages taken for a challenge', now.otpMisLock, baseline.otpMisLock, baseline.measured), ...worse('One-time codes that did not reach the site', now.otpFlowBlocked, baseline.otpFlowBlocked, baseline.measured)];
}

const LAYER_COUNTS = { codeHeldUp: 'One-time-code pages held up', codeBlocked: 'One-time codes that did not reach the server', plainHeldUp: 'Other forms held up', missed: 'Checks not noticed', bothMissed: 'Checks beside a code not noticed' } as const;
export type LayerCount = keyof typeof LAYER_COUNTS;
export type LayersInput = { set: string; withheld: string } & Record<LayerCount, Count>;
export const layerCounts = (now: LayersInput) => Object.fromEntries((Object.keys(LAYER_COUNTS) as LayerCount[]).map(name => [name, { hits: now[name].hits, n: now[name].n }])) as Record<LayerCount, Count>;
/** Only for the pages that the baseline is about: another seed, fewer languages or withheld signals are another question. */
export function gateLayers(now: LayersInput, baseline: Baseline['layers']): string[] {
  if (!baseline || now.set !== baseline.set || now.withheld !== 'nothing') return [];
  return (Object.keys(LAYER_COUNTS) as LayerCount[]).flatMap(name => worse(LAYER_COUNTS[name], now[name], baseline.counts[name], baseline.measured));
}

/**
 * A sample can go either way with where the pointer lands, so one answer less is no change. It is one when the whole
 * interval of the run lies below what was measured: 26 of 30 passes beside 95%, 20 of 30 does not.
 */
export function gateSolvers(now: Record<string, { firstTry: Share }>, baseline: Baseline['solvers']): string[] {
  return Object.entries(now).flatMap(([kind, { firstTry }]) => {
    const before = baseline?.kinds[kind];
    return before && firstTry.interval && firstTry.interval[1] < before.hits / before.n ? [`${kind}, right at the first try: ${firstTry.hits} of ${firstTry.n}, and ${before.hits} of ${before.n} at ${baseline!.measured.version} (${baseline!.measured.commit}, ${baseline!.library}).`] : [];
  });
}
