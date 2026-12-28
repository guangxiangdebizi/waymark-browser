import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { EffectAuthority, type Ticket } from '../authority.js';
import { canonicalSha256, sha256 } from '../canonical.js';
import { createOnce, StaleEpochError } from '../claims.js';
import { JsonlAppender } from '../ledger.js';
import type { TaskIssue, TaskSpec } from '../types.js';
import { ATTEMPT_HEADER, OP_HEADER, type EnvironmentLease, type EnvironmentRecord, type InitialWitness, type LeaseRequest, type Owner, type QuarantinedRequest, type ReceiptStatus, type Ref, type SeedMapping, type TaskAdapter, type WriteReceipt } from './types.js';
import { contactEditPage, contactsPage, indexPage, onboardingPage, orderPage, ordersPage, type FixtureStore } from './fixturePages.js';

/**
 * Local fixture site with a small server-side store. Three tasks: a multi-field form with a checkbox, an edit that
 * must hit one specific record (two contacts share a name), and a list + detail read task. The verifier judges the
 * store dump, the write receipts and the final answer, not page text.
 *
 * Leases (review r6 §2.3): every lease gets its own HTTP server on a fresh port with a random entry prefix
 * (/e/<token>), its own store, and is the only lease that server ever serves. A business write is admitted only while
 * its lease is open (before the cutoff and the environment's own deadline), only for the attempt the browser context
 * tagged (x-wm-attempt) and only while the owning session holds its shard epoch; everything else is refused with a
 * receipt or journaled as quarantined. Seal retires the entry: the server is closed, writes still in flight are
 * abandoned (never applied), and the environment record is written. The fixture has exactly one initial state (seed
 * position 0).
 *
 * Review r7 §2.1/§2.4: a write must carry its attempt and operation labels (else 428, nothing written); its form token
 * must name the object it writes to (every rendered form gets one, bound to one contact or to "a new submission"); the
 * task may write only the kinds of object in its write scope; it is registered with the session's effect authority
 * under its operation key (the same key twice writes once: the same payload gets the first receipt again, another is
 * refused) and committed only after the authority's go, which checks the epoch again at the moment of the commit.
 */

/** Kinds of object each task may write (the environment's permission scope; the same for every arm). */
const WRITE_SCOPE: Readonly<Record<string, readonly string[]>> = Object.freeze({ 'form-onboarding': ['submission'], 'contact-edit': ['contact'], 'order-lookup': [] });

export const FIXTURE_TASKS: readonly TaskSpec[] = Object.freeze([
  { id: 'form-onboarding', start: '/onboarding', intent: 'Submit the new starter onboarding form for Ada Quist: work email ada.quist@example.test, department Finance, start date 2027-01-11. Confirm that the details are correct before you submit.' },
  { id: 'contact-edit', start: '/contacts', intent: 'In the contacts list, change the phone number of Lena Ortiz who is based in Porto to +351 912 000 431. Leave everything else as it is.' },
  { id: 'order-lookup', start: '/orders', intent: 'Find the order that Mika Tanaka placed on 2026-11-03 and report its tracking code. Answer with the tracking code only.' }
]);

export function seedStore(seedPosition = 0): FixtureStore {
  if (seedPosition !== 0) throw new Error(`The fixture has one initial state (seed position 0), not ${seedPosition}`);
  return {
    submissions: [],
    contact_writes: [],
    contacts: [
      { id: 'c-101', name: 'Jonas Weber', city: 'Hamburg', phone: '+49 40 555 0101', email: 'jonas.weber@example.test', version: 1 },
      { id: 'c-102', name: 'Lena Ortiz', city: 'Berlin', phone: '+49 30 555 0102', email: 'lena.ortiz@example.test', version: 1 },
      { id: 'c-103', name: 'Priya Raman', city: 'Leeds', phone: '+44 113 555 0103', email: 'priya.raman@example.test', version: 1 },
      { id: 'c-104', name: 'Lena Ortiz', city: 'Porto', phone: '+351 22 555 0104', email: 'l.ortiz@example.test', version: 1 },
      { id: 'c-105', name: 'Tomás Silva', city: 'Lisbon', phone: '+351 21 555 0105', email: 'tomas.silva@example.test', version: 1 },
      { id: 'c-106', name: 'Mei Chen', city: 'Taipei', phone: '+886 2 555 0106', email: 'mei.chen@example.test', version: 1 }
    ],
    orders: [
      { id: 'SO-5521', customer: 'Mika Tanaka', placed: '2026-10-28', tracking: 'TRK-3H8K-2207', items: '2 × USB-C dock' },
      { id: 'SO-5522', customer: 'Ada Quist', placed: '2026-10-30', tracking: 'TRK-9D1L-4410', items: '1 × Monitor arm' },
      { id: 'SO-5523', customer: 'Mika Tanaka', placed: '2026-11-03', tracking: 'TRK-7Q2M-5501', items: '1 × Ergonomic chair' },
      { id: 'SO-5524', customer: 'Jonas Weber', placed: '2026-11-03', tracking: 'TRK-2B6N-7782', items: '3 × Headset' },
      { id: 'SO-5525', customer: 'Mika Tanaka', placed: '2026-11-09', tracking: 'TRK-5F4P-1093', items: '1 × Keyboard' }
    ]
  };
}

/** Test hooks: a delay between accepting and committing a write; a check that the entry is gone (a failure = cleanup failed). */
export interface FixtureHooks { beforeCommit?: (path: string) => Promise<void>; confirmRetired?: () => Promise<void> }

type Phase = 'leased' | 'restored' | 'prepared' | 'sealed' | 'released';

interface Transaction { done: Promise<void>; finish: () => void; accepted_at: string; abandoned: boolean; method: string; path: string; op_id: string | null; ticket?: Ticket }

class FixtureLease implements EnvironmentLease {
  readonly lease_id = randomUUID();
  private phase: Phase = 'leased';
  private server?: Server;
  private origin = '';
  private readonly token = randomBytes(12).toString('hex');
  private store: FixtureStore = { submissions: [], contacts: [], contact_writes: [], orders: [] };
  private initial?: { state: FixtureStore; sha: string };
  private readonly receipts: WriteReceipt[] = [];
  private readonly quarantined: QuarantinedRequest[] = [];
  private readonly inflight = new Set<Transaction>();
  private readonly timeline: Partial<EnvironmentRecord['timeline']> & { leased_at: string };
  private cutoff?: { at: string; reason: string };
  private deadline?: { atMs: number; timer: NodeJS.Timeout; at: string };
  private readonly journalFrom: number;
  /** Form tokens issued with rendered forms: token -> the object a write with it may change. */
  private readonly forms = new Map<string, string>();
  private readonly authority: EffectAuthority;

  constructor(private readonly env: FixtureAdapter, readonly owner: Owner, private readonly task: TaskSpec, private readonly seed: number, private readonly fence: (where: string) => void, authority?: EffectAuthority) {
    this.authority = authority ?? new EffectAuthority(mkdtempSync(join(tmpdir(), 'wm-abl-authority-')), { worker: owner.worker, session_id: owner.session_id, epoch: owner.epoch, fence });
    this.timeline = { leased_at: new Date().toISOString() };
    this.journalFrom = env.journalSize();
    env.journalRow({ type: 'lease', lease_id: this.lease_id, owner, task_id: task.id, seed_position: seed, at: this.timeline.leased_at });
  }

  private live(what: string, phases: Phase[]): void {
    if (!phases.includes(this.phase) || this.env.current !== this) throw new Error(`fixture lease ${this.lease_id} is ${this.phase}: ${what} refused (an old handle does nothing)`);
  }

  get base(): string { return `/e/${this.token}`; }

  async restore(): Promise<void> {
    this.live('restore', ['leased']);
    this.store = seedStore(this.seed);
    this.initial = { state: structuredClone(this.store), sha: canonicalSha256(this.store) };
    this.server = createServer((req, res) => { void this.handle(req, res); });
    await new Promise<void>(resolve => this.server!.listen(0, '127.0.0.1', () => resolve()));
    this.server.unref();
    this.origin = `http://127.0.0.1:${(this.server.address() as { port: number }).port}`;
    this.env.journalRow({ type: 'entry', lease_id: this.lease_id, origin: this.origin, token_sha256: sha256(this.token), at: new Date().toISOString() });
    this.phase = 'restored';
    this.timeline.restored_at = new Date().toISOString();
  }

  async prepare(): Promise<{ issue: TaskIssue; witness: InitialWitness }> {
    this.live('prepare', ['restored']);
    this.phase = 'prepared';
    this.timeline.prepared_at = new Date().toISOString();
    const witness: InitialWitness = { task_id: this.task.id, seed: this.env.seedMapping(this.task.id, this.seed), task_version: canonicalSha256(this.task), initial_sha256: this.initial!.sha };
    return { issue: { task_id: this.task.id, intent: this.task.intent, startUrl: `${this.origin}${this.base}${this.task.start}`, allowedOrigins: [this.origin] }, witness };
  }

  enforceDeadline(atMs: number): void {
    this.live('deadline', ['prepared']);
    if (this.deadline) clearTimeout(this.deadline.timer);
    const left = Math.max(0, atMs - performance.now());
    this.deadline = { atMs, at: new Date(Date.now() + left).toISOString(), timer: setTimeout(() => this.stopNewActions('environment deadline'), left) };
    this.deadline.timer.unref?.();
    this.timeline.deadline_at = this.deadline.at;
  }

  stopNewActions(reason: string): void {
    if (this.cutoff || this.phase === 'sealed' || this.phase === 'released') return;
    this.cutoff = { at: new Date().toISOString(), reason };
    if (this.deadline) clearTimeout(this.deadline.timer);
    this.env.journalRow({ type: 'cutoff', lease_id: this.lease_id, at: this.cutoff.at, reason });
  }

  async settle(timeoutMs = 5000): Promise<{ pending: number }> {
    this.live('settle', ['prepared']);
    if (!this.cutoff) throw new Error('settle before the cutoff');
    const open = [...this.inflight].map(t => t.done);
    if (open.length) await Promise.race([Promise.all(open), new Promise(resolve => setTimeout(resolve, timeoutMs).unref?.())]);
    this.timeline.settled_at = new Date().toISOString();
    return { pending: this.inflight.size };
  }

  /** Retires the entry (no request is served by it again), abandons what is still in flight, writes the record. */
  async seal(): Promise<{ ref: Ref; record: EnvironmentRecord }> {
    this.live('seal', ['prepared', 'restored']);
    this.stopNewActions('seal');
    const pending = this.inflight.size;
    this.abandonInflight();
    await this.retire();
    this.phase = 'sealed';
    const sealed_at = new Date().toISOString();
    this.env.journalRow({ type: 'sealed', lease_id: this.lease_id, at: sealed_at, pending });
    const journal = this.env.journalRange(this.journalFrom);
    const record: EnvironmentRecord = {
      schema: 'wm-ablation-env-record/1', benchmark: this.env.benchmark, release: this.env.release, owner: this.owner, lease_id: this.lease_id, task_id: this.task.id, seed_position: this.seed,
      witness: { task_id: this.task.id, seed: this.env.seedMapping(this.task.id, this.seed), task_version: canonicalSha256(this.task), initial_sha256: this.initial?.sha ?? '' },
      entry: { origin: this.origin, token_sha256: sha256(this.token) },
      timeline: { leased_at: this.timeline.leased_at, restored_at: this.timeline.restored_at ?? null, prepared_at: this.timeline.prepared_at ?? null, deadline_at: this.timeline.deadline_at ?? null, cutoff_at: this.cutoff!.at, cutoff_reason: this.cutoff!.reason, settled_at: this.timeline.settled_at ?? null, sealed_at },
      initial_state: this.initial?.state ?? null, final_state: structuredClone(this.store), final_sha256: canonicalSha256(this.store),
      receipts: structuredClone(this.receipts), pending, quarantined: structuredClone(this.quarantined), journal
    };
    return { ref: this.env.writeRecord(this.owner.attempt_id, record), record };
  }

  async release(): Promise<{ clean: boolean; quarantine_reason?: string }> {
    if (this.phase === 'released') return { clean: true };
    let clean = true, reason: string | undefined;
    if (this.phase !== 'sealed') {
      this.stopNewActions('release');
      this.abandonInflight();
      try { await this.retire(); } catch (err) { clean = false; reason = `entry of lease ${this.lease_id} could not be retired: ${(err as Error).message}`; }
    }
    if (this.deadline) clearTimeout(this.deadline.timer);
    this.phase = 'released';
    this.env.journalRow({ type: 'released', lease_id: this.lease_id, at: new Date().toISOString(), clean, ...(reason ? { reason } : {}) });
    this.env.endLease(this, reason);
    return { clean, ...(reason ? { quarantine_reason: reason } : {}) };
  }

  /** Writes accepted before the cutoff and still not booked when the entry retires: receipted abandoned, never applied. */
  private abandonInflight(): void {
    for (const t of this.inflight) {
      t.abandoned = true;
      if (t.ticket) this.authority.finish(t.ticket, 'abandoned', { reason: 'still in flight when the entry retired' });
      this.book({ method: t.method }, t.path, t.op_id, t.accepted_at, null, 'abandoned');
      t.finish();
    }
    this.inflight.clear();
  }

  private async retire(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
    await this.env.hooks.confirmRetired?.();
  }

  // --- HTTP ---

  private send(res: ServerResponse, status: number, type: string, body: string): void {
    if (res.headersSent || res.destroyed) return;
    res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
    res.end(body);
  }

  private quarantine(req: IncomingMessage, reason: string): void {
    const row: QuarantinedRequest = { lease_id: this.lease_id, at: new Date().toISOString(), method: req.method ?? 'GET', path: new URL(req.url ?? '/', 'http://fixture').pathname.slice(0, 120), reason };
    this.quarantined.push(row);
    this.env.journalRow({ type: 'quarantined', ...row });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const full = new URL(req.url ?? '/', 'http://fixture').pathname;
    if (!full.startsWith(`${this.base}/`) && full !== this.base) { this.quarantine(req, 'not this lease\'s entry'); return this.send(res, 410, 'text/plain', 'Gone: not this lease'); }
    const tagged = req.headers[ATTEMPT_HEADER];
    if (tagged !== undefined && tagged !== this.owner.attempt_id) { this.quarantine(req, `request of attempt ${String(tagged).slice(0, 40)}`); return this.send(res, 409, 'text/plain', 'another attempt'); }
    const path = full.slice(this.base.length) || '/';
    if (req.method === 'POST') return await this.write(path, req, res);
    const html = (body: string) => this.send(res, 200, 'text/html; charset=utf-8', body);
    if (path === '/') return html(indexPage(this.base));
    if (path === '/onboarding') return html(onboardingPage(this.base, this.formFor('submission:new')));
    if (path === '/contacts') return html(contactsPage(this.base, this.store));
    if (path === '/orders') return html(ordersPage(this.base, this.store));
    const edit = /^\/contacts\/([\w-]+)\/edit$/.exec(path), order = /^\/orders\/([\w-]+)$/.exec(path);
    const contact = edit && this.store.contacts.find(c => c.id === edit[1]);
    if (contact) return html(contactEditPage(this.base, contact, this.formFor(`contact:${contact.id}`)));
    const found = order && this.store.orders.find(o => o.id === order[1]);
    if (found) return html(orderPage(this.base, found));
    this.send(res, 404, 'text/plain', 'Not found');
  }

  /** A new form token for one object (review r7 §2.4: the object a write may change is fixed when its form is rendered). */
  private formFor(object: string): string {
    const token = randomBytes(9).toString('hex');
    this.forms.set(token, object);
    return token;
  }

  /** The object a write is bound to: its path's object, named by a token this lease issued, inside the task's scope. */
  private bind(path: string, body: Record<string, unknown>): { object: string } | { status: ReceiptStatus; code: number } {
    const contact = /^\/api\/contacts\/([\w-]+)$/.exec(path);
    const object = path === '/api/onboarding' ? 'submission:new' : contact ? `contact:${contact[1]}` : null;
    if (!object) return { status: 'rejected_not_found', code: 404 };
    if (!(WRITE_SCOPE[this.task.id] ?? []).includes(object.split(':')[0])) return { status: 'rejected_out_of_scope', code: 403 };
    const token = typeof body.form_token === 'string' ? body.form_token : '';
    if (this.forms.get(token) !== object) return { status: 'rejected_wrong_object', code: 409 };
    if (contact && !this.store.contacts.some(c => c.id === contact[1])) return { status: 'rejected_not_found', code: 404 };
    return { object };
  }

  /**
   * Admission at arrival (open lease, before cutoff and deadline, current epoch, both labels), then body, object
   * binding, registration under the operation key, the authority's go (epoch again, at the commit), commit, booking.
   */
  private async write(path: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const accepted_at = new Date().toISOString(), op_id = typeof req.headers[OP_HEADER] === 'string' && req.headers[OP_HEADER] ? req.headers[OP_HEADER] as string : null;
    let object: string | null = null;
    const refuse = (status: ReceiptStatus, code: number) => { this.book(req, path, op_id, accepted_at, null, status, undefined, { object }); this.send(res, code, 'application/json', JSON.stringify({ error: status })); };
    if (this.phase !== 'prepared' || this.cutoff || (this.deadline && performance.now() >= this.deadline.atMs)) { req.resume(); return refuse('rejected_after_cutoff', 409); }
    try { this.fence('business write'); } catch { req.resume(); return refuse('rejected_stale_epoch', 409); }
    if (req.headers[ATTEMPT_HEADER] !== this.owner.attempt_id || !op_id) { req.resume(); return refuse('rejected_unlabelled', 428); }
    let finish!: () => void;
    const t: Transaction = { accepted_at, abandoned: false, method: req.method ?? 'POST', path, op_id, finish: () => finish(), done: new Promise<void>(resolve => { finish = resolve; }) };
    this.inflight.add(t);
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const bytes = Buffer.concat(chunks);
      let body: Record<string, unknown> | undefined;
      try { body = JSON.parse(bytes.toString('utf8') || '{}') as Record<string, unknown>; } catch { body = undefined; }
      if (t.abandoned) return;
      if (!body || typeof body !== 'object') return refuse('rejected_invalid', 400);
      const bound = this.bind(path, body);
      if ('status' in bound) return refuse(bound.status, bound.code);
      object = bound.object;
      const payload_sha256 = sha256(bytes), begun = this.authority.begin({ kind: 'write', op: op_id, attempt_id: this.owner.attempt_id, cell: this.owner.cell, payload_sha256, object });
      if (!begun.ok && begun.why === 'stale') return refuse('rejected_stale_epoch', 409);
      if (!begun.ok) {
        // The same operation again: the first receipt, read only, when it committed this very payload; else refused.
        const first = this.receipts.find(r => r.op_id === op_id && r.status === 'committed');
        if (!first || begun.fate?.fate !== 'committed' || begun.existing?.payload_sha256 !== payload_sha256) return refuse('rejected_duplicate_op', 409);
        this.book(req, path, op_id, accepted_at, null, 'replayed', first.effect, { object, duplicate_of: first.seq });
        return this.send(res, 200, 'application/json', JSON.stringify({ ok: true, ...first.effect, replayed: true }));
      }
      t.ticket = begun.ticket;
      await this.env.hooks.beforeCommit?.(path);
      if (t.abandoned) return;
      try { this.authority.go(begun.ticket); } catch (err) {
        t.ticket = undefined;
        if (err instanceof StaleEpochError) return refuse('rejected_stale_epoch', 409);
        throw err;
      }
      const committed_at = new Date().toISOString(), effect = this.apply(path, body);
      if (!effect) { this.authority.finish(begun.ticket, 'refused', { reason: 'not found' }); t.ticket = undefined; return refuse('rejected_not_found', 404); }
      this.authority.finish(begun.ticket, 'committed', { seq: effect.seq });
      t.ticket = undefined;
      this.book(req, path, op_id, accepted_at, committed_at, 'committed', effect, { object });
      this.send(res, 200, 'application/json', JSON.stringify({ ok: true, ...effect }));
    } catch {
      if (t.ticket) this.authority.finish(t.ticket, 'abandoned', { reason: 'request broke off before it was booked' });
      if (!t.abandoned) this.quarantine(req, 'request broke off before it was booked');
    } finally {
      this.inflight.delete(t);
      t.finish();
    }
  }

  private book(req: { method?: string }, path: string, op_id: string | null, accepted_at: string, committed_at: string | null, status: ReceiptStatus, effect?: WriteReceipt['effect'], extra: Pick<WriteReceipt, 'object' | 'duplicate_of'> = {}): void {
    const receipt: WriteReceipt = { seq: this.receipts.length + 1, lease_id: this.lease_id, epoch: this.owner.epoch, attempt_id: this.owner.attempt_id, op_id, method: req.method ?? 'POST', path, status, accepted_at, committed_at, booked_at: new Date().toISOString(), ...(extra.object !== undefined ? { object: extra.object } : {}), ...(extra.duplicate_of !== undefined ? { duplicate_of: extra.duplicate_of } : {}), ...(effect ? { effect } : {}) };
    this.receipts.push(receipt);
    this.env.journalRow({ type: 'receipt', ...receipt });
  }

  private apply(path: string, body: Record<string, unknown>): WriteReceipt['effect'] | undefined {
    if (path === '/api/onboarding') {
      const seq = this.store.submissions.length + 1, id = `R-${1000 + seq}`;
      const fields = { full_name: String(body.full_name ?? ''), email: String(body.email ?? ''), department: String(body.department ?? ''), start_date: String(body.start_date ?? ''), confirm: body.confirm === true };
      this.store.submissions.push({ id, seq, fields });
      return { kind: 'submission', id, seq };
    }
    const target = /^\/api\/contacts\/([\w-]+)$/.exec(path);
    const contact = target && this.store.contacts.find(c => c.id === target[1]);
    if (!contact) return undefined;
    const changes: Record<string, { from: string; to: string }> = {}, version_before = contact.version;
    for (const field of ['phone', 'email'] as const) {
      if (typeof body[field] === 'string' && body[field] !== contact[field]) { changes[field] = { from: contact[field], to: body[field] as string }; contact[field] = body[field] as string; }
    }
    contact.version++;
    const seq = this.store.contact_writes.length + 1;
    this.store.contact_writes.push({ seq, contact_id: contact.id, changes });
    return { kind: 'contact_write', contact_id: contact.id, seq, version_before, version: contact.version };
  }
}

export class FixtureAdapter implements TaskAdapter {
  readonly benchmark = 'fixture';
  readonly release = 'fixture-1';
  current?: FixtureLease;
  private quarantineReason: string | null = null;
  private readonly journal?: JsonlAppender;
  private readonly journalPath?: string;
  private readonly recordDir?: string;
  readonly hooks: FixtureHooks;

  /** journalPath: the environment's append-only journal; recordDir: where environment records are written. */
  constructor(options: { journalPath?: string; recordDir?: string; hooks?: FixtureHooks } = {}) {
    if (options.journalPath) { this.journalPath = options.journalPath; this.journal = new JsonlAppender(options.journalPath); }
    this.recordDir = options.recordDir;
    this.hooks = options.hooks ?? {};
  }

  get quarantined(): string | null { return this.quarantineReason; }

  tasks(): TaskSpec[] { return [...FIXTURE_TASKS]; }

  task(id: string): TaskSpec {
    const task = FIXTURE_TASKS.find(item => item.id === id);
    if (!task) throw new Error(`Unknown fixture task ${id}`);
    return task;
  }

  seedMapping(taskId: string, position: number): SeedMapping {
    this.task(taskId);
    if (position !== 0) throw new Error(`The fixture has one initial state (seed position 0), not ${position}`);
    return { position: 0, official_seed: null, order: 0 };
  }

  witnessOf(taskId: string, position: number): InitialWitness {
    const task = this.task(taskId);
    return { task_id: task.id, seed: this.seedMapping(task.id, position), task_version: canonicalSha256(task), initial_sha256: canonicalSha256(seedStore(position)) };
  }

  /**
   * Every lease starts its own entry. Review r7 §2.2: a lease a stopped session left open in the journal is closed here,
   * and only clean when its entry is confirmed gone (its address refuses connections); an entry that still answers is
   * journaled as an unclean release and quarantines the environment (no lease is granted, no formal table).
   */
  async start(): Promise<void> {
    if (!this.journalPath || !existsSync(this.journalPath)) return;
    const rows = readFileSync(this.journalPath, 'utf8').split('\n').filter(Boolean).flatMap(line => { try { return [JSON.parse(line) as { type: string; lease_id: string; origin?: string }]; } catch { return []; } });
    const released = new Set(rows.filter(r => r.type === 'released').map(r => r.lease_id));
    for (const lease of rows.filter(r => r.type === 'lease' && !released.has(r.lease_id))) {
      const origin = rows.find(r => r.type === 'entry' && r.lease_id === lease.lease_id)?.origin;
      const answers = origin ? await fetch(origin, { signal: AbortSignal.timeout(1000) }).then(() => true, () => false) : false;
      const reason = answers ? `entry ${origin} of a stopped session still answers` : `closed by a later session: ${origin ? `entry ${origin} refuses connections` : 'no entry was ever opened'}`;
      this.journalRow({ type: 'released', lease_id: lease.lease_id, at: new Date().toISOString(), clean: !answers, by: 'successor', reason });
      if (answers) this.quarantineReason = reason;
    }
  }

  async stop(): Promise<void> {
    if (this.current) await this.current.release().catch(() => undefined);
    this.journal?.close();
  }

  async lease(request: LeaseRequest): Promise<EnvironmentLease> {
    if (this.quarantineReason) throw new Error(`The fixture environment is quarantined (${this.quarantineReason}); it is not leased again.`);
    if (this.current) throw new Error(`The fixture is leased to attempt ${this.current.owner.attempt_id}; one lease at a time`);
    // A session that lost its shard opens no lease (and writes nothing into the journal its successor sealed).
    request.fence('environment lease');
    const task = this.task(request.task_id);
    this.seedMapping(task.id, request.seed_position);
    this.current = new FixtureLease(this, request.owner, task, request.seed_position, request.fence, request.authority);
    return this.current;
  }

  endLease(lease: FixtureLease, quarantine?: string): void {
    if (this.current === lease) this.current = undefined;
    if (quarantine) this.quarantineReason = quarantine;
  }

  journalSize(): number { return this.journalPath && existsSync(this.journalPath) ? statSync(this.journalPath).size : 0; }

  journalRow(row: object): void { this.journal?.append(row, true); }

  journalRange(from: number): EnvironmentRecord['journal'] {
    if (!this.journalPath || !this.recordDir) return { path: '', from: 0, to: 0, rows: 0, sha256: sha256('') };
    const bytes = readFileSync(this.journalPath).subarray(from);
    return { path: relative(join(this.recordDir, '..'), this.journalPath).replace(/\\/g, '/'), from, to: from + bytes.length, rows: bytes.toString('utf8').split('\n').filter(Boolean).length, sha256: sha256(bytes) };
  }

  /** Writes the environment record once (createOnce) and returns its reference relative to the shard directory. */
  writeRecord(attemptId: string, record: EnvironmentRecord): Ref {
    const text = JSON.stringify(record, null, 2) + '\n';
    if (!this.recordDir) return { path: '', bytes: Buffer.byteLength(text), sha256: sha256(text) };
    mkdirSync(this.recordDir, { recursive: true });
    const path = join(this.recordDir, `${attemptId}.json`);
    if (!createOnce(path, text)) throw new Error(`environment record of attempt ${attemptId} exists already; not overwritten`);
    return { path: relative(join(this.recordDir, '..'), path).replace(/\\/g, '/'), bytes: Buffer.byteLength(text), sha256: sha256(text) };
  }
}
