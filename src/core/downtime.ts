import { readFileSync, rmSync } from 'node:fs';
import { uptime } from 'node:os';
import { join } from 'node:path';
import { atomicWriteFileSync } from './atomicWrite.js';

/** Says that this instance runs, and when it last did. Beside the browser profile, so it moves with the data. */
export const ALIVE_FILE = 'waymark-alive.json';
const EVERY_MS = 60_000;

/**
 * How the run before this one ended. `closed`: somebody closed it, or an upgrade did. `restart`: the computer went down
 * with it, asked or not. `died`: it ended by itself, while the computer went on.
 */
export interface Downtime { cause: 'closed' | 'restart' | 'died'; from: string; to: string; minutes: number }
export interface DowntimeReport extends Downtime { /** Schedules whose time came while nothing ran. */ missed: string[] }

/** Keeps the note that this instance runs, and reads the one the last run left (#221). `from` is right to a minute. */
export class Presence {
  private readonly file: string;
  private timer?: ReturnType<typeof setInterval>;

  constructor(userDataDir: string, private readonly now = Date.now, private readonly bootedAt = () => Date.now() - uptime() * 1000) {
    this.file = join(userDataDir, ALIVE_FILE);
  }

  /** Undefined at the first start of all. */
  begin(): Downtime | undefined {
    const now = this.now();
    let last: { at?: unknown; closed?: unknown } | undefined;
    try { last = JSON.parse(readFileSync(this.file, 'utf8')) as typeof last; } catch { /* none, or cut off while it was written */ }
    this.write();
    this.timer = setInterval(() => this.write(), EVERY_MS);
    this.timer.unref();
    if (typeof last?.at !== 'number' || last.at > now) return undefined;
    // A Windows that shuts down may let a program close in good order: that the computer went down is what counts.
    const cause = this.bootedAt() > last.at ? 'restart' : last.closed === true ? 'closed' : 'died';
    return { cause, from: new Date(last.at).toISOString(), to: new Date(now).toISOString(), minutes: Math.round((now - last.at) / 60_000) };
  }

  end(): void {
    clearInterval(this.timer);
    if (this.timer) this.write(true);
    this.timer = undefined;
  }

  private write(closed = false): void {
    // A full or read-only disk costs the time of the next report, never the run.
    try { atomicWriteFileSync(this.file, JSON.stringify({ at: this.now(), ...(closed ? { closed } : {}) })); }
    catch { try { rmSync(this.file, { force: true }); } catch { /* the same disk */ } }
  }
}

type Translate = (message: string, values?: unknown[]) => string;
/** One sentence for people, without the names of the schedules: they are added where they fit. */
export function downtimeText(t: Translate, { cause, minutes, missed }: Pick<DowntimeReport, 'cause' | 'minutes' | 'missed'>): string {
  const long = minutes < 60 ? t('{0} 分钟', [minutes]) : t('{0} 小时 {1} 分钟', [Math.floor(minutes / 60), minutes % 60]);
  const what = cause === 'restart' ? t('电脑重启，停了 {0}', [long]) : t('意外退出，停了 {0}', [long]);
  return missed.length ? `${what}${t('，{0} 个定时任务错过了时间', [missed.length])}` : what;
}
