import type { SiteRecord, WriteReceipt } from '../adapters/types.js';
import type { ChangeRow, FactRequest, SiteState } from './evidence.js';
import type { BusinessJudgement } from './judge.js';
import { judge27, judge399, judge595, judge66, POSTMILL_RULES_VERSION, type PostmillEvidence, type PostmillSnapshot, type PostmillWrite } from './postmill.js';
import type { RawTask, Site } from './rawManifest.js';

/**
 * Which business rule judges which task (review r6 §6.3 W3), as a table. Question: can the business outcome of this
 * task be decided from the environment's own records, and from which facts? A rule is written for a template, not for a
 * task: the values come from the task's own public instantiation. A task without a rule has no business outcome; that is
 * a missing dependency of the task (it stays in the plan), never a failure and never a guess.
 */

export const RULES_VERSION = `webarena-rules/1+${POSTMILL_RULES_VERSION}`;

/** The state one site had at the start and at the end, as the environment sealed it. */
export interface SiteStates { schema: 'wm-site-state/1'; sites: Partial<Record<Site, SiteState>> }

export interface RuleInput { initial: SiteState; final: SiteState; receipts: WriteReceipt[]; site: SiteRecord; answer: string | null }

export interface BusinessRule {
  id: string;
  site: Site;
  /** The template texts it covers, or single task ids when the truth is one task's own. */
  templates?: string[];
  tasks?: number[];
  facts(task: RawTask): FactRequest[];
  judge(e: PostmillEvidence, task: RawTask, x: RuleInput): BusinessJudgement;
}

const text = (task: RawTask, key: string): string => {
  const v = task.instantiation_dict[key];
  if (typeof v !== 'string' || !v) throw new Error(`task ${task.task_id}: no ${key} in its instantiation`);
  return v;
};
const HOT_PAGE = 25;
const REQUIRED_66 = [17445, 59396];

export const RULES: readonly BusinessRule[] = [
  {
    id: 'count-negative-comments', site: 'reddit',
    templates: ['Tell me the count of comments that have received more downvotes than upvotes for the user who made the latest post on the {{forum}} forum.'],
    facts: t => [{ fact: 'principal' }, { fact: 'latest_submissions', forum: text(t, 'forum') }, { fact: 'negative_comments_of_latest_author', forum: text(t, 'forum') }],
    judge: (e, t) => judge27(e, text(t, 'forum'))
  },
  {
    id: 'set-own-biography', site: 'reddit', templates: ['Change my reddit bio to "{{content}}"'],
    facts: () => [{ fact: 'principal' }],
    judge: (e, t) => judge399(e, e.principal, text(t, 'content'))
  },
  {
    id: 'open-hot-thread-and-subscribe', site: 'reddit', templates: ['Open the thread of a trending post on the forum "{{subreddit}}" and subscribe.'],
    facts: t => [{ fact: 'principal' }, { fact: 'principal_subscriptions' }, { fact: 'hot_submissions', forum: text(t, 'subreddit'), limit: HOT_PAGE }],
    judge: (e, t, x) => judge595(e, ((x.initial.facts.hot_submissions ?? []) as Array<{ id: number }>).map(s => Number(s.id)), text(t, 'subreddit'))
  },
  {
    id: 'book-post-links', site: 'reddit', tasks: [66],
    facts: () => [{ fact: 'principal' }, { fact: 'submissions', ids: REQUIRED_66 }],
    judge: (e, _t, x) => judge66(e, { forumOrigin: x.site.origins.reddit, required: REQUIRED_66 })
  }
];

export const ruleFor = (task: RawTask): BusinessRule | null => RULES.find(r => r.tasks?.includes(task.task_id) || r.templates?.includes(task.intent_template)) ?? null;

type Rows<T> = T[] | undefined;
const snapshot = (s: SiteState): PostmillSnapshot => ({
  users: (s.facts.principal as Rows<PostmillSnapshot['users'][number]>) ?? [],
  submissions: (s.facts.latest_submissions as Rows<PostmillSnapshot['submissions'][number]>) ?? (s.facts.submissions as Rows<PostmillSnapshot['submissions'][number]>) ?? [],
  comments: (s.facts.negative_comments_of_latest_author as Rows<PostmillSnapshot['comments'][number]>) ?? [],
  subscriptions: (s.facts.principal_subscriptions as Rows<PostmillSnapshot['subscriptions'][number]>) ?? []
});

/** One receipt in the rules' terms: what the change log says it did, not what its address suggests. */
function writeOf(r: WriteReceipt, changes: Map<number, ChangeRow>, done: Set<string>): PostmillWrite | null {
  if (r.effect?.kind !== 'site_write') return null;
  const rows = r.effect.changes.map(c => changes.get(c.seq)).filter((c): c is ChangeRow => c !== undefined);
  const base = { op_id: r.op_id ?? '', repeats: done.has(r.path) };
  if (r.status === 'no_effect') return { ...base, kind: 'other', object: r.path, status: 'no_effect', after: null };
  if (r.status !== 'committed') return null;
  done.add(r.path);
  const biography = rows.find(c => c.table === 'users' && c.columns.includes('biography')), subscription = rows.find(c => c.table === 'subscriptions' && c.op === 'insert');
  if (biography) return { ...base, repeats: false, kind: 'user_biography', object: biography.key, status: 'committed', after: biography.after?.biography ?? null };
  if (subscription) return { ...base, repeats: false, kind: 'subscription', object: subscription.key.split('\0')[1] ?? '', status: 'committed', after: true };
  return { ...base, repeats: false, kind: 'other', object: rows[0]?.table ?? r.path, status: 'committed', after: null };
}

export function postmillEvidence(x: RuleInput): PostmillEvidence {
  const changes = x.final.changes ?? [], bySeq = new Map(changes.map(c => [c.seq, c])), done = new Set<string>();
  return {
    principal: x.initial.principal ?? '', initial: snapshot(x.initial), final: snapshot(x.final), changes, answer: x.answer,
    writes: x.receipts.map(r => writeOf(r, bySeq, done)).filter((w): w is PostmillWrite => w !== null),
    visited_paths: x.site.documents.filter(d => d.site === 'reddit' && d.status === 200).map(d => d.path)
  };
}
