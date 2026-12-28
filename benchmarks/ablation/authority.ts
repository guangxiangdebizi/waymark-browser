import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256 } from './canonical.js';
import { createOnce, StaleEpochError, type ShardEpoch } from './claims.js';

/**
 * The one authority for "may this effect happen now" (review r7 §2.1, §5 row 1). An effect is a provider transmission
 * (kind "send") or a business commit in the environment (kind "write"); both are decided here, at the point of sending
 * and at the point of committing, by the same three things: the shard epoch of the session (fence), the operation key
 * (one effect per key: a second request with the same key never produces a second effect) and, for writes, the object
 * the environment bound the request to.
 *
 * Protocol (per shard, files under shards/w<i>/authority/, each created once):
 *   <key>.op.json    registration: op key, kind, epoch, session, attempt, payload digest, object. Created before the
 *                    epoch is checked; a second registration of the same key fails (duplicate effect).
 *   <key>.go.json    intent: created immediately before the effect (transport call, store commit), then the epoch is
 *                    checked again. An effect happens only after its go marker exists and the epoch still held.
 *   <key>.fate.json  the one final fate: not_sent / completed (send), committed / refused / abandoned (write), or
 *                    parked (written by the next epoch at handover). Whoever creates it first decides it.
 * Handover (a session that took a newer epoch, before it does anything): every registration of an older epoch without
 * a fate gets fate "parked", recording whether its go marker existed at that moment. Both sides write first and read
 * second (registration/go marker, then epoch check; new epoch, then scan), so on one host either the old session sees
 * the new epoch before its effect and does nothing, or the new session sees the old go marker and parks the effect as
 * "may have happened". A parked effect without a go marker provably did not happen. Nothing is resent automatically.
 */

export type EffectKind = 'send' | 'write';
export type FateName = 'not_sent' | 'completed' | 'committed' | 'refused' | 'abandoned' | 'parked';

export interface EffectClaim {
  kind: EffectKind;
  /** Operation key: sends "<attempt>:turn:<n>:retry:<k>", writes the x-wm-op of the browser step that issued them. */
  op: string;
  attempt_id: string;
  cell: string;
  payload_sha256: string;
  /** sends: the ledger request id; writes: the object the environment bound the request to. */
  request_id?: string;
  object?: string | null;
}

export interface Registration extends EffectClaim { schema: 'wm-ablation-effect/1'; worker: number; session_id: string; epoch: number; at: string }
/** went: the go marker existed when the fate was recorded (decisive for "parked": false proves nothing happened). */
export interface FateRecord { schema: 'wm-ablation-fate/1'; op: string; kind: EffectKind; fate: FateName; at: string; by_session: string; epoch: number; went: boolean; detail?: Record<string, unknown> }
export interface Ticket { key: string; op: string; kind: EffectKind; epoch: number }

export type Begin =
  | { ok: true; ticket: Ticket }
  | { ok: false; why: 'stale' }
  | { ok: false; why: 'duplicate'; existing: Registration | null; fate: FateRecord | null };

export const effectKey = (op: string) => sha256(op).slice(0, 40);
export const sendOp = (attemptId: string, turn: number, retry: number) => `${attemptId}:turn:${turn}:retry:${retry}`;
export const authorityDir = (shard: string) => join(shard, 'authority');

/** Test seams (review r7 probes): between the go marker and the epoch check; the takeover's liveness evidence. */
export interface AuthorityHooks { afterGo?: (ticket: Ticket) => void }

type Holder = Pick<ShardEpoch, 'worker' | 'session_id' | 'epoch' | 'fence'>;

const readJson = <T>(path: string): T | null => { try { return JSON.parse(readFileSync(path, 'utf8')) as T; } catch { return null; } };

export class EffectAuthority {
  constructor(readonly dir: string, private readonly holder: Holder, private readonly hooks: AuthorityHooks = {}) {
    mkdirSync(dir, { recursive: true });
  }

  private path(key: string, part: 'op' | 'go' | 'fate') { return join(this.dir, `${key}.${part}.json`); }

  /** Registers the effect under its operation key (once), then checks that this session still holds its shard. */
  begin(claim: EffectClaim): Begin {
    const key = effectKey(claim.op);
    const reg: Registration = { schema: 'wm-ablation-effect/1', ...claim, worker: this.holder.worker, session_id: this.holder.session_id, epoch: this.holder.epoch, at: new Date().toISOString() };
    if (!createOnce(this.path(key, 'op'), JSON.stringify(reg) + '\n')) return { ok: false, why: 'duplicate', existing: readJson<Registration>(this.path(key, 'op')), fate: this.fateOf(claim.op) };
    const ticket: Ticket = { key, op: claim.op, kind: claim.kind, epoch: this.holder.epoch };
    try { this.holder.fence(`${claim.kind} ${claim.op}`); } catch (err) {
      if (!(err instanceof StaleEpochError)) throw err;
      this.finish(ticket, claim.kind === 'send' ? 'not_sent' : 'refused', { reason: 'the session no longer held its shard epoch at registration' });
      return { ok: false, why: 'stale' };
    }
    return { ok: true, ticket };
  }

  /**
   * Immediately before the effect: the go marker, then the epoch again. Throws StaleEpochError (after recording the
   * fate: nothing happened) when a newer epoch exists; returns normally only when the effect may happen now.
   */
  go(ticket: Ticket): void {
    createOnce(this.path(ticket.key, 'go'), JSON.stringify({ op: ticket.op, at: new Date().toISOString() }) + '\n');
    this.hooks.afterGo?.(ticket);
    try { this.holder.fence(`${ticket.kind} ${ticket.op} (go)`); } catch (err) {
      if (err instanceof StaleEpochError) this.finish(ticket, ticket.kind === 'send' ? 'not_sent' : 'abandoned', { reason: 'a newer epoch existed when the effect was about to happen' });
      throw err;
    }
    const fate = this.fateOf(ticket.op);
    if (fate) throw new StaleEpochError(`${ticket.kind} ${ticket.op}: already ${fate.fate} by session ${fate.by_session}; the effect does not happen`);
  }

  /** Records the one fate of an effect; false when another fate was recorded first (e.g. parked at a handover). */
  finish(ticket: Ticket, fate: FateName, detail?: Record<string, unknown>): boolean {
    const record: FateRecord = { schema: 'wm-ablation-fate/1', op: ticket.op, kind: ticket.kind, fate, at: new Date().toISOString(), by_session: this.holder.session_id, epoch: this.holder.epoch, went: existsSync(this.path(ticket.key, 'go')), ...(detail ? { detail } : {}) };
    return createOnce(this.path(ticket.key, 'fate'), JSON.stringify(record) + '\n');
  }

  fateOf(op: string): FateRecord | null { return readJson<FateRecord>(this.path(effectKey(op), 'fate')); }
  registrationOf(op: string): Registration | null { return readJson<Registration>(this.path(effectKey(op), 'op')); }
}

/**
 * Handover (review r7 §2.1): run by a session right after it created a newer epoch, before anything else. Every effect
 * of an older epoch that has no fate gets fate "parked" with went = whether its go marker existed now. Returns them.
 */
export function parkOpenEffects(dir: string, holder: Pick<ShardEpoch, 'session_id' | 'epoch'>): FateRecord[] {
  if (!existsSync(dir)) return [];
  const parked: FateRecord[] = [];
  for (const name of readdirSync(dir).filter(n => n.endsWith('.op.json')).sort()) {
    const key = name.slice(0, -'.op.json'.length), reg = readJson<Registration>(join(dir, name));
    if (!reg || reg.epoch >= holder.epoch || existsSync(join(dir, `${key}.fate.json`))) continue;
    const record: FateRecord = { schema: 'wm-ablation-fate/1', op: reg.op, kind: reg.kind, fate: 'parked', at: new Date().toISOString(), by_session: holder.session_id, epoch: holder.epoch, went: existsSync(join(dir, `${key}.go.json`)), detail: { parked_from_epoch: reg.epoch, attempt_id: reg.attempt_id, cell: reg.cell } };
    if (createOnce(join(dir, `${key}.fate.json`), JSON.stringify(record) + '\n')) parked.push(record);
  }
  return parked;
}

/** Every effect of a shard as files hold them (registration, go marker, fate), from a snapshot's bytes. */
export interface EffectFacts { reg: Registration; went: boolean; fate: FateRecord | null }

export function effectsFromFiles(files: ReadonlyMap<string, Buffer>, prefix: string): EffectFacts[] {
  const parse = <T>(b: Buffer | undefined): T | null => { if (!b) return null; try { return JSON.parse(b.toString('utf8')) as T; } catch { return null; } };
  const out: EffectFacts[] = [];
  for (const [rel, bytes] of files) {
    const m = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([0-9a-f]{40})\\.op\\.json$`).exec(rel);
    if (!m) continue;
    const reg = parse<Registration>(bytes);
    if (reg) out.push({ reg, went: files.has(`${prefix}${m[1]}.go.json`), fate: parse<FateRecord>(files.get(`${prefix}${m[1]}.fate.json`)) });
  }
  return out;
}

/**
 * Transport-side evidence about one transmission (review r7 §2.3 fake not_sent): proven_not_sent only when the fate
 * says nothing left (not_sent, or parked before any go marker); late_row when the session lost its epoch after the
 * reply arrived and could only record the completed row with the fate.
 */
export interface SendProof { request_id: string; registered: boolean; went: boolean; fate: FateName | null; proven_not_sent: boolean; late_row: Record<string, unknown> | null }

export function sendProofs(effects: EffectFacts[]): Map<string, SendProof> {
  const out = new Map<string, SendProof>();
  for (const e of effects) {
    if (e.reg.kind !== 'send' || !e.reg.request_id) continue;
    // not_sent is recorded by the sending session itself (before transport, or after its go marker when the epoch check
    // failed); parked is recorded by the next epoch and proves nothing left only when no go marker existed then.
    const fate = e.fate?.fate ?? null;
    out.set(e.reg.request_id, { request_id: e.reg.request_id, registered: true, went: e.went, fate, proven_not_sent: fate === 'not_sent' || (fate === 'parked' && e.fate?.went === false), late_row: (e.fate?.detail?.late_row as Record<string, unknown> | undefined) ?? null });
  }
  return out;
}
