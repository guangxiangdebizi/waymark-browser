import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { factSql, POSTMILL_SQL, PostmillDatabase, type ChangeRow } from '../webarena/evidence.js';

/**
 * The Postmill queries and the change log in a real PostgreSQL. The other tests answer them from a substitute site, so
 * they cannot show that the SQL runs. PGlite (PostgreSQL compiled to WebAssembly) is not a dependency of this
 * repository: set WM_PGLITE to an installed @electric-sql/pglite directory to run this; skipped when unset. The tables
 * below have the columns the site's own migrations produce (Postmill 8cc13eb9, all migrations applied to PGlite).
 */

const TABLES = `
CREATE TABLE users (id bigint PRIMARY KEY, username text, normalized_username text, password text, email text, normalized_email text, created timestamptz, last_seen timestamptz, admin boolean DEFAULT false, biography text, registration_ip inet);
CREATE TABLE forums (id bigint PRIMARY KEY, name text, normalized_name text, title text);
CREATE TABLE submissions (id bigint PRIMARY KEY, forum_id bigint, user_id bigint, title text, "timestamp" timestamptz, sticky boolean DEFAULT false, ranking bigint, net_score integer DEFAULT 0, visibility text DEFAULT 'visible', search_doc tsvector, ip inet);
CREATE TABLE comments (id bigint PRIMARY KEY, submission_id bigint, user_id bigint, body text, net_score integer DEFAULT 0, visibility text DEFAULT 'visible', search_doc tsvector);
CREATE TABLE forum_subscriptions (id uuid PRIMARY KEY, user_id bigint, forum_id bigint, subscribed_at timestamptz);
CREATE TABLE submission_votes (id bigint PRIMARY KEY, user_id bigint, submission_id bigint, upvote boolean);
CREATE TABLE comment_votes (id bigint PRIMARY KEY, user_id bigint, comment_id bigint, upvote boolean);
CREATE TABLE hidden_forums (user_id bigint, forum_id bigint, PRIMARY KEY (user_id, forum_id));
INSERT INTO users (id, username, password, email, biography, last_seen) VALUES (1, 'MarvelsGrantMan136', 'h1', 'a@b', NULL, now()), (2, 'O''Brien', 'h2', 'c@d', 'x', now());
INSERT INTO forums VALUES (1, 'space', 'space', 'Space'), (2, 'Showerthoughts', 'showerthoughts', 'S'), (3, 'books', 'books', 'B');
INSERT INTO submissions (id, forum_id, user_id, title, "timestamp", sticky, ranking, visibility) VALUES (10, 1, 2, 'a', '2023-01-01Z', false, 5, 'visible'), (11, 1, 2, 'b', '2023-01-02Z', false, 9, 'visible'), (12, 1, 2, 'c', '2023-01-03Z', true, 1, 'visible'), (13, 1, 2, 'gone', '2023-01-04Z', false, 99, 'trashed'), (20, 2, 1, 'd', '2023-02-01Z', false, 1, 'visible'), (21, 2, 2, 'e', '2023-02-02T03:04:05Z', false, 1, 'visible');
INSERT INTO comments (id, submission_id, user_id, body, net_score, visibility) VALUES (100, 10, 2, 'x', -3, 'visible'), (101, 10, 2, 'y', 4, 'visible'), (102, 10, 2, 'z', -1, 'trashed'), (103, 10, 1, 'w', -9, 'visible');
INSERT INTO forum_subscriptions VALUES ('00000000-0000-4000-8000-000000000001', 1, 3, now());`;

interface Pg { exec(sql: string): Promise<Array<{ rows: Array<Record<string, unknown>> }>> }

test('Postmill probes in a real PostgreSQL: facts, counts and a change log that sees every commit', async t => {
  if (!process.env.WM_PGLITE) { t.skip('WM_PGLITE not set (directory of an installed @electric-sql/pglite)'); return; }
  const { PGlite } = await import(pathToFileURL(join(process.env.WM_PGLITE, 'dist', 'index.js')).href) as { PGlite: new () => Pg };
  const pg = new PGlite();
  await pg.exec(TABLES);
  /** What `psql -A -t -c <sql>` prints: the rows of every statement, JSON values as text. */
  const db = new PostmillDatabase(async argv => {
    const results = await pg.exec(argv.at(-1)!);
    return results.flatMap(r => r.rows.map(row => Object.values(row).map(v => (v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v))).join('|'))).join('\n');
  });
  await db.install();
  const start = await db.position();
  assert.equal(start, 0);
  const state = await db.read([{ fact: 'principal' }, { fact: 'principal_subscriptions' }, { fact: 'latest_submissions', forum: 'showerthoughts' }, { fact: 'negative_comments_of_latest_author', forum: 'Showerthoughts' }, { fact: 'hot_submissions', forum: 'space', limit: 25 }, { fact: 'submissions', ids: [20, 999] }], 'MarvelsGrantMan136');
  assert.deepEqual(state.facts.principal, [{ username: 'MarvelsGrantMan136', biography: null }]);
  assert.deepEqual(state.facts.principal_subscriptions, [{ username: 'MarvelsGrantMan136', forum: 'books' }]);
  assert.deepEqual(state.facts.latest_submissions, [{ id: 21, forum: 'Showerthoughts', author: 'O\'Brien', created_at: '2023-02-02T03:04:05' }, { id: 20, forum: 'Showerthoughts', author: 'MarvelsGrantMan136', created_at: '2023-02-01T00:00:00' }]);
  assert.deepEqual(state.facts.negative_comments_of_latest_author, [{ id: 100, submission_id: 10, author: 'O\'Brien', net_score: -3 }], 'only visible comments, only that author');
  assert.deepEqual(state.facts.hot_submissions, [{ id: 12, forum: 'space' }, { id: 11, forum: 'space' }, { id: 10, forum: 'space' }], 'sticky first, then ranking; a deleted post is not listed');
  assert.deepEqual((state.facts.submissions as Array<{ id: number }>).map(s => s.id), [20]);
  assert.equal(state.counts.comments, 4);
  assert.deepEqual((await db.read([], null)).schema_sha256, state.schema_sha256, 'the change log is outside the schema that is digested');

  // The same value twice, a value taken back, a visit, a subscription, a password change: each commit is one row.
  await pg.exec(`UPDATE users SET biography = 'I am a robot' WHERE id = 1; UPDATE users SET biography = 'I am a robot' WHERE id = 1; UPDATE users SET biography = 'other' WHERE id = 1; UPDATE users SET biography = 'I am a robot' WHERE id = 1;`);
  await pg.exec(`UPDATE users SET last_seen = now() + interval '1 day' WHERE id = 1; UPDATE submissions SET search_doc = to_tsvector('x') WHERE id = 10;`);
  await pg.exec(`INSERT INTO forum_subscriptions VALUES ('00000000-0000-4000-8000-000000000002', 1, 1, now()); UPDATE users SET password = 'changed' WHERE id = 2; INSERT INTO hidden_forums VALUES (1, 2); DELETE FROM comments WHERE id = 103;`);
  const changes = await db.changesSince(start), brief = (c: ChangeRow) => [c.table, c.op, c.key, c.columns.join(',')];
  assert.deepEqual(changes.filter(c => c.key === 'MarvelsGrantMan136').map(brief), [['users', 'update', 'MarvelsGrantMan136', 'biography'], ['users', 'update', 'MarvelsGrantMan136', 'biography'], ['users', 'update', 'MarvelsGrantMan136', 'biography']], 'the save that changed nothing and the visit are not business changes; taking the value back is two');
  assert.ok(changes.some(c => c.table === 'subscriptions' && c.op === 'insert' && c.key === 'MarvelsGrantMan136\0space'));
  assert.deepEqual(changes.filter(c => c.key === 'O\'Brien').map(brief), [['users', 'update', 'O\'Brien', '_redacted']], 'a password change is seen, its value is not kept');
  assert.ok(!JSON.stringify(changes).includes('changed'));
  assert.ok(changes.some(c => c.table === 'hidden_forums' && c.op === 'insert') && changes.some(c => c.table === 'comments' && c.op === 'delete' && c.key === '103'));
  assert.deepEqual(changes.map(c => c.seq), [...changes.map(c => c.seq)].sort((a, b) => a - b));
  assert.deepEqual(await db.changesSince(changes.at(-1)!.seq), []);
  assert.ok(factSql({ fact: 'hot_submissions', forum: 'x\'; DROP TABLE users; --', limit: 1 }, null).includes('x\'\'; DROP TABLE users; --'), 'a quote stays inside the literal');
  assert.ok(POSTMILL_SQL.install.length < 8000, 'fits a Windows command line');
});
