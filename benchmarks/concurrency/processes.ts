import { execFile } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { promisify } from 'node:util';

const run = promisify(execFile);
export interface Row { pid: number; parent: number; privateBytes: number; handles: number }

async function windows(): Promise<Row[]> {
  // One query of process objects. The performance counters that benchmarks/memory reads take up to 40 s on a busy computer.
  const script = 'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,PrivatePageCount,HandleCount | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.PrivatePageCount) $($_.HandleCount)" }';
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-Command', script], { maxBuffer: 16 * 1024 * 1024, windowsHide: true, timeout: 60_000 });
  return stdout.split(/\r?\n/).filter(Boolean).map(line => line.split(' ').map(Number)).map(([pid, parent, privateBytes, handles]) => ({ pid, parent, privateBytes, handles }));
}

/** Follow only measured parents. A process that exits or cannot be read cuts off its branch, as before. */
function family<T extends Pick<Row, 'pid' | 'parent'>>(root: number, entries: T[], sample: (entry: T) => Row | undefined): Row[] {
  const first = entries.find(entry => entry.pid === root);
  if (!first) return [];
  const children = new Map<number, T[]>();
  for (const entry of entries) {
    const siblings = children.get(entry.parent);
    if (siblings) siblings.push(entry);
    else children.set(entry.parent, [entry]);
  }
  const pending = [first], found = new Map<number, Row>();
  for (const entry of pending) {
    if (found.has(entry.pid)) continue;
    const row = sample(entry);
    if (!row) continue;
    found.set(entry.pid, row);
    for (const child of children.get(entry.pid) ?? []) pending.push(child);
  }
  // Keep the order of the OS listing, even if a child came before its parent.
  return entries.flatMap(({ pid }) => found.get(pid) ?? []);
}

function linux(root: number): Row[] {
  const names = readdirSync('/proc');
  if (!names.includes(String(root))) return [];
  // stat names the parent cheaply. Reading smaps_rollup walks the process's memory mappings.
  const entries = names.filter(name => /^\d+$/.test(name)).flatMap(name => {
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
      // A process name can contain spaces or parentheses. The next fields are state (one letter) and ppid.
      return [{ pid: Number(name), parent: Number.parseInt(stat.slice(stat.lastIndexOf(')') + 4), 10) }];
    } catch { return []; }
  });
  return family(root, entries, entry => {
    try {
      const rollup = readFileSync(`/proc/${entry.pid}/smaps_rollup`, 'utf8');
      const dirty = Number(/^Private_Dirty:\s+(\d+)/m.exec(rollup)?.[1] ?? 0);
      const clean = Number(/^Private_Clean:\s+(\d+)/m.exec(rollup)?.[1] ?? 0);
      return { ...entry, privateBytes: (dirty + clean) * 1024, handles: readdirSync(`/proc/${entry.pid}/fd`).length };
    } catch { return undefined; }
  });
}

/** `root` and everything it started: private memory, handles (file descriptors on Linux) and the number of processes. macOS has neither in one place. */
export async function processTree(root: number): Promise<{ processes: number; privateMb: number; handles: number; pids: number[] } | undefined> {
  const own = process.platform === 'win32' ? family(root, await windows(), row => row) : process.platform === 'linux' ? linux(root) : [];
  if (!own.length) return undefined;
  return { processes: own.length, privateMb: Math.round(own.reduce((sum, row) => sum + row.privateBytes, 0) / 1024 ** 2), handles: own.reduce((sum, row) => sum + row.handles, 0), pids: own.map(row => row.pid) };
}
