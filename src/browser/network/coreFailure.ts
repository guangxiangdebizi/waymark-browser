import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

/**
 * Why the managed proxy core is not running (issues #52, #56), as a sanitized record: a stage, a cause and the OS
 * code, never a path, a URL, a launch argument or an error message (those can carry subscription tokens or user names).
 *
 * - install: no verified archive could be obtained (`origins` lists each origin's outcome, e.g. `source-1:transport`).
 * - verify: an operator-approved binary is missing or no longer matches its pin.
 * - spawn: the OS refused to start the process (Node's `error` event, or a synchronous spawn throw).
 * - exit: the process started and ended before its controller answered.
 * - ready: the process kept running but its controller never answered in time.
 * - nodes: no subscription node is available yet.
 */
export type CoreStage = 'install' | 'verify' | 'spawn' | 'exit' | 'ready' | 'nodes' | 'reconcile';
export type CoreCause = 'policy' | 'denied' | 'missing' | 'transport' | 'integrity' | 'size' | 'archive' | 'deadline' |
  'unsupported' | 'exited' | 'timeout' | 'unavailable' | 'unknown';
export interface CoreFailure {
  stage: CoreStage;
  cause: CoreCause;
  /** An OS error code such as EPERM or UNKNOWN, or a Windows NTSTATUS exit such as 0xC0000428. */
  code?: string;
  exitCode?: number;
  signal?: string;
  /** What shows that an OS policy blocked the core: its exit status, or a matching Code Integrity event. */
  evidence?: 'exit-status' | 'event-log';
  origins?: string;
  /** Retrying soon cannot help (policy, missing file, pin mismatch): the pool backs off until remediation. */
  permanent: boolean;
  hint?: string;
}

export class CoreError extends Error {
  constructor(readonly failure: CoreFailure) {
    super(`Managed proxy core ${failure.stage} failed: ${failure.cause}${failure.code ? ` (${failure.code})` : ''}`);
    this.name = 'CoreError';
  }
}

const HINTS: Partial<Record<CoreCause, string>> = {
  policy: 'An OS code-integrity policy blocked the core. See docs/managed-pool.md#windows-code-integrity; Waymark does not bypass it.',
  denied: 'The OS denied starting the core. See docs/managed-pool.md#windows-code-integrity.',
  integrity: 'Bytes did not match the pinned SHA-256. See docs/managed-pool.md#core-sources.',
  transport: 'No origin delivered the archive. See docs/managed-pool.md#core-sources for an alternate or offline source.',
  deadline: 'The download deadline passed. See docs/managed-pool.md#core-sources.',
  missing: 'The core file is missing. See docs/managed-pool.md#core-sources.'
};
export const failure = (value: Omit<CoreFailure, 'hint'>): CoreFailure => ({ ...value, ...(HINTS[value.cause] ? { hint: HINTS[value.cause] } : {}) });

/** Windows NTSTATUS exit codes a process gets when Code Integrity / App Control refuses an image it loads. */
const POLICY_STATUS = new Set([
  0xC0000428, // STATUS_INVALID_IMAGE_HASH
  0xC0000361, 0xC0000362, 0xC0000363, 0xC0000364, // STATUS_ACCESS_DISABLED_BY_POLICY_{DEFAULT,PATH,PUBLISHER,OTHER}
  0xC0000603 // STATUS_IMAGE_CERT_REVOKED
]);
const osCode = (value: unknown) => typeof value === 'string' && /^[A-Z][A-Z0-9_]{1,31}$/.test(value) ? value : undefined;
const statusHex = (code: number) => `0x${(code >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;

/** Whether the OS recorded a code-integrity block of `binary` since `since` (ms epoch). Read only; never throws. */
export type PolicyProbe = (binary: string, since: number) => Promise<boolean>;

/**
 * Event 3033 (image did not meet the signing level) and 3077 (App Control enforced block) in the Code Integrity log
 * name the blocked image and the process by device path, so the drive-less tail of the binary's path identifies it.
 */
export const codeIntegrityProbe: PolicyProbe = async (binary, since) => {
  if (process.platform !== 'win32') return false;
  const window = Math.max(1000, Math.min(600_000, Date.now() - since + 2000));
  const query = `*[System[(EventID=3033 or EventID=3077) and TimeCreated[timediff(@SystemTime) <= ${window}]]]`;
  try {
    const { stdout } = await exec('wevtutil.exe', ['qe', 'Microsoft-Windows-CodeIntegrity/Operational', `/q:${query}`, '/c:32', '/rd:true', '/f:text'], { windowsHide: true, timeout: 5000, maxBuffer: 1 << 20 });
    const tail = binary.replace(/^[a-z]:/i, '').toLowerCase();
    return tail.length > 4 && stdout.toLowerCase().includes(tail);
  } catch { return false; }
};

/** The OS refused to start the process. */
export async function spawnFailure(error: unknown, binary: string, since: number, probe: PolicyProbe): Promise<CoreFailure> {
  const code = osCode((error as { code?: unknown } | undefined)?.code);
  if (code === 'ENOENT') return failure({ stage: 'spawn', cause: 'missing', code, permanent: true });
  if (await probe(binary, since)) return failure({ stage: 'spawn', cause: 'policy', ...(code ? { code } : {}), evidence: 'event-log', permanent: true });
  if (code === 'EPERM' || code === 'EACCES') return failure({ stage: 'spawn', cause: 'denied', code, permanent: true });
  return failure({ stage: 'spawn', cause: 'unknown', ...(code ? { code } : {}), permanent: false });
}

/** The process ended before its controller answered. */
export async function exitFailure(exitCode: number | null, signal: string | null, binary: string, since: number, probe: PolicyProbe): Promise<CoreFailure> {
  const status = exitCode !== null && process.platform === 'win32' && (exitCode >>> 0) >= 0xC0000000 ? statusHex(exitCode) : undefined;
  const base = { stage: 'exit' as const, ...(exitCode !== null ? { exitCode } : {}), ...(status ? { code: status } : {}), ...(osCode(signal) ? { signal: signal! } : {}) };
  if (exitCode !== null && POLICY_STATUS.has(exitCode >>> 0)) return failure({ ...base, cause: 'policy', code: statusHex(exitCode), evidence: 'exit-status', permanent: true });
  if (await probe(binary, since)) return failure({ ...base, cause: 'policy', evidence: 'event-log', permanent: true });
  return failure({ ...base, cause: 'exited', permanent: false });
}

/** The pool's view of any reconciliation error: a CoreError's record, or an unknown failure without its message. */
export function describeFailure(error: unknown): CoreFailure {
  return error instanceof CoreError ? error.failure : failure({ stage: 'reconcile', cause: 'unknown', permanent: false });
}

/** Ledger detail: flat strings and numbers only. */
export function failureDetail(value: CoreFailure): Record<string, string | number> {
  const detail: Record<string, string | number> = { stage: value.stage, cause: value.cause, permanent: value.permanent ? 'yes' : 'no' };
  for (const key of ['code', 'exitCode', 'signal', 'evidence', 'origins', 'hint'] as const) if (value[key] !== undefined) detail[key] = value[key]!;
  return detail;
}
