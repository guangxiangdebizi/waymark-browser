import type { DatabaseSync } from 'node:sqlite';
import type { Look, Seen } from './folderLook.js';

/** The clocks of a share and of this computer may differ by a little. */
const LEEWAY_MS = 2000;
/** So many files go to one run. The next run gets those that are left. */
export const MOST_AT_ONCE = 1000;

/** What has been seen in the folders that schedules watch, so that a file that comes while Waymark is closed is a new one afterwards. */
export class Arrivals {
  /** `together`: what is written in it is one transaction. By itself each file would be one, and wait for the disk: thousands of files stop everybody for a minute. */
  constructor(private readonly db: DatabaseSync, private readonly together: (work: () => void) => void) {
    db.exec('CREATE TABLE IF NOT EXISTS watched_folders (plan TEXT PRIMARY KEY REFERENCES plans(id) ON DELETE CASCADE, place TEXT NOT NULL);' +
      'CREATE TABLE IF NOT EXISTS known_files (plan TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE, name TEXT NOT NULL, size INTEGER NOT NULL, at REAL NOT NULL, PRIMARY KEY(plan,name)) WITHOUT ROWID');
  }

  placeOf(plan: string): string | undefined { return this.db.prepare('SELECT place FROM watched_folders WHERE plan=?').get(plan)?.place as string | undefined; }
  knows(plan: string, [name, size, at]: Seen): boolean { return this.db.prepare('SELECT 1 FROM known_files WHERE plan=? AND name=? AND size=? AND at=?').get(plan, name, size, at) !== undefined; }
  /** The names that were there at the last look, the newest first. */
  names(plan: string): string[] { return this.db.prepare('SELECT name FROM known_files WHERE plan=? ORDER BY at DESC,name').all(plan).map(({ name }) => String(name)); }

  /** What is there now was there before: no run is for it. */
  begin(plan: string, { place, files = [] }: Look): void {
    this.forget(plan);
    this.db.prepare('INSERT INTO watched_folders(plan,place) VALUES(?,?)').run(plan, place);
    this.keep(plan, files);
  }
  forget(plan: string): void { for (const table of ['watched_folders', 'known_files']) this.db.prepare(`DELETE FROM ${table} WHERE plan=?`).run(plan); }
  keep(plan: string, files: Seen[]): void {
    const insert = this.db.prepare('INSERT INTO known_files(plan,name,size,at) VALUES(?,?,?,?) ON CONFLICT(plan,name) DO UPDATE SET size=excluded.size, at=excluded.at');
    for (const [name, size, at] of files) insert.run(plan, name, size, at);
  }

  /** What has come or has changed since, and forgets what is gone: the same file may come again. The first look of all only takes note of what is there. */
  news(plan: string, look: Look): Seen[] {
    const place = this.placeOf(plan), { files = [] } = look;
    if (place === undefined) { this.together(() => this.begin(plan, look)); return []; }
    const known = new Map(this.db.prepare('SELECT name,size,at FROM known_files WHERE plan=?').all(plan).map(({ name, size, at }) => [String(name), `${size} ${at}`]));
    const news = files.filter(([name, size, at]) => known.get(name) !== `${size} ${at}`);
    if (!look.partly && place === look.place) {
      const there = new Set(files.map(([name]) => name)), gone = [...known.keys()].filter(name => !there.has(name));
      if (gone.length) this.together(() => { const forget = this.db.prepare('DELETE FROM known_files WHERE plan=? AND name=?'); for (const name of gone) forget.run(plan, name); });
    }
    return news;
  }

  /** Whether all of them were written while the last run for files was at work: then that run has most likely written them. */
  ownWork(plan: string, files: Seen[]): boolean {
    const run = this.db.prepare("SELECT started,json_extract(report,'$.recordedAt') AS ended FROM runs WHERE plan=? AND json_type(report,'$.arrived')='array' ORDER BY started DESC,rowid DESC LIMIT 1").get(plan);
    return run !== undefined && files.every(([, , at]) => at >= Number(run.started) - LEEWAY_MS && (run.ended === null || at <= Date.parse(String(run.ended)) + LEEWAY_MS));
  }
}
