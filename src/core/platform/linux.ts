import { readFileSync } from 'node:fs';
import { uptime } from 'node:os';
import { killGroup } from './posix.js';
import { linuxAdapters } from './routes.js';
import { programOf, type HostPlatform } from './HostPlatform.js';

/** USER_HZ: what the kernel reports to programs, 100 on every architecture Node supports. */
const TICKS_PER_SECOND = 100;
export type ReadProc = (path: string) => string;
/** The kernel's two clocks: `boot` goes on during sleep (/proc/uptime), `awake` stands still (CLOCK_MONOTONIC, which Node's performance.now reads). */
export interface LinuxClocks { boot(): number; awake(): number }
const CLOCKS: LinuxClocks = { boot: () => uptime() * 1000, awake: () => performance.now() };
/** The boot clock is read in hundredths of a second. */
const SLEPT_MS = 1000;

/** Field 22 of /proc/<pid>/stat. Field 2, the name, may hold spaces and parentheses; what follows its last ')' is fixed. */
export const parseStartTicks = (stat: string): string => fieldsOf(stat)[19] ?? '';
const fieldsOf = (stat: string): string[] => stat.slice(stat.lastIndexOf(')') + 2).split(' ');
/** In field 9, the flags: set before a process that ends lets go of its files and connections, so whoever sees those close finds it set. */
const PF_EXITING = 0x4;
/** Field 3 is the state: Z for one that waits to be asked how it ended, X for one that is being removed. */
export function statOfEnded(stat: string): boolean {
  const fields = fieldsOf(stat);
  return 'ZXx'.includes(fields[0]) || (Number(fields[6]) & PF_EXITING) !== 0;
}

export function linuxPlatform(read: ReadProc = path => readFileSync(path, 'utf8'), clocks: LinuxClocks = CLOCKS): HostPlatform {
  const asleepMs = () => clocks.boot() - clocks.awake();
  const startToken = (pid: number) => { try { return parseStartTicks(read(`/proc/${pid}/stat`)); } catch { return ''; } };
  return {
    id: 'linux', startSpreadMs: 10, primaryModifier: 'Control', processStartToken: startToken, killProcessTree: killGroup, uptimeMs: clocks.boot,
    hasEnded(pid) { try { return statOfEnded(read(`/proc/${pid}/stat`)); } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; } },
    sleepMark: () => ({ at: Date.now(), asleepMs: asleepMs() }),
    adapters: linuxAdapters,
    // X11 and Wayland differ, and Wayland tells no program about the windows of another.
    inFront: async () => 'unsaid',
    sleptSince: async mark => mark.asleepMs === undefined ? undefined : asleepMs() - mark.asleepMs > SLEPT_MS,
    describeProcess(pid) {
      let ticks: string;
      try { ticks = parseStartTicks(read(`/proc/${pid}/stat`)); }
      catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'gone' : undefined; }
      const optional = (path: string) => { try { return read(path); } catch { return ''; } };
      const boot = Number(/^btime (\d+)$/m.exec(optional('/proc/stat'))?.[1]);
      const command = programOf(optional(`/proc/${pid}/cmdline`).split('\0').filter(Boolean));
      return { startToken: ticks, ...(boot && ticks ? { startedAt: Math.round((boot + Number(ticks) / TICKS_PER_SECOND) * 1000) } : {}), ...(command ? { command } : {}) };
    }
  };
}
