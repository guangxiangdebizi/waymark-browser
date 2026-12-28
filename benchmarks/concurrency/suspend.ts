import { spawnSync } from 'node:child_process';

/** Stops processes where they are and lets them go on, as sleep does to all of them. The clock runs on meanwhile. The network and the screen are not part of it. */
export function setSuspended(pids: readonly number[], suspended: boolean): void {
  if (process.platform !== 'win32') { for (const pid of pids) try { process.kill(pid, suspended ? 'SIGSTOP' : 'SIGCONT'); } catch { /* gone */ } return; }
  const name = suspended ? 'NtSuspendProcess' : 'NtResumeProcess';
  const script = `Add-Type -Namespace Bench -Name Nt -MemberDefinition '[DllImport("ntdll.dll")] public static extern int ${name}(System.IntPtr handle);'; foreach ($id in ${pids.map(Number).join(',')}) { try { [void][Bench.Nt]::${name}((Get-Process -Id $id -ErrorAction Stop).Handle) } catch {} }`;
  const done = spawnSync('powershell.exe', ['-NoProfile', '-Command', script], { windowsHide: true, encoding: 'utf8', timeout: 60_000 });
  if (done.status !== 0) throw new Error(`could not ${suspended ? 'stop' : 'continue'} the processes: ${done.stderr.slice(0, 200)}`);
}
