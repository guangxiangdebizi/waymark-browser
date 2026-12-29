import type { DatabaseSync } from 'node:sqlite';
import type { ExitMemory } from '../browser/network/exits.js';
import { pageTypeOf, siteOfUrl } from '../browser/network/place.js';
import type { Pace } from './pace.js';

/**
 * What a visit counts for: a site, the path out of this computer it takes, and the type of page. `account`: whoever comes
 * can be signed in there, so what the site refused to visitors without sign-ins does not concern them (#330).
 */
export interface Place { site: string; exit: string; type: string; origin: string; account?: true }
export type Limit = 'gap' | 'break' | 'hour' | 'day' | 'exit_hour' | 'exit_day';
/** When a site may be visited next, and what stands in the way until then. */
export interface Turn { at: number; why?: Limit }
/** A site, or one type of its pages, that is left alone. `whole`: the site as such. */
export interface Rest { until: number; reason: string; whole: boolean; type: string }
export interface Refusal { reason: string; profile: string; retryAfterMs?: number }
/** A refusal as it is kept; `guest`: a visitor without sign-ins met it. */
interface Met extends Refusal { site: string; exit: string; type: string; until: number; asked: number; step: number; at: number; guest: boolean }

/** Paths that leave from one address are one exit (browser/network/exits.ts); without a book each path is its own. */
export interface Exits { group(key: string): string[]; idOf(key: string): string; /** Where it was last seen to leave, if a service has said so. */ countryOf?(key: string): string | undefined }
const APART: Exits = { group: key => [key], idOf: key => key };

const HOUR = 3600_000, DAY = 24 * HOUR, KEPT = 7 * DAY;
const WHOLE = '*';
const REFUSALS = '(site TEXT NOT NULL, exit TEXT NOT NULL, type TEXT NOT NULL, until INTEGER NOT NULL, asked INTEGER NOT NULL,' +
  ' step INTEGER NOT NULL, at INTEGER NOT NULL, reason TEXT NOT NULL, profile TEXT NOT NULL, PRIMARY KEY(site,exit,type))';
/** Answers that speak for the site and not for one type of page: it asks for a person, or for less. */
const FOR_THE_SITE = new Set(['challenge', 'HTTP 429', 'HTTP 503']);

/**
 * Every page visited, one row each, in the store of the schedules (#135). All limits are read from these rows, so they
 * hold for profiles that share an exit, for agents and schedules together, and across a restart.
 *
 * Refusals are kept in two tables. What an account met rests the site for everybody behind its exit. Visitors without
 * sign-ins, such as those of the strategies, are turned away far more often, and from the same address the site still lets
 * an account in: what they met rests it for their like alone (#330).
 */
export class VisitLedger {
  exits: Exits = APART;
  /** Whether a profile keeps no sign-ins. */
  isGuest: (profile: string) => boolean = () => false;
  private since = 0;

  constructor(private readonly db: DatabaseSync, private readonly pace: () => Pace) {
    db.exec('CREATE TABLE IF NOT EXISTS visits (id INTEGER PRIMARY KEY, site TEXT NOT NULL, exit TEXT NOT NULL, type TEXT NOT NULL, profile TEXT NOT NULL,' +
      ' at INTEGER NOT NULL, ended INTEGER NOT NULL, status INTEGER, gap INTEGER NOT NULL, rest INTEGER NOT NULL);' +
      'CREATE INDEX IF NOT EXISTS visits_site ON visits(site,at);' +
      'CREATE INDEX IF NOT EXISTS visits_at ON visits(at);' +
      `CREATE TABLE IF NOT EXISTS refusals ${REFUSALS}; CREATE TABLE IF NOT EXISTS guest_refusals ${REFUSALS};` +
      'CREATE TABLE IF NOT EXISTS exits (id INTEGER PRIMARY KEY CHECK(id=1), memory TEXT NOT NULL);');
    this.adopt();
  }

  /** Pauses of 0.32 and before, which had one row for an origin through an exit. */
  private adopt() {
    for (const row of this.db.prepare('SELECT site,until,reason FROM pauses').all() as Array<{ site: string; until: number; reason: string }>) {
      const [, origin, exit] = /^(\S+) via (.*)$/s.exec(row.site) ?? [];
      if (origin && URL.canParse(origin)) this.db.prepare('INSERT OR IGNORE INTO refusals VALUES(?,?,?,?,0,0,0,?,?)').run(siteOfUrl(origin), exit, WHOLE, row.until, row.reason, '');
      this.db.prepare('DELETE FROM pauses WHERE site=?').run(row.site);
    }
  }

  /** Where the exits were last seen, for exits.ts; a damaged note is as good as none. */
  exitMemory(): ExitMemory | undefined {
    const row = this.db.prepare('SELECT memory FROM exits').get();
    try { return row && JSON.parse(String(row.memory)); } catch { return undefined; }
  }
  keepExits(memory: ExitMemory) { this.db.prepare('INSERT OR REPLACE INTO exits VALUES(1,?)').run(JSON.stringify(memory)); }

  /** Without a profile it is not known who comes, and every refusal counts. */
  place(url: string, exit: string, profile?: string): Place { return { site: siteOfUrl(url), exit, type: pageTypeOf(url), origin: new URL(url).origin, ...this.who(profile) }; }
  private who(profile: string | undefined): Pick<Place, 'account'> { return profile === undefined || this.isGuest(profile) ? {} : { account: true }; }
  /** One site through one exit, whatever the page. */
  keyOf({ site, exit }: Place) { return `${site} via ${this.exits.group(exit)[0]}`; }
  private members(exit: string) { return JSON.stringify(this.exits.group(exit)); }

  /** A page the browser opened. */
  add(place: Place, profile: string, at: number, ended: number, status?: number) {
    const { gap, rest } = this.pausesAfter(place, ended);
    this.db.prepare('INSERT INTO visits (site,exit,type,profile,at,ended,status,gap,rest) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(place.site, place.exit, place.type, profile, at, ended, status ?? null, gap, rest);
    if (this.since++ % 500 === 0) this.db.prepare('DELETE FROM visits WHERE at<?').run(ended - KEPT);
  }

  /** A run leaves a site it entered at `from`: the pauses count from now. A stay no page was recorded for is one visit. */
  left(place: Place, from: number, now: number, profile = '') {
    const row = this.db.prepare('SELECT id FROM visits WHERE site=? AND exit IN (SELECT value FROM json_each(?)) AND ended>=? ORDER BY id DESC LIMIT 1').get(place.site, this.members(place.exit), from);
    if (!row) return this.add(place, profile, from, now);
    const { gap, rest } = this.pausesAfter(place, now);
    this.db.prepare('UPDATE visits SET ended=?, gap=?, rest=? WHERE id=?').run(now, gap, rest, Number(row.id));
  }

  /** The end of the gap after a visit, as it is for an account, and that of the break where it was the last of a long session. */
  private pausesAfter(place: Place, now: number) {
    const pace = this.pace(), { random, breakMs: [shortest, longest], sessionVisits: [few, many] } = pace;
    const gap = now + Math.round(pace.gapMs * (1 + pace.jitter * random()) / this.speed({ exit: place.exit, account: true }, now));
    const session = this.db.prepare('SELECT at,ended FROM visits WHERE site=? AND exit IN (SELECT value FROM json_each(?)) ORDER BY at DESC LIMIT ?').all(place.site, this.members(place.exit), Math.ceil(many)) as Array<{ at: number; ended: number }>;
    let count = 1, later = now;
    for (const visit of session) {
      if (later - visit.ended >= shortest) break;
      later = visit.at;
      count++;
    }
    // A session ends somewhere between the two numbers; at the higher one it always does.
    const over = count >= few && random() < 1 / Math.max(1, many - count + 1);
    return { gap, rest: over ? now + Math.round(shortest + (longest - shortest) * random()) : gap };
  }

  /** The end of the gap after the last visit, whoever made it. */
  gapOf(place: Place, now: number): number { return this.last(place, now)?.gap ?? 0; }
  private last(place: Place, now: number) {
    // Whoever is held to a slower pace waits so much longer after the same visit.
    const longer = place.account ? 1 : this.speed({ exit: place.exit, account: true }, now) / this.speed(place, now);
    return this.db.prepare('SELECT max(ended+(gap-ended)*?) AS gap, max(rest) AS rest FROM visits WHERE site=? AND exit IN (SELECT value FROM json_each(?))').get(longer, place.site, this.members(place.exit)) as { gap: number; rest: number } | undefined;
  }

  /**
   * When the next visit may start. `planned`: a member of a registered comparison, whose times are fixed and already far
   * enough apart; for it a session has no end. `within`: a run that is on the site has no gap between its own pages.
   */
  turn(place: Place, now: number, { planned = false, within = false } = {}): Turn {
    const pace = this.pace(), speed = this.speed(place, now), exits = this.members(place.exit), last = this.last(place, now);
    const nth = (site: string | null, span: number, most: number) => {
      const row = this.db.prepare('SELECT at FROM visits WHERE at>? AND (? IS NULL OR site=?) AND exit IN (SELECT value FROM json_each(?)) ORDER BY at DESC LIMIT 1 OFFSET ?')
        .get(now - span, site, site, exits, Math.max(1, Math.floor(most * speed)) - 1);
      return row ? Number(row.at) + span : 0;
    };
    const turns: Turn[] = [
      { at: nth(place.site, HOUR, pace.perHour), why: 'hour' }, { at: nth(place.site, DAY, pace.perDay), why: 'day' },
      { at: nth(null, HOUR, pace.perHour * pace.exitShare), why: 'exit_hour' }, { at: nth(null, DAY, pace.perDay * pace.exitShare), why: 'exit_day' }
    ];
    if (last && !within) turns.push({ at: last.gap, why: 'gap' });
    if (last && !within && !planned) turns.push({ at: last.rest, why: last.rest > last.gap ? 'break' : 'gap' });
    const latest = turns.reduce((a, b) => b.at > a.at ? b : a);
    return latest.at > now ? latest : { at: Math.min(now, latest.at) };
  }

  /** The refusals that concern whoever comes through this exit, the longest rest first; `which`: a condition on their columns. */
  private met({ exit, account }: Pick<Place, 'exit' | 'account'>, which: string, ...values: Array<string | number>): Met[] {
    const rows = (table: string) => this.db.prepare(`SELECT * FROM ${table} WHERE exit IN (SELECT value FROM json_each(?)) AND ${which}`).all(this.members(exit), ...values) as unknown as Met[];
    // Up to 0.38 one table had both, and only the name of the profile says who it was.
    return [...rows('refusals').map(row => ({ ...row, guest: this.isGuest(row.profile) })), ...rows('guest_refusals').map(row => ({ ...row, guest: true }))]
      .filter(({ guest }) => !(guest && account)).sort((a, b) => b.until - a.until);
  }

  /** Two sites that refuse an exit within an hour slow all of it, for as long as the first rest lasts. */
  private speed(place: Pick<Place, 'exit' | 'account'>, now: number): number {
    const { cooldownMs, slowdown, slowest } = this.pace(), last = new Map<string, number>();
    for (const { site, at } of this.met(place, 'at>?', now - cooldownMs - HOUR)) last.set(site, Math.max(at, last.get(site) ?? 0));
    const latest = Math.max(...last.values());
    if (!last.size || latest + cooldownMs <= now) return 1;
    return Math.max(slowest, slowdown ** ([...last.values()].filter(at => latest - at <= HOUR).length - 1));
  }

  /** What keeps whoever comes away from a page: a rest of its type or of the whole site. */
  restOf(place: Place, now: number): Rest | undefined {
    const [row] = this.met(place, 'site=? AND type IN (?,?) AND until>?', place.site, place.type, WHOLE, now);
    return row && { until: row.until, reason: row.reason, whole: row.type === WHOLE, type: row.type };
  }

  /**
   * The site refused. One type of page rests; the whole site does after a captcha or a request for less, or when a second
   * type refuses within an hour. A refusal during a rest belongs to it; one that follows a rest doubles the next.
   */
  refused(place: Place, refusal: Refusal, now: number): Rest {
    const { site, exit, type, origin } = place, mine: Place = { site, exit, type, origin, ...this.who(refusal.profile) };
    const others = this.met(mine, 'site=? AND type NOT IN (?,?) AND at>=?', site, type, WHOLE, now - HOUR).length > 0;
    this.rest(place, type, refusal, now);
    if (FOR_THE_SITE.has(refusal.reason) || others) this.rest(place, WHOLE, refusal, now);
    return this.restOf(mine, now)!;
  }

  private rest(place: Place, type: string, { reason, profile, retryAfterMs = 0 }: Refusal, now: number) {
    const { cooldownMs, maxCooldownMs } = this.pace(), guest = this.isGuest(profile);
    const before = this.met({ exit: place.exit }, 'site=? AND type=?', place.site, type).find(met => met.guest === guest);
    const step = !before ? 0 : before.until > now ? before.step : before.step + 1;
    const asked = Math.max(before?.asked ?? 0, retryAfterMs ? now + retryAfterMs : 0);
    const until = Math.max(before?.until ?? 0, asked, now + Math.min(cooldownMs * 2 ** step, maxCooldownMs));
    this.db.prepare(`INSERT OR REPLACE INTO ${guest ? 'guest_refusals' : 'refusals'} VALUES(?,?,?,?,?,?,?,?,?)`).run(place.site, before?.exit ?? place.exit, type, until, asked, step, now, reason, profile);
  }

  /** Lengthens a rest that is there, for the members of a group still to come in its round. */
  extend(place: Place, until: number, now: number): Rest | undefined {
    const rest = this.restOf(place, now);
    if (rest) this.db.prepare(`UPDATE ${place.account ? 'refusals' : 'guest_refusals'} SET until=max(until,?) WHERE site=? AND exit IN (SELECT value FROM json_each(?)) AND type=?`).run(until, place.site, this.members(place.exit), rest.type);
    return this.restOf(place, now);
  }

  /**
   * The page showed what it should. That ends a rest that is over, and one that the same profile met: somebody solved the
   * captcha or signed in. What the site itself asked for with Retry-After is kept. An account that is let in says nothing
   * about visitors without sign-ins, nor they about it.
   */
  accepted(place: Place, profile: string, now: number) {
    const end = (table: string, whose: string, who: Array<string | number>) => {
      const of = `site=? AND exit IN (SELECT value FROM json_each(?)) AND type IN (?,?) AND ${whose}`, values = [place.site, this.members(place.exit), place.type, WHOLE, ...who];
      this.db.prepare(`UPDATE ${table} SET until=asked WHERE asked>? AND ${of}`).run(now, ...values);
      this.db.prepare(`DELETE FROM ${table} WHERE asked<=? AND ${of}`).run(now, ...values);
    };
    end(this.isGuest(profile) ? 'guest_refusals' : 'refusals', '(profile=? OR until<=?)', [profile, now]);
    if (this.isGuest(profile)) end('refusals', 'profile=?', [profile]);
  }

  /** The status of the last page of this type the profile opened. */
  lastStatus(place: Place, profile: string): number | undefined {
    const row = this.db.prepare('SELECT status FROM visits WHERE site=? AND exit=? AND type=? AND profile=? ORDER BY id DESC LIMIT 1').get(place.site, place.exit, place.type, profile);
    return typeof row?.status === 'number' ? row.status : undefined;
  }

  /** Sites the profile was on in the last day, the one it left first at the front. */
  recent(profile: string, now: number): Place[] {
    return (this.db.prepare('SELECT site,exit,type,max(ended) AS ended FROM visits WHERE profile=? AND at>? GROUP BY site,exit ORDER BY ended').all(profile, now - DAY) as Array<{ site: string; exit: string; type: string }>)
      .map(({ site, exit, type }) => ({ site, exit, type, origin: site, ...this.who(profile) }));
  }

  /** Visits so far, and the rests that hold, for whoever wants to see them. */
  state(place: Place, now: number) {
    const exits = this.members(place.exit), pace = this.pace(), speed = this.speed(place, now), rests = new Map<string, Met>();
    const count = (span: number) => Number(this.db.prepare('SELECT count(*) AS n FROM visits WHERE site=? AND exit IN (SELECT value FROM json_each(?)) AND at>?').get(place.site, exits, now - span)!.n);
    for (const met of this.met(place, 'site=? AND until>?', place.site, now)) if (!rests.has(met.type)) rests.set(met.type, met);
    const least = (most: number) => Math.max(1, Math.floor(most * speed));
    return {
      visits: { hour: count(HOUR), hourLimit: least(pace.perHour), day: count(DAY), dayLimit: least(pace.perDay) },
      resting: [...rests.values()].sort((a, b) => a.type < b.type ? -1 : 1).map(({ type, until, reason }) => ({ pages: type === WHOLE ? 'all' : type, until: new Date(until).toISOString(), reason }))
    };
  }
}
