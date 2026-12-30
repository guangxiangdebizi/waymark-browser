import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import * as zlib from 'node:zlib';
import type { DatabaseSync } from 'node:sqlite';
import { domainMatches } from '../Cookies.js';

/**
 * SQLite files of a browser (#87), always a copy of them, but for readPageIcon: opened to write, so that SQLite brings in what
 * the browser had not written into the file itself yet (its -wal or -journal).
 */
function opened<T>(file: string, work: (db: DatabaseSync) => T): T {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const db = new DatabaseSync(file);
  try { return work(db); } finally { db.close(); }
}
/** Node.js has this since 22.15. An older one starts without it, and says so where it is needed. */
const unpacked = (value: Buffer): Buffer => {
  const { zstdDecompressSync: unpack } = zlib as Partial<typeof zlib>;
  if (!unpack) throw new Error(`these values are packed with zstd, which Node.js reads from 22.15 on; this is ${process.version}`);
  return unpack(value);
};
const bytes = (value: unknown): Buffer => typeof value === 'string' ? Buffer.from(value) : Buffer.from(value as Uint8Array);

/** Lets SQLite finish in a database what a browser that ended badly left half done, as the browser itself would at its next start. */
export const settleDatabase = (file: string): void => opened(file, db => { db.prepare('SELECT count(*) FROM sqlite_master').get(); db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); });

/** Newer Chromes (seen in 159) keep Local Storage and Session Storage in one SQLite file each. `session`: the tab it was of. */
export function readDomStorage(file: string, wanted: (storageKey: string) => boolean): Array<{ storageKey: string; map: number; entries: Array<[Buffer, Buffer]> }> {
  return opened(file, db => {
    const session = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_metadata'").get() !== undefined;
    const maps = db.prepare(session ? 'SELECT storage_key, map_id AS map FROM session_metadata' : 'SELECT storage_key, row_id AS map FROM maps').all() as Array<{ storage_key: unknown; map: number }>;
    const read = db.prepare('SELECT key, value, value_compression_type AS packed FROM map_entries WHERE map_id = ?');
    return maps.map(({ storage_key, map }) => ({ storageKey: bytes(storage_key).toString('utf8'), map })).filter(({ storageKey }) => wanted(storageKey)).map(({ storageKey, map }) => ({
      storageKey, map, entries: (read.all(map) as Array<{ key: Uint8Array; value: Uint8Array; packed: number }>).map(({ key, value, packed }): [Buffer, Buffer] => {
        if (packed > 1) throw new Error(`values are packed in a way (${packed}) that is not known here`);
        return [bytes(key), packed ? unpacked(bytes(value)) : bytes(value)];
      })
    }));
  });
}

/**
 * The icon a browser has for a page, as the PNG it draws itself (#508): of this page, or the last one of its site. The browser
 * runs and holds the file, so it is read without a lock and never written (`immutable`); at a moment when the browser writes
 * there may be nothing to be had. The tables are Chromium's own, the same since 2013.
 */
export function readPageIcon(file: string, page: string): Uint8Array | undefined {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite'), site = `${new URL(page).origin}/`;
  const db = new DatabaseSync(new URL(`${pathToFileURL(file).href}?mode=ro&immutable=1`), { readOnly: true });
  try {
    // 32 pixels, which is sharp on every display; the end of a range over the index is the character after "/".
    const best = 'JOIN favicon_bitmaps b ON b.icon_id = m.icon_id WHERE b.image_data IS NOT NULL AND', order = 'ORDER BY abs(b.width - 32) LIMIT 1';
    const row = db.prepare(`SELECT b.image_data AS png FROM icon_mapping m ${best} m.page_url = ? ${order}`).get(page.split('#')[0])
      ?? db.prepare(`SELECT b.image_data AS png FROM (SELECT icon_id FROM icon_mapping WHERE page_url >= ? AND page_url < ? ORDER BY id DESC LIMIT 1) m ${best} 1 ${order}`).get(site, `${site.slice(0, -1)}0`);
    return row?.png as Uint8Array | undefined;
  } finally { db.close(); }
}

interface Column { name: string; type: string; notnull: number; dflt_value: unknown; pk: number }
/** The columns and values of a new row: ours, and nothing for what this browser's version has besides and will not leave empty. */
function row(db: DatabaseSync, table: 'urls' | 'visits', known: Record<string, string>): { columns: string; values: string } {
  const all = db.prepare(`PRAGMA main.table_info(${table})`).all() as unknown as Column[];
  const filled = all.flatMap(({ name, type, notnull, dflt_value, pk }) => Object.hasOwn(known, name) ? [[name, known[name]]]
    : notnull && dflt_value === null && !pk ? [[name, /CHAR|TEXT|BLOB/i.test(type) ? "''" : '0']] : []);
  return { columns: filled.map(([name]) => name).join(', '), values: filled.map(([, value]) => value).join(', ') };
}

/**
 * Adds the visits of one History file to another. What is there stays, and a visit that is there already is not added
 * again. Pages inside other pages were not visited by a person and stay out. `wanted` says which addresses may come.
 */
export function mergeHistory(source: string, target: string, wanted: (address: string) => boolean): { pages: number; visits: number } {
  return opened(target, db => {
    db.exec(`ATTACH DATABASE '${source.replaceAll("'", "''")}' AS source`);
    db.exec('BEGIN IMMEDIATE');
    db.exec('CREATE TEMP TABLE pick(id INTEGER PRIMARY KEY)');
    const pick = db.prepare('INSERT INTO pick VALUES(?)');
    for (const { id, url } of db.prepare('SELECT id, url FROM source.urls WHERE hidden = 0').all() as Array<{ id: number; url: string }>) if (wanted(url)) pick.run(id);
    // Times are microseconds since 1601, more than a JavaScript number holds: they never leave SQLite.
    db.exec(`CREATE TEMP TABLE fresh AS SELECT u.url AS address, u.title AS title, v.visit_time AS at, max(v.transition) AS transition, max(v.visit_duration) AS duration
      FROM source.visits v JOIN pick ON pick.id = v.url JOIN source.urls u ON u.id = v.url
      WHERE (v.transition & 255) NOT IN (3, 4) AND NOT EXISTS (SELECT 1 FROM main.visits x JOIN main.urls m ON m.id = x.url WHERE m.url = u.url AND x.visit_time = v.visit_time)
      GROUP BY u.url, v.visit_time`);
    const page = row(db, 'urls', { url: 'address', title: 'max(title)', visit_count: '0', typed_count: '0', last_visit_time: '0', hidden: '0' });
    const pages = Number(db.prepare(`INSERT INTO main.urls(${page.columns}) SELECT ${page.values} FROM fresh WHERE address NOT IN (SELECT url FROM main.urls) GROUP BY address`).run().changes);
    const visit = row(db, 'visits', { url: 'm.id', visit_time: 'fresh.at', transition: 'fresh.transition', visit_duration: 'fresh.duration', from_visit: '0', segment_id: '0' });
    const visits = Number(db.prepare(`INSERT INTO main.visits(${visit.columns}) SELECT ${visit.values} FROM fresh JOIN main.urls m ON m.url = fresh.address ORDER BY fresh.at`).run().changes);
    db.exec(`UPDATE main.urls SET visit_count = visit_count + f.visits, typed_count = typed_count + f.typed, last_visit_time = max(last_visit_time, f.last)
      FROM (SELECT address, count(*) AS visits, sum((transition & 255) = 1) AS typed, max(at) AS last FROM fresh GROUP BY address) AS f WHERE main.urls.url = f.address`);
    db.exec('COMMIT');
    db.exec('DETACH DATABASE source');
    const { ok } = db.prepare('SELECT quick_check AS ok FROM pragma_quick_check').get() as { ok: string };
    if (ok !== 'ok') throw new Error('the merged history is damaged');
    return { pages, visits };
  });
}

/** The web addresses an import takes: all, or those of the named domains. */
export const addressOf = (domains: readonly string[]) => (address: string): boolean => {
  try { const { protocol, hostname } = new URL(address); return /^https?:$/.test(protocol) && (!domains.length || domainMatches(hostname, [...domains])); } catch { return false; }
};
/** mergeHistory() for a thread of its own (core/thread.ts): a history has hundreds of thousands of visits. */
export const mergeHistoryOf = (source: string, target: string, domains: readonly string[]): ReturnType<typeof mergeHistory> => mergeHistory(source, target, addressOf(domains));
