import { runAs, SYSTEM_ACTOR } from '../../audit/Actor.js';
import { DEFAULT_PROFILE, deviceSettingsOf, identitySettings, isAnonymousProfile, profileSettings } from '../../profiles.js';
import { dueReason } from '../persona/deviceRotation.js';
import { parkProfile, whileParking } from '../hygiene/ProfileParking.js';
import { identityLedger } from '../persona/identityLedger.js';
import { canClose } from './ProfileUpdate.js';
import type { RuntimeState } from './RuntimeState.js';
import { probePageDirty } from './tabDirtyProbe.js';

/**
 * A running profile whose managed node changed leaves from another place than its Persona says (#60). The Persona's time
 * zone and languages are fixed when a browser starts, so an anonymous profile is parked while nothing in it is in use
 * and starts again with the identity of the new exit on its next use, its tabs kept. A signed-in profile keeps its
 * session: sites must not see one account change its device or place by itself, so the drift is only reported.
 */
export interface RouteChange { profile: string; from: string; to: string; region?: string }

const waiting = new WeakMap<RuntimeState, Map<string, RouteChange>>();
/** A tab the agent looked at this recently may be mid-step: it is realigned by the next navigation, not under the step. */
const SETTLED_MS = 10_000;

const pagesOf = (s: RuntimeState, profile: string) => [...s.pages].filter(([id, page]) => !page.isClosed() && (s.pageProfiles.get(id) ?? DEFAULT_PROFILE) === profile);
const running = (s: RuntimeState, profile: string) => pagesOf(s, profile).length > 0 || Boolean(s.externalEngines.contextIfOpen(profile)) || s.profileContexts.has(profile);

/** Whether the Persona follows the exit at all: a chosen country, this machine's geo and host mode do not. */
function followsExit(s: RuntimeState, profile: string): boolean {
  if (deviceSettingsOf(s.config, profile)?.change.on === 'exit' && identityLedger.latest(profile)?.mode !== 'host') return true;
  return ['auto', 'domestic', 'international'].includes(identitySettings(s.config, profile).geo) && identityLedger.latest(profile)?.mode !== 'host';
}

async function idle(s: RuntimeState, profile: string, settledMs: number): Promise<boolean> {
  if (s.updatingProfiles.has(profile) || s.openingProfiles.has(profile)) return false;
  for (const [id, page] of pagesOf(s, profile)) {
    if (s.busyPages.has(id) || Date.now() - (s.observedAt.get(id) ?? 0) < settledMs) return false;
    // Tabs in Electron's own window keep their session; only an external or server browser can be started again.
    if (s.driver && !s.externalEngines.has(page)) return false;
    try { if (!canClose(s, id)) return false; } catch { return false; }
    if (await probePageDirty(page)) return false;
  }
  return true;
}

async function realign(s: RuntimeState, change: RouteChange, settledMs: number): Promise<void> {
  const { profile } = change, list = waiting.get(s);
  if (!running(s, profile)) { list?.delete(profile); return; }
  // As Waymark itself: a check must not count as the calling agent using these tabs.
  if (!await runAs({ ...SYSTEM_ACTOR }, () => idle(s, profile, settledMs))) return;
  if (list?.get(profile) !== change) return;
  list.delete(profile);
  // Nobody asked for this, so nobody is told to come back later: who opens a page meanwhile waits, and has the new browser (#358).
  const parked = await whileParking(s, profile, async () => { const tabs = await parkProfile(s, profile); identityLedger.forget(profile); return tabs; });
  s.audit.record({ action: 'persona.realign', status: 'info', actor: SYSTEM_ACTOR, detail: { profile, from: change.from, to: change.to, parked: parked.length } });
}

/** The pool moved a profile to another node. */
export async function noteRouteChange(s: RuntimeState, change: RouteChange): Promise<void> {
  const { profile } = change;
  s.profileReport.routeChanged(profile);
  if (!running(s, profile) || !followsExit(s, profile)) return;
  if (!isAnonymousProfile(s.config, profile)) {
    // The listing measures the new exit and writes the drift to the ledger.
    await s.profileReport.list(profile).catch(() => undefined);
    return;
  }
  const list = waiting.get(s) ?? new Map<string, RouteChange>();
  waiting.set(s, list.set(profile, change));
  await realign(s, change, SETTLED_MS).catch(() => undefined);
}

/** Running profiles whose device has had its time (`device.change: "6h"`) start again like those with another exit. */
function noteOldDevices(s: RuntimeState): void {
  for (const [profile, { device }] of profileSettings(s.config).profiles) {
    if (device?.change.on !== 'interval' || waiting.get(s)?.has(profile) || !running(s, profile) || !dueReason(s.config, profile, undefined)) continue;
    const list = waiting.get(s) ?? new Map<string, RouteChange>();
    waiting.set(s, list.set(profile, { profile, from: 'device', to: 'next device' }));
  }
}

/** Before a navigation or a new tab: profiles whose route changed under a tab in use start again now if they can. */
export async function realignIdentities(s: RuntimeState): Promise<void> {
  noteOldDevices(s);
  const list = waiting.get(s);
  if (!list?.size) return;
  for (const change of [...list.values()]) await realign(s, change, 0).catch(() => undefined);
}

/** Whether a profile waits to start again with its new exit's identity. */
export function awaitsRealign(s: RuntimeState, profile: string): boolean { return Boolean(waiting.get(s)?.has(profile)); }
