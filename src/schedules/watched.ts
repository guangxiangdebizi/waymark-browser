import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { StandingThread } from '../core/thread.js';

const looks = new StandingThread();
/** A watched folder with more in it than this counts as changed: looking must stay cheaper than running. */
const LOOKED_AT = 20_000;

/** Whether a file, or anything in a folder, was written after `since`. What cannot be read counts as changed: the module will say why. */
export function changedSince(path: string, since: number): boolean {
  let left = LOOKED_AT;
  const look = (at: string): boolean => {
    if (left-- <= 0) return true;
    const info = statSync(at);
    if (info.mtimeMs > since) return true;
    return info.isDirectory() && readdirSync(at).some(name => look(join(at, name)));
  };
  try { return look(path); } catch { return true; }
}

/**
 * The same for a scheduler in a Waymark that serves others (#262): a look runs in another thread. The pass of the
 * scheduler that asks gets no answer yet and leaves the schedule for the next one, which `ready` calls for.
 */
export class WatchedFolders {
  private readonly answers = new Map<string, boolean | undefined>();

  constructor(private readonly ready: () => void) {}

  /** How many looks are under way. */
  get looking(): number { return [...this.answers.values()].filter(answer => answer === undefined).length; }

  /** A new clock poll needs fresh answers. A slow look still in progress serves both polls. */
  refresh() {
    for (const [key, answer] of this.answers) if (answer !== undefined) this.answers.delete(key);
  }

  /** Keep each answer until the next poll, or two waiting schedules can repeatedly start each other's checks. */
  changed(path: string, since: number): boolean | undefined {
    const key = `${since} ${path}`, answer = this.answers.get(key);
    if (!this.answers.has(key)) {
      this.answers.set(key, undefined);
      void this.look(path, since).then(found => { this.answers.set(key, found); this.ready(); });
    }
    return answer;
  }

  /** For whoever can wait. */
  look(path: string, since: number): Promise<boolean> {
    return looks.until<typeof changedSince>(undefined, import.meta.url, 'changedSince', path, since).catch(() => true);
  }
}
