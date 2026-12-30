import type { EffectAuthority, Ticket } from '../authority.js';
import type { Owner, ReceiptStatus, WriteReceipt } from '../adapters/types.js';
import { canonicalSha256, sha256 } from '../canonical.js';
import { StaleEpochError } from '../claims.js';
import type { HttpReply } from './http.js';
import type { Site } from './rawManifest.js';
import type { ChangeRow } from './evidence.js';

/**
 * Business writes of one lease on real sites. Question: may this request change the site now, and what did it change?
 * The rules are the fixture's (adapters/fixtureForm.ts, review r7 §2.1), applied to a site the harness did not write:
 * - Admitted only while the lease is open (before the cutoff and the environment's own deadline), while the session
 *   holds its shard epoch, and with both labels (attempt and operation); else refused and receipted, nothing is sent.
 * - Registered with the session's effect authority and sent only after its go, which checks the epoch again.
 * - One effect per operation and request: the same request under the same operation key again (a step redone through
 *   another tool) gets the first reply and is not sent. One click may cause several different requests on a real site,
 *   so the key is the operation with the request (method, address, fields without the page's CSRF tokens).
 * - One write at a time per lease, so the rows the site's change log gains belong to that request. `committed` means the
 *   log shows a change; a reply without one is `no_effect`; when the request left and the log cannot be read, or the
 *   site broke off, it is `unconfirmed`, and the attempt is not judgeable. A write that left cannot be taken back, so
 *   what is still in flight at the end is `unconfirmed` too, never "abandoned".
 */

export interface IncomingWrite { site: Site; method: string; path: string; op_id: string | null; attempt: string | undefined; content_type: string; body: Buffer }
export type Forward = () => Promise<HttpReply>;

const refusal = (status: number, error: string): HttpReply => ({ status, headers: { 'content-type': 'application/json' }, set_cookies: [], body: Buffer.from(JSON.stringify({ error })) });

/** The fields of a form body with a digest per value; the page's own one-time tokens left out. */
export function requestIdentity(contentType: string, body: Buffer, volatile: RegExp): string {
  const kind = contentType.split(';')[0].trim().toLowerCase();
  if (kind === 'application/x-www-form-urlencoded') return canonicalSha256([...new URLSearchParams(body.toString('utf8'))].filter(([k]) => !volatile.test(k)));
  if (kind === 'application/json') {
    try { const v = JSON.parse(body.toString('utf8')) as unknown; return canonicalSha256(v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).filter(([k]) => !volatile.test(k))) : v); } catch { return sha256(body); }
  }
  const boundary = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  if (kind === 'multipart/form-data' && boundary) {
    const text = body.toString('latin1'), parts = text.split(`--${(boundary[1] ?? boundary[2]).trim()}`).slice(1, -1);
    return canonicalSha256(parts.map(part => {
      const cut = part.indexOf('\r\n\r\n'), head = part.slice(0, cut), value = part.slice(cut + 4).replace(/\r\n$/, '');
      return [/name="([^"]*)"/i.exec(head)?.[1] ?? '', /filename="([^"]*)"/i.exec(head)?.[1] ?? null, sha256(Buffer.from(value, 'latin1'))] as const;
    }).filter(([name]) => !volatile.test(name)));
  }
  return sha256(body);
}

export interface GateOptions {
  lease_id: string;
  owner: Owner;
  authority: EffectAuthority;
  fence: (where: string) => void;
  /** Null when a write may be accepted now, else why not. */
  closed: () => string | null;
  volatile: (site: Site) => RegExp;
  /** Rows of the site's change log since the last call, for a site that has one; null: this site has no change log. */
  changes: (site: Site) => Promise<ChangeRow[]> | null;
  /** Called with every receipt as it is booked (the environment journal). */
  booked: (receipt: WriteReceipt) => void;
  beforeCommit?: () => Promise<void>;
}

interface Flight { done: Promise<void>; finish: () => void; accepted_at: string; write: IncomingWrite; ticket?: Ticket; sent: boolean; settled: boolean }

export class WriteGate {
  readonly receipts: WriteReceipt[] = [];
  private readonly flights = new Set<Flight>();
  private readonly replies = new Map<string, { receipt: WriteReceipt; reply: HttpReply }>();
  private turn: Promise<void> = Promise.resolve();

  constructor(private readonly o: GateOptions) {}

  get pending(): number { return this.flights.size; }

  private book(w: IncomingWrite, accepted_at: string, status: ReceiptStatus, extra: Partial<WriteReceipt> = {}): WriteReceipt {
    const receipt: WriteReceipt = { seq: this.receipts.length + 1, lease_id: this.o.lease_id, epoch: this.o.owner.epoch, attempt_id: this.o.owner.attempt_id, op_id: w.op_id, method: w.method, path: w.path, status, accepted_at, committed_at: null, booked_at: new Date().toISOString(), object: w.site, ...extra };
    this.receipts.push(receipt);
    this.o.booked(receipt);
    return receipt;
  }

  /** The reply for the browser; the booking goes on after it (settle waits for it). */
  async write(w: IncomingWrite, forward: Forward): Promise<HttpReply> {
    const accepted_at = new Date().toISOString();
    const refuse = (status: ReceiptStatus, code: number) => { this.book(w, accepted_at, status); return refusal(code, status); };
    if (this.o.closed()) return refuse('rejected_after_cutoff', 409);
    try { this.o.fence('business write'); } catch { return refuse('rejected_stale_epoch', 409); }
    if (w.attempt !== this.o.owner.attempt_id || !w.op_id) return refuse('rejected_unlabelled', 428);
    let finish!: () => void;
    const flight: Flight = { accepted_at, write: w, sent: false, settled: false, finish: () => finish(), done: new Promise<void>(resolve => { finish = resolve; }) };
    this.flights.add(flight);
    const land = () => { flight.settled = true; this.flights.delete(flight); flight.finish(); };
    const before = this.turn;
    let next!: () => void;
    this.turn = new Promise<void>(resolve => { next = resolve; });
    try {
      await before;
      if (flight.settled) { next(); return refusal(409, 'unconfirmed'); }
      const identity = requestIdentity(w.content_type, w.body, this.o.volatile(w.site)), key = `${w.op_id}|${w.site}|${w.method} ${w.path}|${identity}`;
      const begun = this.o.authority.begin({ kind: 'write', op: key, attempt_id: this.o.owner.attempt_id, cell: this.o.owner.cell, payload_sha256: identity, object: w.site });
      if (!begun.ok) {
        const first = begun.why === 'duplicate' ? this.replies.get(key) : undefined;
        const out = begun.why === 'stale' ? refuse('rejected_stale_epoch', 409) : first ? first.reply : refuse('rejected_duplicate_op', 409);
        if (first) this.book(w, accepted_at, 'replayed', { duplicate_of: first.receipt.seq, ...(first.receipt.effect ? { effect: first.receipt.effect } : {}) });
        land(); next();
        return out;
      }
      flight.ticket = begun.ticket;
      await this.o.beforeCommit?.();
      if (flight.settled) { next(); return refusal(409, 'unconfirmed'); }
      this.o.authority.go(begun.ticket);
      flight.sent = true;
      let reply: HttpReply;
      try { reply = await forward(); } catch (err) {
        await this.confirm(flight, key, null, (err as Error).message).finally(() => { land(); next(); });
        return refusal(502, 'the site did not answer');
      }
      void this.confirm(flight, key, reply, null).finally(() => { land(); next(); });
      return reply;
    } catch (err) {
      land(); next();
      if (err instanceof StaleEpochError) return refuse('rejected_stale_epoch', 409);
      throw err;
    }
  }

  /** What the site's own log says this request changed; books the receipt and the effect's fate. */
  private async confirm(flight: Flight, key: string, reply: HttpReply | null, broke: string | null): Promise<void> {
    const w = flight.write;
    let rows: ChangeRow[] | null = null, why = broke;
    try { rows = await this.o.changes(w.site); if (rows === null) why ??= `${w.site} has no change log`; } catch (err) { why ??= (err as Error).message; }
    if (flight.settled) return; // the lease ended while this was read: already booked unconfirmed
    const at = new Date().toISOString();
    // A change is a change even when the reply was lost; without one, only a whole reply says that nothing happened.
    const status: ReceiptStatus = rows?.length ? 'committed' : rows && reply ? 'no_effect' : 'unconfirmed';
    const receipt = this.book(w, flight.accepted_at, status, {
      committed_at: status === 'committed' ? at : null,
      effect: { kind: 'site_write', site: w.site, http_status: reply?.status ?? 0, changes: (rows ?? []).map(c => ({ seq: c.seq, table: c.table, op: c.op, key: c.key })) }
    });
    this.o.authority.finish(flight.ticket!, status === 'committed' ? 'committed' : status === 'no_effect' ? 'refused' : 'abandoned', { seq: receipt.seq, ...(status === 'unconfirmed' ? { reason: `sent, outcome unknown: ${String(why).slice(0, 200)}` } : status === 'no_effect' ? { reason: 'the site changed nothing' } : {}) });
    if (reply && status !== 'unconfirmed') this.replies.set(key, { receipt, reply });
  }

  /** Waits until every accepted write is booked, or the timeout. */
  async settle(timeoutMs: number): Promise<number> {
    const open = [...this.flights].map(f => f.done);
    if (open.length) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([Promise.all(open), new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); })]);
      clearTimeout(timer);
    }
    return this.flights.size;
  }

  /** The lease ends: what is still in flight is booked, unconfirmed when it had left for the site. */
  close(): number {
    const open = [...this.flights];
    for (const f of open) {
      f.settled = true;
      this.book(f.write, f.accepted_at, f.sent ? 'unconfirmed' : 'abandoned');
      if (f.ticket) this.o.authority.finish(f.ticket, 'abandoned', { reason: f.sent ? 'sent, outcome unknown when the lease ended' : 'not sent when the lease ended' });
      f.finish();
    }
    this.flights.clear();
    return open.length;
  }
}
