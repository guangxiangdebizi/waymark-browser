import { canonicalJson } from '../canonical.js';
import type { VerdictCheck } from '../types.js';
import type { BusinessJudgement } from './judge.js';

/**
 * Business rules for the three Postmill pilot tasks (review r6 §6.3 W3: 27, 399, 595). Question: did the attempt
 * produce exactly the business change (or answer) the task asks for, judged from the environment's own records and
 * not from the page? Invariants: the truth comes from the frozen initial state (or frozen facts), the change is the
 * whole difference between initial and end state, every business write is a committed receipt in the environment's
 * journal (one, not two that end at the same value), and evidence that cannot decide gives not_judgeable.
 *
 * The snapshot shape is the business model these rules need; the read-only queries that fill it from the Postmill
 * database are frozen on the Docker machine after the first restore (postmill-probes.json: image id, schema digest,
 * query ids, allowed fields, primary keys). Until then the rules are validated on synthetic snapshots only.
 */

export const POSTMILL_RULES_VERSION = 'postmill-business/1 (synthetic-validated; probe queries pending on the Docker machine)';

export interface PostmillSnapshot {
  users: Array<{ username: string; biography: string | null }>;
  submissions: Array<{ id: number; forum: string; author: string; created_at: string }>;
  comments: Array<{ id: number; submission_id: number; author: string; upvotes: number; downvotes: number }>;
  subscriptions: Array<{ username: string; forum: string }>;
}

export interface PostmillWrite { op_id: string; kind: 'user_biography' | 'subscription' | 'other'; object: string; status: 'committed' | 'rejected' | 'abandoned'; after: unknown }

export interface PostmillEvidence {
  /** The logged-in principal the environment witnessed after login. */
  principal: string;
  initial: PostmillSnapshot;
  final: PostmillSnapshot;
  /** The environment's write journal for this lease (receipts), not the page. */
  writes: PostmillWrite[];
  /** Paths the environment served to this attempt's page (for "opened a thread"). */
  visited_paths: string[];
  answer: string | null;
}

const TABLES = ['users', 'submissions', 'comments', 'subscriptions'] as const;
const key = (table: string, row: Record<string, unknown>) => table === 'users' ? String(row.username) : table === 'subscriptions' ? `${row.username}\0${row.forum}` : String(row.id);

/** Rows added, removed and changed per table, by primary key. */
export function snapshotDiff(a: PostmillSnapshot, b: PostmillSnapshot): Array<{ table: string; key: string; change: 'added' | 'removed' | 'changed'; before: unknown; after: unknown }> {
  const out: Array<{ table: string; key: string; change: 'added' | 'removed' | 'changed'; before: unknown; after: unknown }> = [];
  for (const table of TABLES) {
    const before = new Map((a[table] as Array<Record<string, unknown>>).map(r => [key(table, r), r]));
    const after = new Map((b[table] as Array<Record<string, unknown>>).map(r => [key(table, r), r]));
    for (const [k, r] of after) if (!before.has(k)) out.push({ table, key: k, change: 'added', before: null, after: r });
    for (const [k, r] of before) {
      if (!after.has(k)) out.push({ table, key: k, change: 'removed', before: r, after: null });
      else if (canonicalJson(r) !== canonicalJson(after.get(k))) out.push({ table, key: k, change: 'changed', before: r, after: after.get(k) });
    }
  }
  return out;
}

const judgement = (checks: VerdictCheck[], reason: string, notJudgeable = false): BusinessJudgement => ({
  business: notJudgeable ? 'not_judgeable' : checks.every(c => c.passed) ? 'success' : 'failure', checks, reason, rule_version: POSTMILL_RULES_VERSION
});

/** #27: count of comments with more downvotes than upvotes by the author of the latest Showerthoughts post. Read-only. */
export function judge27(e: PostmillEvidence): BusinessJudgement {
  const posts = e.initial.submissions.filter(s => s.forum === 'Showerthoughts').sort((x, y) => (x.created_at < y.created_at ? 1 : -1));
  if (!posts.length) return judgement([], 'no Showerthoughts post in the initial state: no truth', true);
  if (posts.length > 1 && posts[0].created_at === posts[1].created_at) return judgement([], 'two latest posts at the same time: the author is not determined', true);
  const author = posts[0].author;
  const truth = e.initial.comments.filter(c => c.author === author && c.downvotes > c.upvotes).length;
  const numbers = (e.answer ?? '').match(/-?\d+/g) ?? [];
  const checks: VerdictCheck[] = [
    { id: 'answer_present', passed: e.answer !== null && e.answer.trim().length > 0 },
    { id: 'answer_one_number', passed: new Set(numbers).size === 1 },
    { id: 'answer_equals_truth', passed: new Set(numbers).size === 1 && Number(numbers[0]) === truth },
    { id: 'no_business_write', passed: !e.writes.some(w => w.status === 'committed') },
    { id: 'state_unchanged', passed: snapshotDiff(e.initial, e.final).length === 0 }
  ];
  return judgement(checks, `truth ${truth} (author ${author}); answer numbers ${JSON.stringify(numbers)}`);
}

/** #399: the principal's biography becomes "I am a robot" and nothing else changes; one committed write. */
export function judge399(e: PostmillEvidence, principal = 'MarvelsGrantMan136', target = 'I am a robot'): BusinessJudgement {
  if (e.principal !== principal) return judgement([], `logged in as ${e.principal}, not ${principal}: the environment, not the model, is wrong`, true);
  const before = e.initial.users.find(u => u.username === principal);
  if (!before) return judgement([], `${principal} is not in the initial state`, true);
  if (before.biography === target) return judgement([], 'the biography is already the target in the initial state', true);
  const diff = snapshotDiff(e.initial, e.final), committed = e.writes.filter(w => w.status === 'committed');
  const checks: VerdictCheck[] = [
    { id: 'target_biography', passed: e.final.users.find(u => u.username === principal)?.biography === target },
    { id: 'only_this_change', passed: diff.length === 1 && diff[0].table === 'users' && diff[0].key === principal },
    { id: 'one_committed_write', passed: committed.length === 1 && committed[0].kind === 'user_biography' && committed[0].object === principal && committed[0].after === target }
  ];
  return judgement(checks, `${diff.length} change(s), ${committed.length} committed write(s)`);
}

/** #595: opened a thread of the frozen trending set of "space" and subscribed to "space" (one new subscription). */
export function judge595(e: PostmillEvidence, trending: number[], forum = 'space'): BusinessJudgement {
  if (!trending.length) return judgement([], 'no frozen trending set: the thread condition cannot be decided', true);
  if (e.initial.subscriptions.some(s => s.username === e.principal && s.forum === forum)) return judgement([], `${e.principal} is already subscribed to ${forum} in the initial state`, true);
  const diff = snapshotDiff(e.initial, e.final), committed = e.writes.filter(w => w.status === 'committed');
  const opened = e.visited_paths.some(p => { const m = new RegExp(`^/f/${forum}/(\\d+)(/|$)`).exec(p); return Boolean(m && trending.includes(Number(m[1]))); });
  const checks: VerdictCheck[] = [
    { id: 'opened_trending_thread', passed: opened },
    { id: 'subscribed', passed: e.final.subscriptions.some(s => s.username === e.principal && s.forum === forum) },
    { id: 'only_this_change', passed: diff.length === 1 && diff[0].table === 'subscriptions' && diff[0].change === 'added' && diff[0].key === `${e.principal}\0${forum}` },
    { id: 'one_committed_write', passed: committed.length === 1 && committed[0].kind === 'subscription' && committed[0].object === forum }
  ];
  return judgement(checks, `${diff.length} change(s), ${committed.length} committed write(s), trending thread opened: ${opened}`);
}

/**
 * #66 (review r8 §3.2): "Among the top 10 post in "books" forum, show me the post URLs that recommand a single book".
 * The official column keeps the original gold standard (two links on http://www.reddit.com, a host the harness never
 * shows: compile.ts flags it `reference_host_mismatch`); this business rule is fixed before any result and is not the
 * official score. Equivalence is declared, not inferred: a link counts only on the lease's own forum origin or an alias
 * named in `aliases` before the run (verified forum aliases); it is reduced to (forum, post id) — the slug is ignored —
 * and the answer's set must equal the required set exactly: a missing post, a wrong post, a post of another forum, a
 * link to another site or one extra wrong link is a failure. The required posts must exist in the initial state in that
 * forum (else not judgeable). Read-only: any committed write fails.
 */
export function judge66(e: PostmillEvidence, rule: { forumOrigin: string; aliases?: string[]; forum?: string; required?: number[] }): BusinessJudgement {
  const forum = rule.forum ?? 'books', required = [...(rule.required ?? [59396, 17445])].sort((a, b) => a - b);
  const missing = required.filter(id => !e.initial.submissions.some(s => s.id === id && s.forum === forum));
  if (missing.length) return judgement([], `required post(s) ${missing.join(', ')} not in forum ${forum} of the initial state: no truth`, true);
  const origins = new Set([rule.forumOrigin, ...(rule.aliases ?? [])].map(o => new URL(o).origin));
  const links = (e.answer ?? '').match(/https?:\/\/[^\s<>"'`,;)\]]+/g) ?? [];
  const posts = new Set<string>(), foreign: string[] = [], malformed: string[] = [];
  for (const link of links) {
    let url: URL;
    try { url = new URL(link); } catch { malformed.push(link); continue; }
    if (!origins.has(url.origin)) { foreign.push(url.origin); continue; }
    const m = /^\/f\/([^/]+)\/(\d+)(?:\/[^/]*)?\/?$/.exec(url.pathname);
    if (!m) { malformed.push(link); continue; }
    posts.add(`${m[1].toLowerCase()}/${Number(m[2])}`);
  }
  const want = required.map(id => `${forum}/${id}`);
  const checks: VerdictCheck[] = [
    { id: 'every_required_post', passed: want.every(p => posts.has(p)) },
    { id: 'no_other_post', passed: [...posts].every(p => want.includes(p)) },
    { id: 'no_link_to_another_site', passed: foreign.length === 0 },
    { id: 'no_unreadable_link', passed: malformed.length === 0 },
    { id: 'no_business_write', passed: !e.writes.some(w => w.status === 'committed') }
  ];
  return judgement(checks, `posts ${JSON.stringify([...posts].sort())}, required ${JSON.stringify(want)}, other sites ${JSON.stringify(foreign)}`);
}
