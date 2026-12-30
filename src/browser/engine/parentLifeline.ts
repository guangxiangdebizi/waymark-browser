import { spawn, type ChildProcess } from 'node:child_process';
import type { Socket } from 'node:net';

export type StopWatching = () => Promise<void>;

/**
 * A browser Waymark starts dies with the Waymark process that owns it (#61), even when that process is killed without a
 * chance to clean up: otherwise the orphan keeps its --user-data-dir locked and the next launch on that folder exits
 * with RESULT_CODE_PROFILE_IN_USE (21).
 *
 * POSIX: one `sh` watcher per browser holds a pipe from this process; end of file (this process died) kills the
 * browser's process group. Windows: one reaper per Waymark process holds a pipe and the PIDs this process owns ("+pid",
 * "-pid" lines); end of file kills each of those process trees. The returned function stops watching (the browser was
 * stopped on purpose). Who ends right after it waits for its promise: on Windows a pipe is written in the background, and
 * a line that was still on its way is lost with this process, so the browser would be killed after all (#142).
 */
export function attachParentLifeline(proc: Pick<ChildProcess, 'pid' | 'once'>): StopWatching {
  if (!proc.pid) return async () => undefined;
  const stop = guardProcess(proc.pid);
  proc.once('exit', () => void stop());
  return stop;
}

/** The same for a browser that another process started and this one took over (#142). */
export function guardProcess(pid: number): StopWatching {
  if (process.platform === 'win32') return windowsReaper().watch(pid);
  const watcher = spawn('/bin/sh', ['-c', `cat >/dev/null; kill -KILL -${pid} 2>/dev/null`], { stdio: ['pipe', 'ignore', 'ignore'], detached: true });
  watcher.unref();
  (watcher.stdin as unknown as { unref?: () => void })?.unref?.();
  watcher.stdin?.on('error', () => undefined);
  return async () => {
    try { watcher.kill('SIGKILL'); } catch { /* exited */ }
    try { watcher.stdin?.destroy(); } catch { /* closed */ }
  };
}

const REAPER = [
  "const ids=new Set();let buf='';process.stdin.setEncoding('utf8');",
  "process.stdin.on('data',d=>{buf+=d;let i;while((i=buf.indexOf('\\n'))>=0){const l=buf.slice(0,i).trim();buf=buf.slice(i+1);",
  "if(/^[+-]\\d+$/.test(l)){if(l[0]==='+')ids.add(l.slice(1));else ids.delete(l.slice(1));}}});",
  "process.stdin.on('end',()=>{for(const id of ids){try{require('child_process').execFileSync('taskkill.exe',['/PID',id,'/T','/F'],{windowsHide:true,timeout:8000})}catch{}}process.exit(0)});"
].join('');

/**
 * Starts the reaper and ends, so that the reaper lies below nobody. Whoever ends a Waymark with every process below it
 * (`taskkill /T`, the task manager) would end a reaper there as well, and a browser that was taken over from another
 * Waymark is not below this one: it would stay (#496). The pipe is no stdin, which Node closes when a child has ended.
 */
const STARTER = "require('child_process').spawn(process.execPath,['-e',process.argv[1]],{stdio:[3,'ignore','ignore'],detached:true,windowsHide:true}).unref()";

interface Reaper { watch(pid: number): StopWatching }
let reaper: (Reaper & { alive(): boolean }) | undefined;

function windowsReaper(): Reaper {
  if (reaper?.alive()) return reaper;
  // Electron's own binary runs the script as Node (ELECTRON_RUN_AS_NODE), as shard workers already do.
  const child = spawn(process.execPath, ['-e', STARTER, REAPER], {
    stdio: ['ignore', 'ignore', 'ignore', 'pipe'], detached: true, windowsHide: true,
    env: { ...process.env, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) }
  });
  child.unref();
  const pipe = child.stdio[3] as Socket | undefined;
  pipe?.unref();
  let open = true;
  const closed = () => { open = false; };
  child.once('error', closed);
  child.once('exit', code => { if (code) closed(); });
  // It ends when nobody reads any more.
  pipe?.on('error', closed).once('close', closed);
  // Resolves when the line is in the pipe, or when nobody reads it any more.
  const send = (line: string) => new Promise<void>(resolve => { if (open && pipe) pipe.write(line + '\n', () => resolve()); else resolve(); });
  reaper = {
    alive: () => open,
    watch(pid) {
      void send('+' + pid);
      return () => send('-' + pid);
    }
  };
  return reaper;
}
