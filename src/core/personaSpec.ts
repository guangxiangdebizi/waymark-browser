import { createHash } from 'node:crypto';
import { release as osRelease } from 'node:os';

/** Supported host/persona operating system families (L0 pure spec, issue #97). */
export type HostOsFamily = 'windows' | 'macos' | 'linux';
export type PersonaOsName = 'Windows' | 'macOS' | 'Linux' | 'Android';
export type PersonaPlatform = 'Win32' | 'MacIntel' | 'Linux x86_64' | 'Linux aarch64' | 'Linux armv81';
/** Empty: Chrome for Android names no architecture. */
export type PersonaArch = 'x86' | 'arm' | '';
export type EngineBrandFamily = 'chrome' | 'edge' | 'chromium' | 'electron' | 'firefox' | 'camoufox';

/** navigator.deviceMemory values of Chrome. It stopped at 8 for years; Chrome 159 answers 16 on a 16 GB machine (measured 2026-12-22, #144). */
export const CHROME_DEVICE_MEMORY_BUCKETS = [0.25, 0.5, 1, 2, 4, 8, 16, 32] as const;
export type ChromeDeviceMemoryBucket = typeof CHROME_DEVICE_MEMORY_BUCKETS[number];
/** The highest value a persona made before #97 is brought down to. */
export const CHROME_MAX_DEVICE_MEMORY = 8;

/** What Chrome answers for navigator.deviceMemory on a machine with this much memory: the nearest power of two, 2 to 32 GB. */
export function chromeDeviceMemory(totalBytes: number): number {
  return Math.min(32, Math.max(2, 2 ** Math.round(Math.log2(totalBytes / 2 ** 30))));
}

export function isChromeDeviceMemoryBucket(value: unknown): value is ChromeDeviceMemoryBucket {
  return typeof value === 'number' && (CHROME_DEVICE_MEMORY_BUCKETS as readonly number[]).includes(value);
}

/** Map a NodeJS platform string to its canonical OS family. */
export function hostOsFamily(platform: NodeJS.Platform = process.platform): HostOsFamily {
  if (platform === 'win32') return 'windows';
  if (platform === 'darwin') return 'macos';
  return 'linux';
}

/** Map a persona OS name or family string to its canonical HostOsFamily. */
export function personaOsToFamily(os: string): HostOsFamily {
  const norm = os.trim().toLowerCase();
  if (norm === 'windows' || norm === 'win32' || norm === 'win') return 'windows';
  if (norm === 'macos' || norm === 'darwin' || norm === 'mac' || norm === 'osx') return 'macos';
  return 'linux';
}

/** Whether the Windows host runs Windows 11 (NT 10.0 build >= 22000). */
export function isWindows11Host(platform: NodeJS.Platform = process.platform, release: string = osRelease()): boolean {
  if (platform !== 'win32') return false;
  const parts = release.split('.').map(part => Number.parseInt(part, 10));
  if (parts.length >= 3 && Number.isFinite(parts[0]) && Number.isFinite(parts[2])) {
    return parts[0] > 10 || (parts[0] === 10 && parts[2] >= 22000);
  }
  return false;
}

/** Minimal hardware tuple fields needed to compute a deduplication signature. */
export interface HardwareSignatureInput {
  os: string;
  architecture: string;
  webgl: { unmaskedRenderer: string };
  screen: { width: number; height: number; dpr: number };
  hardwareConcurrency: number;
  deviceMemory: number;
}

/**
 * Normalized 6-tuple hardware signature hash for sampling without replacement (#97):
 * (osFamily, architecture, unmaskedRenderer, screenWxH@dpr, hardwareConcurrency, deviceMemory).
 */
export function hardwareSignature(persona: HardwareSignatureInput): string {
  const tuple = [
    personaOsToFamily(persona.os),
    persona.architecture.trim().toLowerCase(),
    persona.webgl.unmaskedRenderer.trim().toLowerCase(),
    `${persona.screen.width}x${persona.screen.height}@${persona.screen.dpr}`,
    String(persona.hardwareConcurrency),
    String(persona.deviceMemory)
  ].join('|');
  return createHash('sha256').update(tuple).digest('hex').slice(0, 24);
}

export type PersonaValidationCode =
  | 'CROSS_OS_DISALLOWED'
  | 'INVALID_OS_COHERENCE'
  | 'INVALID_DEVICE_MEMORY'
  | 'INVALID_ENGINE_BRAND'
  | 'INVALID_SCREEN_BOUNDS'
  | 'INVALID_GEO_CLOSURE'
  | 'INVALID_HARDWARE_BOUNDS';

export interface PersonaValidationIssue {
  code: PersonaValidationCode;
  field: string;
  message: string;
  actual?: unknown;
  expected?: unknown;
}

export interface PersonaValidationResult {
  ok: boolean;
  errors: string[];
  issues: PersonaValidationIssue[];
}

export type ProbeCheckStatus = 'pass' | 'fail' | 'not_verified' | 'warning';

export interface ProbeCheck {
  id: string;
  status: ProbeCheckStatus;
  detail: string;
  actual?: unknown;
  expected?: unknown;
}

export interface LiveProbeReport {
  profile: string;
  engine: string;
  mode: 'live-browser-probe';
  probedAt: string;
  checks: ProbeCheck[];
  summary: {
    total: number;
    pass: number;
    fail: number;
    notVerified: number;
    warnings?: number;
    ok: boolean;
  };
  notVerified: Array<{ id: string; reason: string }>;
  notVerifiedReasons: Record<string, string>;
}
