import { windowsAdapters } from './routes.js';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { askTool, programOf, runTool, type AskTool, type HostPlatform, type ProcessAnswer, type RunTool } from './HostPlatform.js';

/**
 * The same question, in the same form, as cli/src/waymark_browser/windows_process.py: Win32_Process names the start of
 * every process, also of those of other accounts, which Get-Process refuses. One line without double quotes, which is
 * how it survives the command line; base64, because a path would come back in the console's code page.
 */
const QUERY = (pid: number) => [
  `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}' -ErrorAction Stop`,
  'if (-not $p) { exit 3 }',
  "$started = if ($p.CreationDate) { $p.CreationDate.ToUniversalTime().ToString('o') } else { $null }",
  '$facts = @{ image = $p.Name; command = $p.CommandLine; started = $started }',
  '[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -Compress $facts)))'
].join('; ');

export function parseWindowsProcess(output: string): Exclude<ProcessAnswer, 'gone'> {
  try {
    const facts = JSON.parse(Buffer.from(output.trim(), 'base64').toString('utf8')) as { image?: string | null; command?: string | null; started?: string | null };
    const startedAt = Date.parse(facts.started ?? '');
    const command = programOf(facts.command) ?? (facts.image || undefined);
    return { startToken: '', ...(Number.isFinite(startedAt) ? { startedAt } : {}), ...(command ? { command } : {}) };
  } catch { return undefined; }
}

/** Kernel-Power in the System log: 42 going to sleep, 107 back from it, 506 and 507 the same for Modern Standby. */
const SLEEPING = new Set([42, 506]);
const POWER_QUERY = "*[System[Provider[@Name='Microsoft-Windows-Kernel-Power'] and (EventID=42 or EventID=107 or EventID=506 or EventID=507)]]";
/** The entry is written a few seconds before the programs of the computer stand still. */
const ENTRY_MS = 15_000;

/** `latest` is the newest of those entries as XML, or nothing. Asleep without a later entry means that it has just come back. */
export function parsePowerEvent(latest: string, at: number): boolean | undefined {
  if (!latest.trim()) return false;
  const id = Number(/<EventID[^>]*>(\d+)</.exec(latest)?.[1]), time = Date.parse(/SystemTime=['"]([^'"]+)['"]/.exec(latest)?.[1] ?? '');
  if (!id || !Number.isFinite(time)) return undefined;
  return SLEEPING.has(id) || time > at - ENTRY_MS;
}

export function win32Platform(run: RunTool = runTool, ask: AskTool = askTool): HostPlatform {
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return {
    id: 'win32', startSpreadMs: 1, primaryModifier: 'Control', processStartToken: () => '', hasEnded: () => false,
    uptimeMs: () => performance.now(), // QueryPerformanceCounter, which counts sleep
    sleepMark: () => ({ at: Date.now() }),
    adapters: () => windowsAdapters(ask, powershell),
    async sleptSince({ at }) {
      try { return parsePowerEvent(await ask('wevtutil.exe', ['qe', 'System', `/q:${POWER_QUERY}`, '/c:1', '/rd:true', '/f:xml']), at); }
      catch { return undefined; }
    },
    describeProcess(pid) {
      try { return parseWindowsProcess(run(powershell, ['-NoProfile', '-NonInteractive', '-Command', QUERY(pid)])); }
      catch (error) { return (error as { status?: number | null }).status === 3 ? 'gone' : undefined; }
    },
    async killProcessTree(pid) { await promisify(execFile)('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 8000 }); }
  };
}
