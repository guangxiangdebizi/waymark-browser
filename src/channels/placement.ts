import type { ChannelAct, ChannelManifest, ChannelNeed, ChannelState, ChannelTarget, InputUnit, Objection, PassedOver, PlacedBy, Placement } from '../core/channel.js';

/**
 * Which channel serves a call (#201). It knows no channel by name: it compares what the call is about and needs with
 * what each channel says of itself, asks whether it can be used now, and gives a reason for each one it passes over.
 * Pure functions, so that every decision can be repeated from the ledger.
 */
export interface ChannelRequest {
  target: ChannelTarget;
  need: ChannelNeed;
  /** The channel the call named. No other one is taken in its place. */
  channel?: string;
}

type Verdict = { how?: ChannelAct } | { reason: Objection; detail: string };
const list = (items: readonly string[]) => items.join(', ') || 'nothing';

/** Whether a channel can do this at all, whatever its state. */
export function verdictOf({ target, need }: ChannelRequest, manifest: ChannelManifest): Verdict {
  if (!manifest.targets.includes(target.kind)) return { reason: 'TARGET_NOT_SERVED', detail: `serves ${list(manifest.targets)}, not ${target.kind}` };
  if (need.see && !need.see.some(sight => manifest.perceive.includes(sight))) return { reason: 'NEED_NOT_SERVED', detail: `sees ${list(manifest.perceive)}, not ${need.see.join(' or ')}` };
  let ways = need.act?.filter(act => manifest.act.includes(act));
  if (ways && !ways.length) return { reason: 'NEED_NOT_SERVED', detail: `acts by ${list(manifest.act)}, not by ${need.act!.join(' or ')}` };
  // A control in a page that is told what to do from outside gives the page a click with no press before it, which no
  // hand does. Whoever has no part in the document may only point and type there (#207).
  if (ways && target.kind === 'page' && !manifest.perceive.includes('dom')) {
    ways = ways.filter(act => act !== 'element');
    if (!ways.length) return { reason: 'WEB_CONTENT_BY_ACCESSIBILITY', detail: 'would tell a control of a page what to do without pressing it, and the page would see a click with no press' };
  }
  if (need.background && manifest.background !== 'yes') {
    ways = manifest.background === 'element-only' ? ways?.filter(act => act === 'element') : [];
    if (ways && !ways.length) return { reason: 'FOREGROUND_NEEDED', detail: 'would have to bring the window to the front' };
  }
  if (need.dryRun && !manifest.dryRun) return { reason: 'DRY_RUN_UNSUPPORTED', detail: 'cannot say what an action would do without doing it' };
  return ways ? { how: ways[0] } : {};
}

const UNITS: readonly InputUnit[] = ['tab', 'window', 'desktop-session', 'device'];
/** Lower is better: leaves the window in front alone, keeps less busy for others, sends nothing off the machine. */
function costOf(manifest: ChannelManifest, how: ChannelAct | undefined): number[] {
  const quiet = manifest.background === 'yes' || manifest.background === 'element-only' && (how === undefined || how === 'element');
  return [quiet ? 0 : 1, UNITS.indexOf(manifest.inputUnit), manifest.dataEgress === 'local-only' ? 0 : 1];
}
const compare = (a: number[], b: number[]) => a.reduce((order, value, at) => order || value - b[at], 0);

/** `stateOf` is asked only about channels that could do it. In a tie the channel that was registered first wins. */
export function place(request: ChannelRequest, manifests: readonly ChannelManifest[], stateOf: (id: string) => ChannelState): Placement {
  const { channel: named, target } = request, passed: PassedOver[] = [];
  const asked = named === undefined ? manifests : manifests.filter(({ id }) => id === named);
  if (!asked.length) return { ok: false, reason: 'CHANNEL_UNKNOWN', detail: named === undefined ? 'no channel is registered' : `there is no channel ${named}; there is ${list(manifests.map(({ id }) => id))}`, passed };
  const able: Array<{ manifest: ChannelManifest; how?: ChannelAct }> = [];
  for (const manifest of asked) {
    const verdict = verdictOf(request, manifest);
    if ('reason' in verdict) { passed.push({ channel: manifest.id, ...verdict }); continue; }
    const state = stateOf(manifest.id);
    if (state.ok) able.push({ manifest, how: verdict.how });
    else passed.push({ channel: manifest.id, reason: 'CHANNEL_UNAVAILABLE', code: state.code, detail: state.reason });
  }
  if (!able.length) return { ok: false, ...nearest(passed), passed };
  const [first] = [...able].sort((a, b) => compare(costOf(a.manifest, a.how), costOf(b.manifest, b.how)));
  const by: PlacedBy = named !== undefined ? 'named' : manifests.filter(({ targets }) => targets.includes(target.kind)).length === 1 ? 'only' : 'best';
  return { ok: true, channel: first.manifest.id, by, ...(first.how ? { how: first.how } : {}), passed };
}

const ORDER: readonly Objection[] = ['TARGET_NOT_SERVED', 'NEED_NOT_SERVED', 'WEB_CONTENT_BY_ACCESSIBILITY', 'FOREGROUND_NEEDED', 'DRY_RUN_UNSUPPORTED', 'CHANNEL_UNAVAILABLE'];
/** The refusal speaks of the channel that came closest: what it lacks is what can be changed. */
function nearest(passed: readonly PassedOver[]): { reason: Objection; code?: string; detail: string } {
  const { channel, reason, code, detail } = [...passed].sort((a, b) => ORDER.indexOf(b.reason) - ORDER.indexOf(a.reason))[0];
  return { reason, ...(code ? { code } : {}), detail: `${channel} ${reason === 'CHANNEL_UNAVAILABLE' ? 'cannot be used now: ' : ''}${detail}` };
}
