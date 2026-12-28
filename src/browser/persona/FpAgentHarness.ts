import type { AuditEvent } from '../../audit/AuditLog.js';
import { hardwareSignature, type PersonaValidationIssue } from '../../core/personaSpec.js';
import type { DevicePersona } from './PersonaCatalog.js';
import { validatePersona } from './PersonaValidator.js';

export const LIVE_PROBE_HINT = 'Run waymark doctor fingerprint (or GET /api/doctor/fingerprint) for live browser measurements';

const OFFLINE_NOT_VERIFIED: readonly string[] = [
  'live_browser_apis',
  'worker_parity',
  'oopif_parity',
  'ua_ch_parity',
  'canvas_idempotence',
  'rect_agreement',
  'globals_hygiene',
  'prepare_stack_trace',
  'webrtc_no_rfc1918',
  'tls_ja3_ja4',
  'http2_fingerprint',
  'ip_reputation'
];

export interface ProfileConfigConsistencyReport {
  profile: string;
  visitorId: string;
  hardwareSignature: string;
  os: DevicePersona['os'];
  valid: boolean;
  liesDetected: number;
  issues: PersonaValidationIssue[];
  errors: string[];
}

export interface AuditBehavioralSummary {
  eventsAnalyzed: number;
  pointerPaths: number;
  clicks: number;
  keystrokes: number;
  pastes: number;
  scrolls: number;
  averagePacedMs: number | null;
  teleportClicks: number;
  rawPasteLeaks: number;
  auditChecksOk: boolean;
}

export interface FpAgentBenchmarkReport {
  mode: 'offline-config-consistency';
  liveProbeHint: string;
  profilesTested: number;
  distinctVisitorIds: boolean;
  distinctHardwareSignatures: boolean;
  restartStable: boolean;
  zeroConfigInconsistencies: boolean;
  profiles: ProfileConfigConsistencyReport[];
  auditSummary: AuditBehavioralSummary;
  notVerifiedOffline: string[];
}

/** Static offline consistency check on one DevicePersona (never launches a browser, issue #98). */
export function checkProfileConfigConsistency(persona: DevicePersona): ProfileConfigConsistencyReport {
  const validation = validatePersona(persona);
  return {
    profile: persona.profile,
    visitorId: persona.visitorId,
    hardwareSignature: persona.hardwareSignature ?? hardwareSignature(persona),
    os: persona.os,
    valid: validation.ok,
    liesDetected: validation.issues.length,
    issues: validation.issues,
    errors: validation.errors
  };
}

/** Factual counters over recorded audit events: no synthetic trigonometric dimensions or hardcoded percentiles (#98). */
export function summarizeAuditBehavior(events: AuditEvent[]): AuditBehavioralSummary {
  let pointerPaths = 0;
  let clicks = 0;
  let keystrokes = 0;
  let pastes = 0;
  let pacedTotal = 0;
  let pacedEvents = 0;
  let scrolls = 0;
  let teleportClicks = 0;
  let rawPasteLeaks = 0;
  for (const event of events) {
    const input = (event.detail as { input?: Record<string, number>; pacedMs?: number } | undefined)?.input;
    if (input) {
      pointerPaths += Number(input.pointerPaths ?? 0);
      clicks += Number(input.clicks ?? 0);
      keystrokes += Number(input.keystrokes ?? 0);
      const p = Number(input.pastes ?? 0);
      pastes += p;
      if (event.action === 'type' && p > 0) rawPasteLeaks += p;
      if (Number(input.clicks ?? 0) > 0 && Number(input.pointerPaths ?? 0) === 0) teleportClicks++;
    }
    const paced = Number((event.detail as { pacedMs?: number } | undefined)?.pacedMs ?? 0);
    if (paced > 0) { pacedTotal += paced; pacedEvents++; }
    if (event.action === 'scroll' || event.action === 'idle.scroll') scrolls++;
  }
  const averagePacedMs = pacedEvents > 0 ? Math.round(pacedTotal / pacedEvents) : null;
  return {
    eventsAnalyzed: events.length,
    pointerPaths,
    clicks,
    keystrokes,
    pastes,
    scrolls,
    averagePacedMs,
    teleportClicks,
    rawPasteLeaks,
    auditChecksOk: teleportClicks === 0 && rawPasteLeaks === 0
  };
}

/**
 * Offline configuration consistency audit across profiles (#98).
 * Explicitly labelled `mode: "offline-config-consistency"`: does not open a browser or fabricate live scores.
 */
export function runFpAgentBenchmark(
  profiles: DevicePersona[],
  reloadedProfiles: DevicePersona[],
  events: AuditEvent[]
): FpAgentBenchmarkReport {
  const checkedA = profiles.map(checkProfileConfigConsistency);
  const checkedB = reloadedProfiles.map(checkProfileConfigConsistency);
  const distinctVisitorIds = new Set(checkedA.map(item => item.visitorId)).size === profiles.length;
  const distinctHardwareSignatures = new Set(checkedA.map(item => item.hardwareSignature)).size === profiles.length;
  const restartStable = checkedA.length === checkedB.length && checkedA.every((item, idx) =>
    item.visitorId === checkedB[idx].visitorId &&
    item.hardwareSignature === checkedB[idx].hardwareSignature &&
    profiles[idx].templateId === reloadedProfiles[idx].templateId &&
    profiles[idx].geo.timezone === reloadedProfiles[idx].geo.timezone
  );
  const zeroConfigInconsistencies = checkedA.every(item => item.valid);
  const auditSummary = summarizeAuditBehavior(events);
  return {
    mode: 'offline-config-consistency',
    liveProbeHint: LIVE_PROBE_HINT,
    profilesTested: profiles.length,
    distinctVisitorIds,
    distinctHardwareSignatures,
    restartStable,
    zeroConfigInconsistencies,
    profiles: checkedA,
    auditSummary,
    notVerifiedOffline: [...OFFLINE_NOT_VERIFIED]
  };
}
