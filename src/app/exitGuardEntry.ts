import { setTimeout as sleep } from 'node:timers/promises';
import { host } from '../core/platform/index.js';
import { isLockHolderAlive } from '../core/userDataLock.js';

/** Looks on while a Waymark that has closed its data ends, and ends it when it does not: <pid> <when it took its lock> <ms> (exitGuard.ts). */
const [pid, startedAt, within] = [Number(process.argv[2]), process.argv[3]!, Number(process.argv[4])], STEP_MS = 250;
/** One that has ended keeps its number until its parent has asked how (#336). */
const runs = () => { try { process.kill(pid, 0); return !host.hasEnded(pid); } catch { return false; } };

// Steps are counted, not the clock: a computer that slept in between gives the process its full time all the same.
let waited = 0;
for (; runs() && waited < within; waited += STEP_MS) await sleep(STEP_MS);
// The number may have been given out again in the meantime.
if (runs() && isLockHolderAlive({ pid, processStartTime: '', startedAt })) {
  process.kill(pid, 'SIGKILL');
  console.error(`Waymark (PID ${pid}) had closed its data and did not end within ${Math.round(within / 1000)} s, so it was ended.`);
}
