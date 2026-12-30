import { killGroup } from './posix.js';
import { macAdapters } from './routes.js';
import { askTool, noTime, programOf, runTool, type AskTool, type FrontAnswer, type HostPlatform, type ProcessAnswer, type RunTool } from './HostPlatform.js';

/** `ps -o lstart=,command=`: "Wed Dec 23 13:48:27 2026 node dist/index.js". lstart is read in UTC: a local time is ambiguous for an hour each autumn. */
export function parsePsStart(line: string): Exclude<ProcessAnswer, 'gone'> {
  const found = /^\s*(\w{3} \w{3} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4})(?:\s+(.*))?$/.exec(line.split('\n').find(text => text.trim()) ?? '');
  const startedAt = found ? Date.parse(found[1].replace(/ +/g, ' ') + ' UTC') : NaN;
  if (!found || !Number.isFinite(startedAt)) return undefined;
  const command = programOf(found[2]);
  return { startToken: '', startedAt, ...(command ? { command } : {}) };
}

/** `sysctl -n kern.waketime`: "{ sec = 1310573055, usec = 11 } Wed Jul 13 09:04:15 2011", all zero before the first sleep. */
export function parseWakeTime(text: string): number | undefined {
  const found = /sec = (\d+), usec = (\d+)/.exec(text);
  return found ? Number(found[1]) * 1000 + Math.floor(Number(found[2]) / 1000) : undefined;
}

/**
 * LaunchServices names the program in front, and the input system says how long it has had nothing to do, in nanoseconds.
 * Neither asks for a permission. The title of a window would, so it is left out.
 */
async function macFront(ask: AskTool, pids: readonly number[]): Promise<FrontAnswer> {
  try {
    const front = /ASN:\S+?(?=:?\s*$)/m.exec(await ask('/usr/bin/lsappinfo', ['front']))?.[0];
    const pid = front && Number(/"?pid"?\s*=\s*(\d+)/i.exec(await ask('/usr/bin/lsappinfo', ['info', '-only', 'pid', front]))?.[1]);
    if (!pid) return 'unsaid';
    if (!pids.includes(pid)) return 'other';
    const idle = /"HIDIdleTime"\s*=\s*(\d+)/.exec(await ask('/usr/sbin/ioreg', ['-c', 'IOHIDSystem', '-d', '4']))?.[1];
    return idle ? { pid, idleMs: Number(idle) / 1e6 } : 'unsaid';
  } catch (error) { return noTime(error) ? undefined : 'unsaid'; }
}

export function darwinPlatform(run: RunTool = runTool, ask: AskTool = askTool): HostPlatform {
  return {
    id: 'darwin', startSpreadMs: 2000, primaryModifier: 'Meta', processStartToken: () => '', hasEnded: () => false, killProcessTree: killGroup,
    uptimeMs: () => performance.now(), // libuv reads mach_continuous_time, which counts sleep
    sleepMark: () => ({ at: Date.now() }),
    adapters: () => macAdapters(ask),
    inFront: pids => macFront(ask, pids),
    async sleptSince({ at }) {
      try { const woke = parseWakeTime(await ask('/usr/sbin/sysctl', ['-n', 'kern.waketime'])); return woke === undefined ? undefined : woke > at; }
      catch { return undefined; }
    },
    describeProcess(pid) {
      try { return parsePsStart(run('/bin/ps', ['-ww', '-o', 'lstart=,command=', '-p', String(pid)], { env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' } })); }
      // ps prints nothing and exits with 1 for a number nobody has; a tool that could not run at all has no exit status.
      catch (error) { return (error as { status?: number | null }).status === 1 ? 'gone' : undefined; }
    }
  };
}
