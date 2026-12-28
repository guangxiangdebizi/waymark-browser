import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { host, type HostPlatform } from '../../../platform.js';

/** Which process has this number now, as text that outlives it: its exact start, or its start in ms. Undefined: none, or the system does not say. */
export function processMark(pid: number, platform: HostPlatform = host): string | undefined {
  const token = platform.processStartToken(pid);
  if (token) return `t${token}`;
  const facts = platform.describeProcess(pid);
  return typeof facts === 'object' && facts.startedAt !== undefined ? `m${facts.startedAt}` : undefined;
}

/** Whether a process number still means the process it meant when `mark` was taken. Unknown counts as no: nothing is taken over on a guess. */
export function sameProcess(pid: number, mark: string, platform: HostPlatform = host): boolean {
  // One that has ended can still be looked up: on Linux until its parent collects it, on Windows until its files are free (#214).
  const now = platform === host && !processRuns(pid) ? undefined : processMark(pid, platform);
  if (!now || now[0] !== mark[0]) return false;
  return now[0] === 't' ? now === mark : Math.abs(Number(now.slice(1)) - Number(mark.slice(1))) <= platform.startSpreadMs;
}

/** A process that ended but was not collected by its parent still answers a signal on Linux. */
function ended(pid: number): boolean {
  if (process.platform !== 'linux') return false;
  try { const stat = readFileSync(`/proc/${pid}/stat`, 'utf8'); return /^[ZX]/.test(stat.slice(stat.lastIndexOf(')') + 2)); } catch { return true; }
}

export function processRuns(pid: number): boolean {
  try { process.kill(pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EPERM') return false; }
  return !ended(pid);
}

export async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  for (const until = Date.now() + timeoutMs; Date.now() < until; await sleep(50)) if (!processRuns(pid)) return true;
  return !processRuns(pid);
}
