/**
 * The closed message schema of the executor channel (review r7 §4 item 2). Question: what may cross between the
 * trusted coordinator and the executor (agent loop + browser), and in which direction? Invariants:
 * - Every message type, field, value type and size is listed here; an unknown type, a missing or extra field, a value of
 *   another type or over its size is a protocol violation on either end (both ends check what they send and receive).
 * - The executor can ask for exactly four things: the next model turn (it sends only the tool results of the last
 *   reply; the coordinator owns the system prompt, the tools of the arm, the model, the sampling and the budget), rows
 *   for the ledger (attempt and cell are stamped by the coordinator), one HTTP exchange with the issued lease (a path
 *   under the issued entry prefix, a few named headers, a capped body; the coordinator stamps the attempt header), and
 *   the end of the attempt. There is no message that names a URL, a file, a command, a model, a credential or another
 *   attempt; a WebSocket upgrade has no message at all.
 * - The coordinator sends the issue (intent, start path, entry prefix, arm, limits, wait policy, the replay library
 *   view): never expected values, evaluator material, credentials, the task table or other cells.
 */

export class ProtocolViolation extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'ProtocolViolation'; }
}

export type Direction = 'e2c' | 'c2e';

type Base = { optional?: boolean; nullable?: boolean };
export type Spec = Base & (
  | { t: 'str'; max: number; pattern?: RegExp }
  | { t: 'int'; min?: number; max?: number }
  | { t: 'bool' }
  | { t: 'enum'; values: readonly string[] }
  | { t: 'obj'; fields: Record<string, Spec> }
  | { t: 'arr'; of: Spec; max: number }
  /** Opaque bounded JSON (row values, tool arguments, witness): stored or shown, never interpreted as an instruction. */
  | { t: 'json'; maxBytes: number }
);

const str = (max: number, extra: Partial<Base> & { pattern?: RegExp } = {}): Spec => ({ t: 'str', max, ...extra });
const int = (min = 0, max = Number.MAX_SAFE_INTEGER, extra: Partial<Base> = {}): Spec => ({ t: 'int', min, max, ...extra });
const bool = (extra: Partial<Base> = {}): Spec => ({ t: 'bool', ...extra });
const oneOf = (values: readonly string[], extra: Partial<Base> = {}): Spec => ({ t: 'enum', values, ...extra });
const obj = (fields: Record<string, Spec>, extra: Partial<Base> = {}): Spec => ({ t: 'obj', fields, ...extra });
const arr = (of: Spec, max: number, extra: Partial<Base> = {}): Spec => ({ t: 'arr', of, max, ...extra });
const json = (maxBytes: number, extra: Partial<Base> = {}): Spec => ({ t: 'json', maxBytes, ...extra });

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const ARM_IDS = ['R', 'L0', 'L1', 'L1d', 'L1c', 'D', 'L2', 'L2s', 'L3'] as const;
export const OUTCOMES = ['done', 'model_stopped', 'budget_exhausted', 'provider_error', 'harness_error'] as const;
export const BACKENDS = ['browser', 'http-sim'] as const;
/** Request headers the executor may pass through the tunnel (the attempt header is stamped by the coordinator). */
export const SITE_REQUEST_HEADERS = ['content-type', 'accept', 'x-wm-op'] as const;
export const SITE_RESPONSE_HEADERS = ['content-type', 'location', 'cache-control'] as const;
export const SITE_BODY_MAX = 256 * 1024;
export const CONTENT_MAX = 2 * 1024 * 1024;

const counts = obj({ requests: int(), turns: int(), tool_calls: int(), refused_calls: int(), micro_actions: int() }, { nullable: true });
const timings = obj({ wall_ms: int(), model_wait_ms: int(), backoff_ms: int(), tool_ms: int() });
const toolCall = obj({ id: str(256), name: str(64), arguments_text: str(256 * 1024) });
const b64 = (bytes: number, extra: Partial<Base> = {}) => str(Math.ceil(bytes / 3) * 4 + 4, { pattern: /^[A-Za-z0-9+/]*={0,2}$/, ...extra });

const E2C: Record<string, Record<string, Spec>> = {
  hello: { version: str(64), pid: int(), env_keys: arr(str(256), 1024), backend: oneOf(BACKENDS) },
  'attempt.ready': { setup_ms: int(), browser_witness: json(4096, { nullable: true }) },
  'model.turn': { turn: int(1, 100_000), items: arr(obj({ role: oneOf(['tool']), callId: str(256), name: str(64), content: str(CONTENT_MAX) }), 64) },
  'ledger.rows': { file: oneOf(['actions', 'observations']), durable: bool(), rows: arr(json(64 * 1024), 64) },
  'site.request': { method: oneOf(['GET', 'HEAD', 'POST']), path: str(2048), headers: obj(Object.fromEntries(SITE_REQUEST_HEADERS.map(h => [h, str(512, { optional: true })]))), body_b64: b64(SITE_BODY_MAX, { nullable: true }) },
  'attempt.result': {
    outcome: oneOf(OUTCOMES), stop_reason: str(200), done_status: str(32, { nullable: true }), answer: str(4000, { nullable: true }), counts, timings: obj({ model_wait_ms: int(), backoff_ms: int(), tool_ms: int() }),
    executed: json(512 * 1024, { nullable: true }), error: str(300, { nullable: true })
  },
  'attempt.closed': {
    dom: json(64 * 1024, { nullable: true }), blocked_requests: arr(str(200), 500), opened: obj({ pages: int(), downloads: int() }), browser_witness: json(4096, { nullable: true }),
    cleanup: obj({ clean: bool(), reason: str(300, { nullable: true }) })
  }
};

const C2E: Record<string, Record<string, Spec>> = {
  'attempt.issue': {
    attempt_id: str(36, { pattern: UUID }), task_id: str(128), intent: str(4000), start_path: str(2048), entry_prefix: str(256, { pattern: /^\/e\/[0-9a-f]{8,64}$/ }), arm: oneOf(ARM_IDS), backend: oneOf(BACKENDS),
    limits: obj({ maxTurns: int(1, 10_000), maxToolCalls: int(1, 10_000), maxMicroActions: int(1, 10_000), timeBudgetMs: int(1, 86_400_000) }),
    wait_policy: obj({ settle_ms: int(0, 5000), pacing: oneOf(['zero']), typing_tier: str(32) }),
    library: arr(obj({ name: str(64), description: str(400), inputs: arr(str(40), 40), steps: json(64 * 1024) }), 200)
  },
  ack: { re: int(1), deadline_ms: int(0, 86_400_000, { optional: true }) },
  'model.reply': {
    re: int(1), ok: bool(), requests: int(), waited_ms: int(), backoff_ms: int(),
    reply: obj({ text: str(CONTENT_MAX), tool_calls: arr(toolCall, 64), finish: oneOf(['tool_calls', 'stop', 'length', 'content_filter', 'incomplete', 'other']) }, { optional: true }),
    request_id: str(64, { optional: true }), duration_ms: int(0, Number.MAX_SAFE_INTEGER, { optional: true }), late: bool({ optional: true }),
    failure: obj({ kind: oneOf(['http', 'network', 'stream_cut', 'decode', 'timeout']), message: str(300), retryable: bool() }, { optional: true })
  },
  'site.response': { re: int(1), status: int(100, 599), headers: obj(Object.fromEntries(SITE_RESPONSE_HEADERS.map(h => [h, str(2048, { optional: true })]))), body_b64: b64(4 * 1024 * 1024) },
  error: { re: int(1, Number.MAX_SAFE_INTEGER, { nullable: true }), code: str(64), message: str(300) }
};

export const SCHEMA: Record<Direction, Record<string, Record<string, Spec>>> = { e2c: E2C, c2e: C2E };

export type Message = { id: number; type: string } & Record<string, unknown>;

function check(spec: Spec, value: unknown, where: string): void {
  if (value === undefined) { if (spec.optional) return; throw new ProtocolViolation('schema', `${where} is missing`); }
  if (value === null) { if (spec.nullable) return; throw new ProtocolViolation('schema', `${where} may not be null`); }
  switch (spec.t) {
    case 'str':
      if (typeof value !== 'string') throw new ProtocolViolation('schema', `${where} must be a string`);
      if (value.length > spec.max) throw new ProtocolViolation('size', `${where} is longer than ${spec.max}`);
      if (spec.pattern && !spec.pattern.test(value)) throw new ProtocolViolation('schema', `${where} has an invalid form`);
      return;
    case 'int':
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < (spec.min ?? 0) || value > (spec.max ?? Number.MAX_SAFE_INTEGER)) throw new ProtocolViolation('schema', `${where} must be a whole number in range`);
      return;
    case 'bool':
      if (typeof value !== 'boolean') throw new ProtocolViolation('schema', `${where} must be true or false`);
      return;
    case 'enum':
      if (typeof value !== 'string' || !spec.values.includes(value)) throw new ProtocolViolation('schema', `${where} must be one of ${spec.values.join(', ')}`);
      return;
    case 'obj': {
      if (typeof value !== 'object' || Array.isArray(value)) throw new ProtocolViolation('schema', `${where} must be an object`);
      for (const key of Object.keys(value)) if (!(key in spec.fields)) throw new ProtocolViolation('extra_key', `${where} has no field ${JSON.stringify(key).slice(0, 80)}`);
      for (const [key, sub] of Object.entries(spec.fields)) check(sub, (value as Record<string, unknown>)[key], `${where}.${key}`);
      return;
    }
    case 'arr':
      if (!Array.isArray(value)) throw new ProtocolViolation('schema', `${where} must be a list`);
      if (value.length > spec.max) throw new ProtocolViolation('size', `${where} has more than ${spec.max} items`);
      value.forEach((item, i) => check(spec.of, item, `${where}[${i}]`));
      return;
    case 'json':
      if (Buffer.byteLength(JSON.stringify(value)) > spec.maxBytes) throw new ProtocolViolation('size', `${where} is larger than ${spec.maxBytes} bytes`);
      return;
  }
}

/** Checks one decoded value as a message travelling in `direction`; returns it typed, or throws ProtocolViolation. */
export function checkMessage(direction: Direction, value: unknown): Message {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ProtocolViolation('schema', 'a message is a JSON object');
  const m = value as Record<string, unknown>;
  if (typeof m.type !== 'string') throw new ProtocolViolation('schema', 'a message has a type');
  const fields = SCHEMA[direction][m.type];
  if (!fields) throw new ProtocolViolation('unknown_type', `${direction === 'e2c' ? 'the executor' : 'the coordinator'} may not send ${JSON.stringify(m.type).slice(0, 60)}`);
  check({ t: 'obj', fields: { id: int(1), type: str(64), ...fields } }, m, m.type);
  return m as Message;
}

// ---------------------------------------------------------------------------------------------------------------
// Rows the executor may hand the ledger (validated beyond the frame schema; the coordinator stamps attempt and cell)

const CALL_KEYS = ['type', 'action_id', 'attempt_id', 'cell', 'turn', 'request_id', 'tool_call_id', 'index_in_reply', 'tool', 'args', 'refused', 'planned_atomic', 'dispatched_atomic', 'ok', 'error_code', 'started_at', 'duration_ms', 'result_bytes', 'result_sha256'];
const ATOMIC_KEYS = ['type', 'action_id', 'attempt_id', 'cell', 'phase', 'seq', 'step', 'kind', 'target', 'value_length', 'key', 'ms', 'url_length', 'expect', 'at', 'action', 'assertion', 'continued', 'code', 'late', 'duration_ms', 'op'];
const WAIT_KEYS = ['type', 'action_id', 'attempt_id', 'cell', 'step', 'requested_ms', 'actual_ms', 'cancelled', 'code'];
const OBSERVATION_KEYS = ['type', 'attempt_id', 'cell', 'turn', 'action_id', 'tool_call_id', 'kind', 'requested', 'mode', 'document', 'eligible', 'would_mode', 'fallback_reason', 'reachability', 'result_bytes'];

export const ROW_KEYS: Record<'actions' | 'observations', Record<string, readonly string[]>> = {
  actions: { call: CALL_KEYS, atomic: ATOMIC_KEYS, wait: WAIT_KEYS },
  observations: { tool_observation: OBSERVATION_KEYS }
};

/**
 * Why a row from the executor may not be written (null when it may). `extraKeys` lets a deployment accept fields the
 * agent loop adds later without loosening the type list. The attempt id must be the issued one; cell is overwritten.
 */
export function rowProblem(file: 'actions' | 'observations', row: unknown, attemptId: string, extraKeys: readonly string[] = []): string | null {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return 'a row is a JSON object';
  const r = row as Record<string, unknown>;
  const allowed = ROW_KEYS[file][String(r.type)];
  if (!allowed) return `${file} rows of type ${JSON.stringify(r.type).slice(0, 40)} are not the executor's to write`;
  for (const key of Object.keys(r)) if (!allowed.includes(key) && !extraKeys.includes(key)) return `a ${String(r.type)} row has no field ${JSON.stringify(key).slice(0, 60)}`;
  if (r.attempt_id !== attemptId) return 'a row names another attempt';
  for (const [key, value] of Object.entries(r)) {
    if (typeof value === 'string' && value.length > 4096) return `${key} is longer than 4096`;
    if (value !== null && typeof value === 'object' && Buffer.byteLength(JSON.stringify(value)) > 32 * 1024) return `${key} is larger than 32 KiB`;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// Site paths

/**
 * A site path from the executor: 'violation' when it is not a relative path at all (a scheme, a host, a backslash,
 * control characters), 'outside' when it is relative but leaves the issued entry prefix (dot segments included, also
 * percent-encoded), else 'inside'.
 */
export function classifySitePath(path: string, entryPrefix: string): 'inside' | 'outside' | 'violation' {
  if (!path.startsWith('/') || path.startsWith('//') || /[\\\s\x00-\x1f\x7f]/.test(path) || /^\/[a-z][a-z0-9+.-]*:/i.test(path)) return 'violation';
  const [pathname] = path.split(/[?#]/, 1);
  let segments: string[];
  try { segments = pathname.split('/').map(s => decodeURIComponent(s)); } catch { return 'violation'; }
  if (segments.some(s => s === '.' || s === '..' || s.includes('/') || s.includes('\\'))) return 'outside';
  return pathname === entryPrefix || pathname.startsWith(`${entryPrefix}/`) ? 'inside' : 'outside';
}
