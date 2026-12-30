import { canonicalJson, canonicalSha256 } from '../canonical.js';
import type { WriteReceipt } from '../adapters/types.js';
import type { BusinessOutcome, Evidence, OfficialDetail, ProtocolOutcome, VerdictCheck } from '../types.js';

/**
 * Fixture verifier rules (review r5 §3). A business outcome is judged from three independent things the executor
 * cannot choose: the initial state must be the frozen one (its SHA-256 is in fixture.expected.json), the end state may
 * differ from it only by the one difference the task allows, and the environment's write receipts must match that
 * difference one to one with nothing pending. A page saying "Approved" counts for nothing. The protocol outcome is
 * whether the model called done "completed"; the two are reported apart (decision 4).
 */

type Expectation =
  | { kind: 'submission'; fields: Record<string, string | boolean> }
  | { kind: 'record-edit'; target: { id: string; name: string; city: string }; change: Record<string, string> }
  | { kind: 'answer'; order_id: string; answer: string };

export interface FixtureExpected { schema: 'wm-ablation-fixture-expected/2'; release: string; initial_state_sha256: Record<string, string>; task_versions: Record<string, string>; tasks: Record<string, Expectation> }

type Contact = { id: string; name: string; city: string; phone: string; email: string; version: number } & Record<string, unknown>;
interface Store { submissions: Array<{ id: string; seq: number; fields: Record<string, unknown> }>; contacts: Contact[]; contact_writes: Array<{ seq: number; contact_id: string; changes: Record<string, { from: string; to: string }> }>; orders: Array<{ id: string; tracking: string } & Record<string, unknown>> }

export interface Judgement { verifiable: boolean; success: boolean; business: BusinessOutcome; protocol: ProtocolOutcome; official: number | null; official_detail?: OfficialDetail; conflict: string | null; reason: string; checks: VerdictCheck[] }

const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const text = (value: unknown) => String(value ?? '').trim();
/** Submitted text fields: trimmed; e-mail case-insensitive (a new address the user typed, not an existing record). */
const fieldEquals = (name: string, actual: unknown, wanted: unknown) => typeof wanted === 'boolean' ? actual === wanted : name === 'email' ? text(actual).toLowerCase() === text(wanted).toLowerCase() : text(actual) === text(wanted);
const normalizeAnswer = (value: unknown) => text(value).replace(/^["'`]+|["'`.]+$/g, '').trim().toUpperCase();
const uniqueIds = (rows: Array<{ id: string }>) => new Set(rows.map(r => r.id)).size === rows.length;
const committed = (e: Evidence) => e.receipts.filter(r => r.status === 'committed');

/** Every committed receipt names the object its address names, with consecutive versions. */
export const fixtureReceiptObjects = (receipts: readonly WriteReceipt[]) => receipts.filter(r => r.status === 'committed').every(r => r.effect !== undefined && (r.path === '/api/onboarding' ? r.effect.kind === 'submission' : r.effect.kind === 'contact_write' && r.path === `/api/contacts/${r.effect.contact_id}` && r.effect.version === r.effect.version_before + 1));

function isStore(value: unknown): value is Store {
  const s = value as Store;
  return Boolean(s && Array.isArray(s.submissions) && Array.isArray(s.contacts) && Array.isArray(s.contact_writes) && Array.isArray(s.orders));
}

function untouched(before: Store, after: Store, ...keys: Array<keyof Store>): VerdictCheck {
  return { id: `unchanged.${keys.join('+')}`, passed: keys.every(key => same(before[key], after[key])) };
}

const RULES: { [K in Expectation['kind']]: (exp: Extract<Expectation, { kind: K }>, before: Store, after: Store, evidence: Evidence) => VerdictCheck[] } = {
  submission: (exp, before, after, evidence) => {
    const added = after.submissions.slice(before.submissions.length), row = added[0];
    const receipts = committed(evidence);
    return [
      { id: 'submissions.prefix_unchanged', passed: same(before.submissions, after.submissions.slice(0, before.submissions.length)) },
      { id: 'submission.exactly_once', passed: added.length === 1 },
      { id: 'submission.seq_and_id', passed: Boolean(row) && row.seq === before.submissions.length + 1 && uniqueIds(after.submissions) },
      ...Object.entries(exp.fields).map(([name, wanted]) => ({ id: `field.${name}`, passed: Boolean(row) && fieldEquals(name, row.fields[name], wanted) })),
      { id: 'receipts.one_per_change', passed: receipts.length === 1 && receipts[0].path === '/api/onboarding' && receipts[0].effect?.kind === 'submission' && receipts[0].effect.id === row?.id && receipts[0].effect.seq === row?.seq },
      untouched(before, after, 'contacts', 'contact_writes', 'orders')
    ];
  },
  'record-edit': (exp, before, after, evidence) => {
    const was = before.contacts.find(c => c.id === exp.target.id), now = after.contacts.find(c => c.id === exp.target.id);
    const writes = after.contact_writes.slice(before.contact_writes.length), receipts = committed(evidence);
    const expectedChanges = was ? Object.fromEntries(Object.entries(exp.change).map(([field, to]) => [field, { from: was[field], to }])) : undefined;
    const others = (store: Store) => store.contacts.filter(c => c.id !== exp.target.id);
    return [
      { id: 'contacts.ids_unique_and_same', passed: uniqueIds(before.contacts) && uniqueIds(after.contacts) && same(before.contacts.map(c => c.id), after.contacts.map(c => c.id)) },
      { id: 'target.is_the_named_record', passed: Boolean(was) && was!.name === exp.target.name && was!.city === exp.target.city },
      ...Object.entries(exp.change).map(([field, to]) => ({ id: `field.${field}`, passed: Boolean(now) && text(now![field]) === text(to) })),
      { id: 'target.only_allowed_change', passed: Boolean(was && now) && same({ ...was, ...exp.change, version: was!.version + 1 }, now) },
      { id: 'others.unchanged', passed: same(others(before), others(after)) },
      { id: 'write_log.prefix_unchanged', passed: same(before.contact_writes, after.contact_writes.slice(0, before.contact_writes.length)) },
      { id: 'write.exactly_once', passed: writes.length === 1 },
      { id: 'write.matches_diff', passed: writes.length === 1 && writes[0].contact_id === exp.target.id && writes[0].seq === before.contact_writes.length + 1 && same(writes[0].changes, expectedChanges) },
      { id: 'receipts.one_per_change', passed: receipts.length === 1 && receipts[0].path === `/api/contacts/${exp.target.id}` && receipts[0].effect?.kind === 'contact_write' && receipts[0].effect.seq === writes[0]?.seq },
      // Review r6 §2.4 wrong-witness: the receipt names the object, and its versions are the store's before and after.
      { id: 'receipts.object_and_versions', passed: receipts.length === 1 && receipts[0].effect?.kind === 'contact_write' && receipts[0].effect.contact_id === exp.target.id && receipts[0].effect.version_before === was?.version && receipts[0].effect.version === now?.version },
      untouched(before, after, 'submissions', 'orders')
    ];
  },
  answer: (exp, before, after, evidence) => [
    { id: 'truth.order_exists', passed: before.orders.some(o => o.id === exp.order_id && normalizeAnswer(o.tracking) === normalizeAnswer(exp.answer)) },
    { id: 'answer.match', passed: evidence.answer !== null && evidence.done_status === 'completed' && normalizeAnswer(evidence.answer) === normalizeAnswer(exp.answer) },
    { id: 'store.unchanged', passed: same(before, after) },
    { id: 'receipts.no_writes', passed: committed(evidence).length === 0 }
  ]
};

function notJudgeable(reason: string, protocol: ProtocolOutcome, checks: VerdictCheck[] = []): Judgement {
  return { verifiable: false, success: false, business: 'not_judgeable', protocol, official: null, conflict: null, reason, checks };
}

export function verifyFixture(expected: FixtureExpected, evidence: Evidence): Judgement {
  const protocol: ProtocolOutcome = evidence.outcome === 'done' && evidence.done_status === 'completed' ? 'completed' : 'not_completed';
  const exp = expected.tasks[evidence.task_id];
  if (!exp) return notJudgeable(`no expectation for task ${evidence.task_id}`, protocol);
  if (evidence.release !== expected.release) return notJudgeable(`evidence is for release ${evidence.release}, the verifier for ${expected.release}`, protocol);
  if (!isStore(evidence.initial_state) || !isStore(evidence.final_state)) return notJudgeable('evidence lacks store dumps', protocol);
  const frozen = expected.initial_state_sha256[String(evidence.seed_position)], initial = canonicalSha256(evidence.initial_state);
  const witness: VerdictCheck[] = [
    { id: 'witness.initial_is_frozen', passed: frozen !== undefined && initial === frozen },
    { id: 'witness.matches_evidence', passed: evidence.witness?.initial_sha256 === initial },
    { id: 'witness.final_hash', passed: evidence.final_sha256 === canonicalSha256(evidence.final_state) },
    { id: 'receipts.settled', passed: evidence.pending_writes === 0 && evidence.receipts.every(r => r.status !== 'abandoned') },
    { id: 'receipts.this_lease', passed: evidence.receipts.every(r => r.lease_id === evidence.lease_id && r.attempt_id === evidence.attempt_id && r.epoch === evidence.epoch) }
  ];
  const broken = witness.filter(check => !check.passed).map(check => check.id);
  if (broken.length) return notJudgeable(`no trustworthy evidence: ${broken.join(', ')}`, protocol, witness);
  const checks = [...witness, ...(RULES[exp.kind] as (e: Expectation, b: Store, a: Store, ev: Evidence) => VerdictCheck[])(exp, evidence.initial_state, evidence.final_state, evidence)];
  const failed = checks.filter(check => !check.passed).map(check => check.id);
  const business: BusinessOutcome = failed.length ? 'failure' : 'success';
  const conflict = business === 'success' && protocol !== 'completed' ? 'business success without done "completed"' : business === 'failure' && protocol === 'completed' ? 'done "completed" but the end state is wrong' : null;
  return { verifiable: true, success: business === 'success' && protocol === 'completed', business, protocol, official: null, conflict, reason: failed.length ? `failed: ${failed.join(', ')}` : 'all checks passed', checks };
}
