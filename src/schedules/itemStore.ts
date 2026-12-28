import type { DatabaseSync } from 'node:sqlite';
import { delayOf, NEW, type Delay, type Known } from './adaptive.js';

/** What visits to the items of a list have taught (adaptive.ts): for each item of a schedule, and for each site. */
export class ItemStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec('CREATE TABLE IF NOT EXISTS items (plan TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE, url TEXT NOT NULL, known TEXT NOT NULL, PRIMARY KEY(plan,url));' +
      'CREATE TABLE IF NOT EXISTS delays (site TEXT PRIMARY KEY, youngest INTEGER NOT NULL, evidence REAL NOT NULL);');
  }

  known(plan: string): Map<string, Known> {
    const found = new Map<string, Known>();
    for (const row of this.db.prepare('SELECT url,known FROM items WHERE plan=?').all(plan)) {
      try { found.set(String(row.url), { ...NEW, ...JSON.parse(String(row.known)) }); } catch { /* learnt anew */ }
    }
    return found;
  }

  keep(plan: string, url: string, known: Known) { this.db.prepare('INSERT OR REPLACE INTO items VALUES(?,?,?)').run(plan, url, JSON.stringify(known)); }

  delay(site: string): Delay | undefined { return this.db.prepare('SELECT youngest,evidence FROM delays WHERE site=?').get(site) as Delay | undefined; }
  delayMs(site: string): number { return delayOf(this.delay(site)); }
  keepDelay(site: string, { youngest, evidence }: Delay) { this.db.prepare('INSERT OR REPLACE INTO delays VALUES(?,?,?)').run(site, Math.round(youngest), evidence); }
}
