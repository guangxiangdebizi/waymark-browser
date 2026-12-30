import { windowsAdapters } from './routes.js';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { askTool, noTime, programOf, runTool, type AskTool, type FrontAnswer, type HostPlatform, type ProcessAnswer, type RunTool } from './HostPlatform.js';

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

/**
 * Whose window is in front, and the time since the last input. The names of other programs' windows are not read. A
 * PowerShell that may not define the calls, as company rules can have it, says so. `~` stands for a double quote, which
 * would not survive the command line.
 */
const FRONT_QUERY = (pids: readonly number[]) => [
  `$calls = '${[
    '[DllImport(~user32.dll~)] public static extern IntPtr GetForegroundWindow();',
    '[DllImport(~user32.dll~)] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);',
    '[DllImport(~user32.dll~, CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr window, System.Text.StringBuilder text, int length);',
    '[DllImport(~user32.dll~)] public static extern bool GetLastInputInfo([In, Out] uint[] info);'
  ].join(' ')}'.Replace([string][char]126, [string][char]34)`,
  "try { Add-Type -Namespace Waymark -Name Front -MemberDefinition $calls -ErrorAction Stop } catch { 'unsaid'; exit }",
  '$window = [Waymark.Front]::GetForegroundWindow(); $owner = [uint32]0; [void][Waymark.Front]::GetWindowThreadProcessId($window, [ref]$owner)',
  `if (@(${pids.map(Math.floor).join(',')}) -notcontains $owner) { 'other'; exit }`,
  "$info = [uint32[]](8, 0); if (-not [Waymark.Front]::GetLastInputInfo($info)) { 'unsaid'; exit }",
  // Both count milliseconds in 32 bits and begin anew every 49 days.
  '$idle = ([long][Environment]::TickCount - [long]$info[1]) -band 4294967295',
  '$text = New-Object System.Text.StringBuilder 1024; [void][Waymark.Front]::GetWindowText($window, $text, 1024)',
  '[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -Compress @{ pid = $owner; idleMs = $idle; title = $text.ToString() })))'
].join('; ');
/** It is asked before something is closed, which can wait, and mostly when memory is short, which makes it slow. */
const FRONT_MS = 15_000;

export function parseFront(output: string): FrontAnswer {
  const text = output.trim();
  if (text === 'other' || text === 'unsaid') return text;
  try {
    const { pid, idleMs, title } = JSON.parse(Buffer.from(text, 'base64').toString('utf8')) as { pid: number; idleMs: number; title?: string };
    return Number.isInteger(pid) && Number.isFinite(idleMs) ? { pid, idleMs, ...(title ? { title } : {}) } : undefined;
  } catch { return undefined; }
}

export function win32Platform(run: RunTool = runTool, ask: AskTool = askTool): HostPlatform {
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return {
    id: 'win32', startSpreadMs: 1, primaryModifier: 'Control', processStartToken: () => '', hasEnded: () => false,
    uptimeMs: () => performance.now(), // QueryPerformanceCounter, which counts sleep
    sleepMark: () => ({ at: Date.now() }),
    adapters: () => windowsAdapters(ask, powershell),
    async inFront(pids) {
      try { return parseFront(await ask(powershell, ['-NoProfile', '-NonInteractive', '-Command', FRONT_QUERY(pids)], FRONT_MS)); }
      catch (error) { return noTime(error) ? undefined : 'unsaid'; }
    },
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
