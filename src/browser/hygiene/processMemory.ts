import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { freemem, totalmem } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const MB = 1024 * 1024;

/** One process as the system lists it. `bytes` is filled in for Linux only after the trees are known (PSS is costly). */
export interface ProcessRow { pid: number; ppid: number; bytes: number; startedAt?: number }
/** The process a tree starts at: a browser of one profile, an engine shard's worker, or this process. */
export interface ProcessRoot { key: string; pid: number }
export interface TreeMemory { memoryMb: number; processes: number }
export interface HostMemory { totalMb: number; availableMb: number }
/** Everything this module asks of the operating system, so decisions can be tested with an injected memory table. */
export interface MemoryReader {
  host(): Promise<HostMemory>;
  trees(roots: ProcessRoot[]): Promise<Map<string, TreeMemory>>;
}

/** Processes by the nearest root above them: a shard's browsers count for their profile, not for the shard's worker. */
export function assignTrees(rows: ProcessRow[], roots: ProcessRoot[]): Map<string, ProcessRow[]> {
  const byPid = new Map(rows.map(row => [row.pid, row]));
  const rootOf = new Map(roots.map(root => [root.pid, root.key]));
  const members = new Map<string, ProcessRow[]>(roots.filter(root => byPid.has(root.pid)).map(root => [root.key, []]));
  for (const row of rows) {
    let at: ProcessRow | undefined = row;
    const seen = new Set<number>();
    while (at && !rootOf.has(at.pid) && !seen.has(at.pid)) {
      seen.add(at.pid);
      const parent: ProcessRow | undefined = byPid.get(at.ppid);
      // A process number used again: whoever started before its "parent" is not its child.
      at = parent && at.startedAt !== undefined && parent.startedAt !== undefined && at.startedAt < parent.startedAt ? undefined : parent;
    }
    const key = at && rootOf.get(at.pid);
    if (key !== undefined) members.get(key)?.push(row);
  }
  return members;
}

const sum = (rows: ProcessRow[]): TreeMemory => ({ memoryMb: Math.round(rows.reduce((total, row) => total + row.bytes, 0) / MB), processes: rows.length });

/** `ps -axo pid=,ppid=,rss=`: three numbers a line, the last in KB. */
export function parsePs(text: string): ProcessRow[] {
  return text.split('\n').map(line => line.trim().split(/\s+/).map(Number))
    .filter(cells => cells.length === 3 && cells.every(Number.isFinite))
    .map(([pid, ppid, rss]) => ({ pid, ppid, bytes: rss * 1024 }));
}

/**
 * `pid,ppid,working set,private bytes,start ticks` lines. A working set counts the pages Chrome's processes share once
 * per process, private bytes count what was paged out: the smaller of the two is the closest to what closing one frees.
 */
export function parseWindowsProcesses(text: string): ProcessRow[] {
  return text.split(/\r?\n/).map(line => line.split(',').map(Number))
    .filter(cells => cells.length === 5 && cells.every(Number.isFinite))
    .map(([pid, ppid, workingSet, privateBytes, startedAt]) => ({ pid, ppid, bytes: Math.min(workingSet, privateBytes), startedAt }));
}

const WINDOWS_QUERY = 'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,WorkingSetSize,PrivatePageCount,CreationDate | '
  + 'ForEach-Object { "$($_.ProcessId),$($_.ParentProcessId),$($_.WorkingSetSize),$($_.PrivatePageCount),$(if ($_.CreationDate) { $_.CreationDate.Ticks } else { 0 })" }';

async function linuxRows(): Promise<ProcessRow[]> {
  const pids = (await readdir('/proc')).filter(name => /^\d+$/.test(name));
  const rows = await Promise.all(pids.map(async pid => {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => '');
    // The name in parentheses may itself hold spaces and parentheses.
    const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    return stat && Number.isFinite(ppid) ? { pid: Number(pid), ppid, bytes: 0 } : undefined;
  }));
  return rows.filter(row => row !== undefined);
}

/** Proportional set size: a page shared by n processes counts 1/n for each, so a tree's sum is what the tree uses. */
async function linuxBytes(pid: number): Promise<number> {
  const rollup = await readFile(`/proc/${pid}/smaps_rollup`, 'utf8').catch(() => '');
  const pss = /^Pss:\s+(\d+) kB/m.exec(rollup);
  if (pss) return Number(pss[1]) * 1024;
  const status = await readFile(`/proc/${pid}/status`, 'utf8').catch(() => '');
  return Number(/^VmRSS:\s+(\d+) kB/m.exec(status)?.[1] ?? 0) * 1024;
}

async function linuxTrees(roots: ProcessRoot[]): Promise<Map<string, TreeMemory>> {
  const members = assignTrees(await linuxRows(), roots);
  const trees = new Map<string, TreeMemory>();
  for (const [key, rows] of members) {
    await Promise.all(rows.map(async row => { row.bytes = await linuxBytes(row.pid); }));
    trees.set(key, sum(rows));
  }
  return trees;
}

/** The memory limit of this process's own cgroup (a container, a systemd unit). Page cache it can drop is not use. */
async function cgroupMemory(root = '/sys/fs/cgroup'): Promise<{ limit: number; used: number } | undefined> {
  const path = /^0::(.+)$/m.exec(await readFile('/proc/self/cgroup', 'utf8').catch(() => ''))?.[1];
  if (!path) return undefined;
  const read = (name: string) => readFile(join(root, path, name), 'utf8').catch(() => '');
  const limit = Number((await read('memory.max')).trim() || NaN);
  if (!Number.isFinite(limit) || limit <= 0) return undefined;
  const cache = Number(/^inactive_file (\d+)$/m.exec(await read('memory.stat'))?.[1] ?? 0);
  return { limit, used: Math.max(0, Number((await read('memory.current')).trim()) - cache) };
}

/** macOS keeps little memory "free"; inactive and purgeable pages are available too. */
export function parseVmStat(text: string): number {
  const page = Number(/page size of (\d+) bytes/.exec(text)?.[1] ?? 4096);
  const pages = (name: string) => Number(new RegExp(`^Pages ${name}:\\s+(\\d+)`, 'm').exec(text)?.[1] ?? 0);
  return (pages('free') + pages('inactive') + pages('speculative') + pages('purgeable')) * page;
}

async function hostMemory(platform: NodeJS.Platform): Promise<HostMemory> {
  let total = totalmem();
  let available = freemem(); // Linux: MemAvailable. Windows: available physical memory.
  if (platform === 'darwin') available = Math.max(available, parseVmStat((await run('vm_stat', [], { timeout: 5000 })).stdout));
  const group = platform === 'linux' ? await cgroupMemory() : undefined;
  if (group && group.limit < total) {
    total = group.limit;
    available = Math.min(available, Math.max(0, group.limit - group.used));
  }
  return { totalMb: Math.round(total / MB), availableMb: Math.round(available / MB) };
}

/** Reads the whole process table once per call, however many browsers there are. */
export function systemMemoryReader(platform: NodeJS.Platform = process.platform): MemoryReader {
  return {
    host: () => hostMemory(platform),
    async trees(roots) {
      if (!roots.length) return new Map();
      if (platform === 'linux') return await linuxTrees(roots);
      const options = { maxBuffer: 16 * MB, timeout: 15000, windowsHide: true };
      const rows = platform === 'win32'
        ? parseWindowsProcesses((await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_QUERY], options)).stdout)
        : parsePs((await run('ps', ['-axo', 'pid=,ppid=,rss='], options)).stdout);
      return new Map([...assignTrees(rows, roots)].map(([key, members]) => [key, sum(members)]));
    }
  };
}
