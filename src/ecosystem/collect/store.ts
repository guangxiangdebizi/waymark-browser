import { existsSync, mkdirSync } from 'node:fs';
import { appendFile, readdir, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import type { Target } from '../../core/plaza/addresses.js';

/**
 * What was read of sites, kept on this computer (#330): the targets, what was found at each, and every reading of its
 * numbers. A set-up is what somebody watches, a schedule or the same form filled in by hand; "new" is new for a set-up,
 * while growth takes the readings of all of them. The raw answers of the sites lie beside the database, by site and day,
 * so that what nobody asked for yet can still be read out of them.
 */
export type Row = Record<string, unknown>;
export interface ItemReading { at: string; values: Row }
export interface Saved { target: Target; at: string; about?: Row; rows: Row[] }
export interface Source { file: string; line: number }
export const beijingDay = (at: string) => new Date(Date.parse(at) + 8 * 3_600_000).toISOString().slice(0, 10);
/** What was known before a reading, and had been told. */
export interface Before {
  /** When this set-up last read this target. None: it is the first time, and nothing can be new. */
  last?: string;
  /** What it had found there up to then, by key. */
  known: Set<string>;
  /** What the last reading that found anything had, in its order. */
  rows: Row[];
  about?: Row;
  /** Where the visitor came from. */
  country?: string;
}

/** What each strategy reads, by the word people have for it. */
export const KINDS = { lists: ['hot.list'], accounts: ['creator.works', 'topic.works', 'work'], words: ['search.works'], prices: ['product.offer'], pages: ['page.text'] } as const;
export type CollectedKind = keyof typeof KINDS;
/** What somebody looks for in it. `of`: the account, list or word it was found at. */
export interface Wanted { kind?: CollectedKind; site?: string | string[]; text?: string | string[]; of?: string; since?: string; limit?: number }

const packed = promisify(gzip);
/** Shorter ones are kept where they are. */
const LONG_TEXT = 2000;
export const itemKey = (row: Row): string => String(row.id ?? row.url ?? row.title ?? '');
/** What changes from reading to reading: numbers, yes and no, and the currency a price is in, which goes by where the visitor came from. */
const isReading = (name: string, value: unknown) => typeof value === 'number' || typeof value === 'boolean' || (name === 'currency' || name === 'sourceFile') && value !== null;
const parse = (text: unknown): Row => { try { return JSON.parse(String(text)) as Row; } catch { return {}; } };

export const COLLECTED_FILE = 'collected.sqlite';
const rawName = (place: string, n: number) => `${place}${n > 1 ? `-${n}` : ''}.jsonl.gz`;

export class CollectedStore {
  private readonly db: DatabaseSync;
  /** The raw files this process writes to, by site and day. */
  private readonly rawFiles = new Map<string, string>();
  private readonly lines = new Map<string, number>();

  constructor(readonly root: string) {
    mkdirSync(root, { recursive: true });
    const { DatabaseSync: Database } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    this.db = new Database(join(root, COLLECTED_FILE));
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS targets (id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, site TEXT NOT NULL, purpose TEXT NOT NULL, inputs TEXT NOT NULL, label TEXT NOT NULL, first_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS visits (id INTEGER PRIMARY KEY, target INTEGER NOT NULL REFERENCES targets(id), setup TEXT NOT NULL, run TEXT NOT NULL, at TEXT NOT NULL, outcome TEXT NOT NULL, why TEXT, route TEXT, country TEXT, about TEXT);
      CREATE INDEX IF NOT EXISTS visits_of ON visits(target, setup, id);
      CREATE TABLE IF NOT EXISTS told (run TEXT PRIMARY KEY, at TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, target INTEGER NOT NULL REFERENCES targets(id), key TEXT NOT NULL, facts TEXT NOT NULL, first_at TEXT NOT NULL, UNIQUE(target, key));
      CREATE TABLE IF NOT EXISTS readings (visit INTEGER NOT NULL REFERENCES visits(id), item INTEGER NOT NULL REFERENCES items(id), rank INTEGER NOT NULL, vals TEXT NOT NULL, PRIMARY KEY(visit, item)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS readings_of ON readings(item, visit);
      CREATE TABLE IF NOT EXISTS texts (hash TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS tries (site TEXT NOT NULL, country TEXT NOT NULL, at TEXT NOT NULL, kind TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS tries_of ON tries(site, at);
      CREATE TABLE IF NOT EXISTS links (url TEXT PRIMARY KEY, target TEXT NOT NULL) WITHOUT ROWID;`);
  }

  close(): void { this.db.close(); }

  private targetId(target: Target, at: string): number {
    this.db.prepare('INSERT INTO targets (key,site,purpose,inputs,label,first_at) VALUES (?,?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET label=excluded.label')
      .run(target.key, target.site, target.purpose, JSON.stringify(target.inputs), target.label, at);
    return Number(this.db.prepare('SELECT id FROM targets WHERE key=?').get(target.key)!.id);
  }

  /** What a target was called when it was last read. */
  labelOf(key: string): string | undefined { const label = this.db.prepare('SELECT label FROM targets WHERE key=?').get(key)?.label; return label ? String(label) : undefined; }

  /** The run has said what it found. What one read that ended before that is news still. */
  told(run: string, at = new Date().toISOString()): void { this.db.prepare('INSERT OR IGNORE INTO told VALUES (?,?)').run(run, at); }

  /** What this set-up knew of a target. A look that found nothing there says nothing of what is new since. */
  before(setup: string, key: string): Before {
    const visit = this.db.prepare(`SELECT v.id, v.at, v.about, v.country FROM visits v JOIN targets t ON t.id=v.target JOIN told d ON d.run=v.run WHERE t.key=? AND v.setup=? AND v.outcome IN ('read','empty') ORDER BY v.outcome='read' DESC, v.id DESC LIMIT 1`).get(key, setup);
    if (!visit) return { known: new Set(), rows: [] };
    const known = this.db.prepare('SELECT DISTINCT i.key FROM readings r JOIN visits v ON v.id=r.visit JOIN told d ON d.run=v.run JOIN items i ON i.id=r.item JOIN targets t ON t.id=v.target WHERE t.key=? AND v.setup=?').all(key, setup);
    const rows = this.db.prepare('SELECT i.key, i.facts, r.vals FROM readings r JOIN items i ON i.id=r.item WHERE r.visit=? ORDER BY r.rank').all(Number(visit.id));
    return { last: String(visit.at), known: new Set(known.map(row => String(row.key))), rows: rows.map(row => ({ ...parse(row.facts), ...parse(row.vals) })), ...(visit.about ? { about: this.unpacked(parse(visit.about)) } : {}), ...(visit.country ? { country: String(visit.country) } : {}) };
  }

  /** When this set-up last looked at a target, whatever came of it. */
  lastLook(setup: string, key: string): string | undefined {
    const at = this.db.prepare(`SELECT max(v.at) AS at FROM visits v JOIN targets t ON t.id=v.target WHERE t.key=? AND v.setup=? AND v.outcome NOT IN ('late','shut','no-exit')`).get(key, setup)?.at;
    return at ? String(at) : undefined;
  }

  /** What this set-up has told of an item, the oldest first. */
  mine(setup: string, key: string, item: string): ItemReading[] {
    return this.db.prepare('SELECT v.at, r.vals FROM readings r JOIN visits v ON v.id=r.visit JOIN told d ON d.run=v.run JOIN items i ON i.id=r.item JOIN targets t ON t.id=i.target WHERE t.key=? AND i.key=? AND v.setup=? ORDER BY v.id').all(key, item, setup)
      .map(row => ({ at: String(row.at), values: parse(row.vals) }));
  }

  /** The numbers of an item in earlier readings, whoever made them, the oldest first. `except`: a run that is still going on. */
  history(key: string, item: string, except = ''): ItemReading[] {
    return this.db.prepare('SELECT v.at, r.vals FROM readings r JOIN visits v ON v.id=r.visit JOIN items i ON i.id=r.item JOIN targets t ON t.id=i.target WHERE t.key=? AND i.key=? AND v.run<>? ORDER BY v.id').all(key, item, except)
      .map(row => ({ at: String(row.at), values: parse(row.vals) }));
  }

  /** What a page said at the last looks of this set-up, the newest first. `except`: a run that is still going on. */
  texts(setup: string, key: string, except: string, most: number): string[] {
    return this.db.prepare(`SELECT v.about FROM visits v JOIN targets t ON t.id=v.target WHERE t.key=? AND v.setup=? AND v.run<>? AND v.outcome='read' AND v.about IS NOT NULL ORDER BY v.id DESC LIMIT ?`).all(key, setup, except, most)
      .flatMap(row => { const { text } = this.unpacked(parse(row.about)); return typeof text === 'string' ? [text] : []; });
  }

  /** The text of a page is the same on most days, so it is kept once and named by what it says. */
  private kept(about: Row): Row {
    return Object.fromEntries(Object.entries(about).map(([name, value]) => {
      if (typeof value !== 'string' || value.length < LONG_TEXT) return [name, value];
      const hash = createHash('sha256').update(value).digest('hex').slice(0, 32);
      this.db.prepare('INSERT OR IGNORE INTO texts VALUES (?,?)').run(hash, value);
      return [name, { text: hash }];
    }));
  }
  private unpacked(about: Row): Row {
    return Object.fromEntries(Object.entries(about).map(([name, value]) => {
      const hash = value && typeof value === 'object' ? (value as { text?: unknown }).text : undefined;
      return [name, typeof hash === 'string' ? String(this.db.prepare('SELECT body FROM texts WHERE hash=?').get(hash)?.body ?? '') : value];
    }));
  }

  /** What one visitor was answered, whatever became of the target. */
  tried(site: string, country: string | undefined, kind: string, at = new Date().toISOString()): void { this.db.prepare('INSERT INTO tries VALUES (?,?,?,?)').run(site, country ?? '', at, kind); }

  /**
   * The share of visitors from a country that a site let in since then. A country nobody came from yet is worth a try as
   * much as one that lets in every second.
   */
  welcome(site: string, country: string | undefined, since: string): number {
    const row = this.db.prepare(`SELECT count(*) AS n, sum(kind IN ('read','empty')) AS good FROM tries WHERE site=? AND country=? AND at>=? AND kind<>'unreachable'`).get(site, country ?? '', since) as { n: number; good: number | null };
    return ((row.good ?? 0) + 1) / (row.n + 2);
  }

  /** What a short link led to, so that it is opened only once. */
  ledTo(url: string): Target | undefined { const row = this.db.prepare('SELECT target FROM links WHERE url=?').get(url); return row && parse(row.target) as unknown as Target; }
  leads(url: string, target: Target): void { this.db.prepare('INSERT OR REPLACE INTO links VALUES (?,?)').run(url, JSON.stringify(target)); }

  /** Keeps one visit. What says the same in every reading is kept once with the item; what changes, with the reading. */
  keep(setup: string, run: string, visit: Saved & { outcome: string; why?: string; route?: string; country?: string }): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const target = this.targetId(visit.target, visit.at);
      const id = Number(this.db.prepare('INSERT INTO visits (target,setup,run,at,outcome,why,route,country,about) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(target, setup, run, visit.at, visit.outcome, visit.why ?? null, visit.route ?? null, visit.country ?? null, visit.about ? JSON.stringify(this.kept(visit.about)) : null).lastInsertRowid);
      const item = this.db.prepare('INSERT INTO items (target,key,facts,first_at) VALUES (?,?,?,?) ON CONFLICT(target,key) DO UPDATE SET facts=excluded.facts RETURNING id');
      const reading = this.db.prepare('INSERT OR IGNORE INTO readings (visit,item,rank,vals) VALUES (?,?,?,?)');
      for (const [rank, row] of visit.rows.entries()) {
        const key = itemKey(row);
        if (!key) continue;
        const values = Object.fromEntries(Object.entries(row).filter(([name, value]) => isReading(name, value))), facts = Object.fromEntries(Object.entries(row).filter(([name, value]) => !(name in values) && value !== null));
        reading.run(id, Number(item.get(target, key, JSON.stringify(facts), visit.at)!.id), rank, JSON.stringify(values));
      }
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  private keeping: Promise<unknown> = Promise.resolve();
  /**
   * The answer of a site as it came, refused ones too. Each is a member of its own in the file, which gzip reads as one
   * text. One after the other, and packed beside everything else: a page has a megabyte or two. A power cut may leave half
   * a member at the end, behind which nothing could be read: so each start of Waymark begins a file of its own.
   */
  keepRaw(site: string, line: Row & { at: string }, saved?: (source: Source) => void): Promise<void> {
    const folder = join(this.root, 'raw', site.replace(/[^a-z0-9.-]+/gi, '_')), day = line.src ? beijingDay(line.at) : line.at.slice(0, 10);
    const kept = this.keeping.then(async () => {
      const place = join(folder, day);
      if (!this.rawFiles.has(place)) {
        mkdirSync(folder, { recursive: true });
        let n = 1;
        while (existsSync(rawName(place, n))) n++;
        this.rawFiles.set(place, rawName(place, n));
      }
      const file = this.rawFiles.get(place)!, index = (this.lines.get(file) ?? 0) + 1;
      await appendFile(file, await packed(`${JSON.stringify(line)}\n`));
      this.lines.set(file, index);
      saved?.({ file: relative(this.root, file).replaceAll('\\', '/'), line: index });
    });
    this.keeping = kept.catch((error: unknown) => { console.warn(`An answer of ${site} was not kept: ${error instanceof Error ? error.message : String(error)}`); });
    return this.keeping as Promise<void>;
  }
  /** Until all of it is on the disk. */
  settled(): Promise<unknown> { return this.keeping; }

  /** Raw answers of days before that one go. The readings stay. */
  async forgetRaw(before: string): Promise<number> {
    const root = join(this.root, 'raw'), sites = await readdir(root).catch(() => []);
    const old = (await Promise.all(sites.map(async site => (await readdir(join(root, site)).catch(() => [])).filter(name => /^\d{4}-\d{2}-\d{2}(?:-\d+)?\.jsonl\.gz$/.test(name) && name.slice(0, 10) < before).map(name => join(root, site, name))))).flat();
    await Promise.all(old.map(path => rm(path, { force: true })));
    return old.length;
  }

  /** What was read, newest first, for whoever wants to look through it: by site, words (one of them is enough), target and time. */
  search({ kind, site, text = [], of, since, limit = 100 }: Wanted = {}): Row[] {
    const texts = [text].flat().filter(Boolean), sites = [site ?? []].flat(), purposes = kind ? KINDS[kind] : [], among = (column: string, { length }: readonly string[]) => length ? `${column} IN (${Array(length).fill('?').join(',')})` : '';
    const wanted = [among('t.purpose', purposes), among('t.site', sites), texts.length ? `(${texts.map(() => 'i.facts LIKE ?').join(' OR ')})` : '', of ? 't.label LIKE ?' : '', since ? 'v.at>=?' : ''].filter(Boolean);
    const values = [...purposes, ...sites, ...texts.map(one => `%${one}%`), of && `%${of}%`, since].filter((value): value is string => Boolean(value));
    return this.db.prepare(`SELECT t.site, t.purpose, t.label, v.at, r.rank, i.facts, r.vals, i.first_at FROM readings r JOIN visits v ON v.id=r.visit JOIN items i ON i.id=r.item JOIN targets t ON t.id=v.target
      ${wanted.length ? `WHERE ${wanted.join(' AND ')}` : ''} ORDER BY v.id DESC, r.rank LIMIT ?`).all(...values, Number.isFinite(limit) ? limit : -1)
      .map(row => ({ site: row.site, list: row.purpose, of: row.label, readAt: row.at, rank: Number(row.rank) + 1, ...parse(row.facts), ...parse(row.vals), firstSeen: row.first_at }));
  }
}
