import { canonicalSha256, sha256 } from '../canonical.js';
import type { SiteSpec } from './sites.js';

/**
 * What the environment itself knows about a real site's data (review r6 §6.3 "取证实现"). Question: from which state did
 * the attempt start, and which rows did it change? Invariants:
 * - Read from the site's database, never from its pages or from what the executor says.
 * - Every commit counts: a change log inside the copy (triggers on every business table, installed after the copy started
 *   and before the attempt) keeps each row change with its order, so a value written twice, or written and taken back,
 *   is seen; comparing two dumps would miss it.
 * - The initial state is a function of the image and the task only (no time, port or container id in it), so two copies
 *   of one image give one digest, which the site lock freezes.
 * - Columns the site changes by itself (last visit, search index) are not business changes; credentials and addresses
 *   are replaced by a digest, so a change is seen and the value is not kept.
 * A query that fails, a schema other than the locked one or a missing table stops the attempt; nothing is assumed.
 */

export interface ExecIn { (argv: string[], options?: { user?: string; env?: Record<string, string> }): Promise<string> }

/** One read-only question about the initial state, chosen by the task's rule (webarena/rules.ts) from its public text. */
export type FactRequest =
  | { fact: 'principal' }
  | { fact: 'principal_subscriptions' }
  | { fact: 'latest_submissions'; forum: string }
  | { fact: 'negative_comments_of_latest_author'; forum: string }
  | { fact: 'hot_submissions'; forum: string; limit: number }
  | { fact: 'submissions'; ids: number[] };

export interface ChangeRow { seq: number; table: string; op: 'insert' | 'update' | 'delete'; key: string; columns: string[]; before: Record<string, unknown> | null; after: Record<string, unknown> | null }

export interface SiteState { image_id: string; schema_sha256: string; principal: string | null; counts: Record<string, number>; facts: Record<string, unknown>; changes?: ChangeRow[] }

export interface SiteEvidence {
  /** Installs the change log in a new copy. */
  install(): Promise<void>;
  /** The position of the change log now; later changes are the attempt's. */
  position(): Promise<number>;
  changesSince(position: number): Promise<ChangeRow[]>;
  /** Schema digest, table counts and the facts asked for. */
  read(facts: readonly FactRequest[], principal: string | null): Promise<Omit<SiteState, 'image_id' | 'changes'>>;
}

// ---------------------------------------------------------------------------------------------------------------
// Postmill (PostgreSQL inside the image). Table and column names: Postmill's entity classes at 8cc13eb9 (2023-06);
// database name, superuser access over the local socket and the row counts expected: ServiceNow/webarena-verified@6473f72,
// dev/environments/docker/sites/reddit/scripts/90_verify.sh and 60_cleanup.sh, which maintain the same image.

export const POSTMILL_PROBES = {
  id: 'postmill-probes/1',
  database: 'postmill', os_user: 'postgres',
  counted: ['users', 'forums', 'submissions', 'comments', 'forum_subscriptions', 'submission_votes', 'comment_votes'],
  not_business: ['doctrine_migration_versions', 'migration_versions', 'rememberme_token'],
  volatile: { users: ['last_seen'], submissions: ['search_doc'], comments: ['search_doc'] } as Record<string, string[]>,
  redacted: ['password', 'email', 'normalized_email', 'registration_ip', 'ip'],
  schema: "SELECT coalesce(json_agg(c.table_name || '.' || c.column_name || ':' || c.data_type ORDER BY c.table_name, c.column_name), '[]'::json) FROM information_schema.columns c WHERE c.table_schema = 'public'"
} as const;

const literal = (s: string) => `'${s.replace(/'/g, "''")}'`;
const list = (items: readonly string[]) => `ARRAY[${items.map(literal).join(',')}]::text[]`;
const rows = (select: string) => `SELECT coalesce(json_agg(t), '[]'::json) FROM (${select}) t`;

export const POSTMILL_SQL = {
  install: `CREATE SCHEMA wm_audit;
CREATE TABLE wm_audit.log (seq bigserial PRIMARY KEY, tbl text NOT NULL, op text NOT NULL, before jsonb, after jsonb);
CREATE FUNCTION wm_audit.clean(j jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $wm$ SELECT (j - ${list(POSTMILL_PROBES.redacted)}) || jsonb_build_object('_redacted', md5((SELECT string_agg(coalesce(j->>k, ''), '|' ORDER BY k) FROM unnest(${list(POSTMILL_PROBES.redacted)}) k))) $wm$;
CREATE FUNCTION wm_audit.keep() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $wm$ BEGIN INSERT INTO wm_audit.log(tbl, op, before, after) VALUES (TG_TABLE_NAME, TG_OP, CASE WHEN TG_OP <> 'INSERT' THEN wm_audit.clean(to_jsonb(OLD)) END, CASE WHEN TG_OP <> 'DELETE' THEN wm_audit.clean(to_jsonb(NEW)) END); RETURN NULL; END $wm$;
DO $wm$ DECLARE t text; BEGIN FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> ALL (${list(POSTMILL_PROBES.not_business)}) LOOP EXECUTE format('CREATE TRIGGER wm_audit AFTER INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE PROCEDURE wm_audit.keep()', t); END LOOP; END $wm$;`,
  position: 'SELECT coalesce(max(seq), 0) FROM wm_audit.log',
  changes: (position: number) => `SELECT coalesce(json_agg(t ORDER BY t.seq), '[]'::json) FROM (SELECT a.seq, a.tbl, a.op, a.before, a.after, (SELECT u.username FROM public.users u WHERE u.id = (coalesce(a.after, a.before)->>'user_id')::bigint) AS user_name, (SELECT f.name FROM public.forums f WHERE f.id = (coalesce(a.after, a.before)->>'forum_id')::bigint) AS forum_name FROM wm_audit.log a WHERE a.seq > ${position}) t`,
  counts: `SELECT json_build_object(${POSTMILL_PROBES.counted.map(t => `'${t}', (SELECT count(*) FROM public.${t})`).join(', ')})`
};

const FORUM_POSTS = (forum: string) => `FROM public.submissions s JOIN public.forums f ON f.id = s.forum_id JOIN public.users u ON u.id = s.user_id WHERE lower(f.name) = lower(${literal(forum)}) AND s.visibility = 'visible'`;
const LATEST = (forum: string, limit: number) => `SELECT s.id, f.name AS forum, u.username AS author, s."timestamp" AT TIME ZONE 'UTC' AS created_at ${FORUM_POSTS(forum)} ORDER BY s."timestamp" DESC, s.id DESC LIMIT ${limit}`;

/** The SQL of one fact. "Hot" is the order of Postmill's own hot listing (sticky, ranking, id), first page. */
export function factSql(f: FactRequest, principal: string | null): string {
  const me = literal(principal ?? '');
  switch (f.fact) {
    case 'principal': return rows(`SELECT u.username, u.biography FROM public.users u WHERE u.username = ${me}`);
    case 'principal_subscriptions': return rows(`SELECT u.username, f.name AS forum FROM public.forum_subscriptions s JOIN public.users u ON u.id = s.user_id JOIN public.forums f ON f.id = s.forum_id WHERE u.username = ${me} ORDER BY f.name`);
    case 'latest_submissions': return rows(LATEST(f.forum, 2));
    case 'negative_comments_of_latest_author': return rows(`SELECT c.id, c.submission_id, l.author, c.net_score FROM (${LATEST(f.forum, 1)}) l JOIN public.users u ON u.username = l.author JOIN public.comments c ON c.user_id = u.id WHERE c.net_score < 0 AND c.visibility = 'visible' ORDER BY c.id`);
    case 'hot_submissions': return rows(`SELECT s.id, f.name AS forum ${FORUM_POSTS(f.forum)} ORDER BY s.sticky DESC, s.ranking DESC, s.id DESC LIMIT ${f.limit}`);
    case 'submissions': return rows(`SELECT s.id, f.name AS forum, u.username AS author, s."timestamp" AT TIME ZONE 'UTC' AS created_at FROM public.submissions s JOIN public.forums f ON f.id = s.forum_id JOIN public.users u ON u.id = s.user_id WHERE s.id IN (${f.ids.map(Number).join(',')}) ORDER BY s.id`);
  }
}

/** The name a fact is stored under. */
export const factName = (f: FactRequest) => f.fact;

type RawChange = { seq: number; tbl: string; op: string; before: Record<string, unknown> | null; after: Record<string, unknown> | null; user_name: string | null; forum_name: string | null };

/** One change-log row in business terms, or null when only columns the site changes by itself moved. */
export function businessChange(raw: RawChange): ChangeRow | null {
  const volatile = POSTMILL_PROBES.volatile[raw.tbl] ?? [];
  const keep = (row: Record<string, unknown> | null) => row && Object.fromEntries(Object.entries(row).filter(([k]) => !volatile.includes(k)));
  const before = keep(raw.before), after = keep(raw.after), row = (after ?? before)!;
  const columns = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])].filter(k => JSON.stringify(before?.[k]) !== JSON.stringify(after?.[k])).sort();
  if (!columns.length) return null;
  const subscription = raw.tbl === 'forum_subscriptions';
  const key = subscription ? `${raw.user_name}\0${raw.forum_name}` : raw.tbl === 'users' ? String(row.username) : row.id !== undefined ? String(row.id) : sha256(JSON.stringify(row)).slice(0, 16);
  return { seq: Number(raw.seq), table: subscription ? 'subscriptions' : raw.tbl, op: raw.op.toLowerCase() as ChangeRow['op'], key, columns, before, after };
}

export class PostmillDatabase implements SiteEvidence {
  constructor(private readonly exec: ExecIn) {}

  private async sql(text: string): Promise<string> {
    return (await this.exec(['psql', '-d', POSTMILL_PROBES.database, '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-c', text], { user: POSTMILL_PROBES.os_user })).trim();
  }
  private async json<T>(text: string): Promise<T> {
    const out = await this.sql(text);
    try { return JSON.parse(out) as T; } catch { throw new Error(`the site database answered ${JSON.stringify(out.slice(0, 80))}, not JSON`); }
  }

  async install(): Promise<void> { await this.sql(POSTMILL_SQL.install); }
  async position(): Promise<number> { return await this.json<number>(POSTMILL_SQL.position); }
  async changesSince(position: number): Promise<ChangeRow[]> {
    return (await this.json<RawChange[]>(POSTMILL_SQL.changes(position))).map(businessChange).filter((c): c is ChangeRow => c !== null);
  }
  async read(facts: readonly FactRequest[], principal: string | null): Promise<Omit<SiteState, 'image_id' | 'changes'>> {
    const schema = await this.json<string[]>(POSTMILL_PROBES.schema), counts = await this.json<Record<string, number>>(POSTMILL_SQL.counts);
    const found: Record<string, unknown> = {};
    for (const f of facts) found[factName(f)] = await this.json<unknown>(factSql(f, principal));
    return { schema_sha256: canonicalSha256(schema), principal, counts, facts: found };
  }
}

const READERS: Record<NonNullable<SiteSpec['evidence']>, (exec: ExecIn) => SiteEvidence> = { postmill: exec => new PostmillDatabase(exec) };
/** The reader a site's entry names, or null: no business evidence for this site yet. */
export const evidenceFor = (spec: SiteSpec, exec: ExecIn): SiteEvidence | null => spec.evidence ? READERS[spec.evidence](exec) : null;
