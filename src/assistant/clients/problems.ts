import { API_KEY_RE } from '../../ecosystem/secretText.js';
import { provider } from '../providers.js';
import type { Connection, Reason } from '../types.js';

/**
 * What a refusal means and what a person can do about it. Providers say the same thing in a dozen ways: money is 402, 429,
 * 400 or 403, an unknown model is 404 or 400, and a wrong key is not always 401. So its own code decides first, then its
 * words, and the status last.
 */

export interface Help { do: 'open' | 'edit' | 'model' | 'again' | 'new' | 'set-up'; what?: 'keys' | 'credit'; href?: string }

export class ModelError extends Error {
  readonly reason: Reason;
  readonly provider: string;
  readonly status?: number;
  /** Asking once more may help, after this many milliseconds if the provider said so. */
  readonly again: boolean;
  readonly waitMs?: number;
  constructor(reason: Reason, message: string, more: { provider?: string; status?: number; again?: boolean; waitMs?: number } = {}) {
    super(message);
    this.name = 'ModelError';
    this.reason = reason;
    this.provider = more.provider ?? '';
    this.status = more.status;
    this.again = more.again ?? false;
    this.waitMs = more.waitMs;
  }
}

/** Words that mean the same everywhere. The first that fits counts, so what is special stands above what is general. */
const WORDS: readonly [Reason, RegExp][] = [
  ['NOT_SERVED_HERE', /unsupported_country|country, region|(?:region|location|country) is not supported|not (?:available|supported) in your (?:country|region)|所在(?:地区|国家)/i],
  ['TOO_LONG', /context[_ -]?(?:length|window)|maximum context|prompt is too long|too many (?:input |prompt )?tokens|request_too_large|(?:input|prompt|message)s?.{0,40}(?:too long|exceed)|reduce the length|range of input length|上下文.{0,12}(?:超|过长)|(?:输入|内容).{0,6}(?:过长|超长)/i],
  ['NO_TOOLS', /(?:not|n't) support (?:tool|function)|(?:tool|function)[ _-]?(?:use|call(?:s|ing)?|s)? (?:is|are) not (?:supported|enabled)|no endpoints found that support tool|tool choice requires/i],
  ['NO_CREDIT', /insufficient[_ ]?(?:balance|credit|funds|user[_ ]quota)|credit[_ ]balance|billing_(?:not_active|error|hard_limit)|(?:spend|usage)_limit_(?:exceeded|reached)|insufficient_quota|exceeded_current_quota|exceeded your current quota|quota[ _](?:has been )?(?:exceeded|exhausted)|usage limit|payment required|out of credits|arrearage|overdue|blocked_api_access|余额不足|欠费|额度(?:不足|已用尽|已用完)|请充值|令牌额度/i],
  ['KEY_REFUSED', /api[_ -]?key.{0,30}(?:invalid|incorrect|not valid|expired|missing|disabled|revoked)|(?:invalid|incorrect|wrong|no|missing|expired).{0,20}(?:api[_ -]?key|x-api-key|token|credential)|api_key_invalid|authentication|unauthorized|无效的?(?:令牌|密钥|api)|(?:令牌|密钥).{0,8}(?:无效|错误|过期|不存在|禁用|不正确)/i],
  ['MODEL_GONE', /model[_ ]not[_ ](?:found|exist)|(?:model|模型).{0,80}(?:does not exist|not exist|not found|no longer|not available|unavailable|not supported|unsupported|not allowed|no access|不存在|无权|未开通|不可用|已下线)|(?:invalid|unknown|unsupported|no such|not a valid).{0,12}model|do(?:es)? not have access to (?:the )?model|no available channel|无可用渠道|only supported in v1\/responses/i],
  ['DECLINED', /content_(?:filter|policy)|content policy|sensitive|inspection.?failed|safety system|内容安全|敏感|违规/i],
  ['TOO_FAST', /rate[_ ]?limit|too many requests|slow_down|throttl|in_flight_budget|concurren|访问频率|请求过于频繁|速率限制/i],
  ['PROVIDER_DOWN', /overloaded|server_error|temporarily unavailable|capacity|try again later|系统繁忙|负载/i]
];
const BY_STATUS: Readonly<Record<number, Reason>> = { 401: 'KEY_REFUSED', 402: 'NO_CREDIT', 403: 'KEY_REFUSED', 404: 'WRONG_ADDRESS', 405: 'WRONG_ADDRESS', 408: 'PROVIDER_DOWN', 413: 'TOO_LONG', 429: 'TOO_FAST', 498: 'PROVIDER_DOWN', 529: 'PROVIDER_DOWN' };
/** After these the same question may well be answered a moment later. */
const PASSING: ReadonlySet<Reason> = new Set(['TOO_FAST', 'PROVIDER_DOWN', 'NOT_REACHED', 'ANSWER_BROKEN']);

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const word = (value: unknown): string => typeof value === 'string' || typeof value === 'number' ? String(value) : '';

/** Code and words out of any of the forms in use: an object, one inside `error`, a list of them, a text alone. */
export function saidIn(body: unknown): { codes: string[]; text: string } {
  const node = Array.isArray(body) ? body[0] : body;
  if (typeof node === 'string') return { codes: [], text: node };
  if (!isObject(node)) return { codes: [], text: '' };
  const own = isObject(node.base_resp) ? node.base_resp : isObject(node.error) ? node.error : isObject(node.response) && isObject(node.response.error) ? node.response.error : Array.isArray(node.errors) && isObject(node.errors[0]) ? node.errors[0] : node;
  const more = [own.details, own.metadata].filter(isObject);
  const codes = [own.code, own.type, own.status, own.status_code, node.code, node.type, ...more.flatMap(one => [one.error_code, one.limit_source, one.reason])].map(word).filter(Boolean);
  const inner = more.map(({ raw }) => word(raw)).find(Boolean);
  const text = word(own.message) || word(own.status_msg) || word(own.msg) || word(node.error) || word(node.message) || (typeof node.detail === 'string' ? node.detail : node.detail ? JSON.stringify(node.detail) : '');
  return { codes, text: inner && inner !== text ? `${text} ${inner}` : text };
}

/** No key ever stands in what is shown or kept, also not when a provider repeats it. */
export function withoutKeys(text: string, connection?: Pick<Connection, 'key' | 'headers'>): string {
  let out = text;
  for (const secret of [connection?.key, ...Object.values(connection?.headers ?? {})]) if (secret && secret.length >= 6) out = out.replaceAll(secret, '•••');
  return out.replace(API_KEY_RE, '•••');
}

const seconds = (value: string | null | undefined): number | undefined => {
  if (!value) return undefined;
  const number = Number(value);
  const ms = Number.isFinite(number) ? number * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
};

/** The meaning of what a provider answered, `body` as it came. `otherwise`: of a refusal without a status that nothing here knows. */
export function problemOf(connection: Connection, status: number | undefined, body: string | unknown, headers?: Headers, otherwise: Reason = 'PROVIDER_DOWN'): ModelError {
  const whose = provider(connection.provider);
  let read = body;
  const isText = typeof body === 'string';
  if (isText) try { read = JSON.parse(body) as unknown; } catch { /* a page, or words alone */ }
  const page = isText && /^\s*<(?:!doctype|html|\?xml|head|body)/i.test(body);
  const moved = status !== undefined && status >= 300 && status < 400 ? headers?.get('location') : undefined;
  const { codes, text } = page ? { codes: [], text: '' } : saidIn(read);
  const own = Object.entries(whose?.codes ?? {}).find(([, form]) => codes.some(code => form.test(code)))?.[0] as Reason | undefined;
  const all = `${codes.join(' ')} ${text}`;
  // A page or an empty 404 says nothing about models: nobody answers for them there. Nor does a page refuse a key: with 403 it comes from what stands in front of the provider.
  const byWords = page ? undefined : WORDS.find(([, words]) => words.test(all))?.[0];
  const waits = codes.includes('openrouter_in_flight_budget');
  // Inside an answer its code is often the status it would have had.
  const meant = status ?? codes.map(Number).find(code => code >= 400 && code < 600);
  const reason: Reason = waits ? 'TOO_FAST' : own ?? byWords ?? (meant === undefined ? otherwise : page && meant < 500 && meant !== 429 ? 'WRONG_ADDRESS' : BY_STATUS[meant] ?? (meant >= 500 ? 'PROVIDER_DOWN' : meant < 400 ? 'WRONG_ADDRESS' : 'NOT_TAKEN'));
  const words = withoutKeys(moved ? `it sends on to ${moved.slice(0, 200)}` : page ? 'a web page came back instead of an answer' : text.replace(/\s+/g, ' ').trim().slice(0, 500), connection) || 'no reason was given';
  const waitMs = headers ? Number(headers.get('retry-after-ms')) || seconds(headers.get('retry-after')) : undefined;
  return new ModelError(reason, `${connection.name}: ${words}${status && status >= 300 ? ` (${status})` : ''}`, {
    provider: connection.provider, status, again: PASSING.has(reason) && headers?.get('x-should-retry') !== 'false', waitMs
  });
}

const NETWORK: readonly [RegExp, string][] = [
  [/ENOTFOUND|EAI_AGAIN/, 'its name could not be found'], [/ECONNREFUSED/, 'nothing answers there'], [/CERT|SELF_SIGNED|UNABLE_TO|ALTNAME/i, 'its certificate is not trusted on this computer'],
  [/system proxy cannot be read/, 'the system proxy is set by a script, which only the desktop app can read'], [/CONNECT with 407/, 'the proxy wants a user name'], [/CONNECT with/, 'the proxy could not reach it'], [/ETIMEDOUT|timed? ?out/i, 'it did not answer in time'], [/ECONNRESET|EPIPE|socket hang up|aborted|terminated/i, 'the connection was cut']
];
/** A request that did not even get an answer. */
export function notReached(connection: Connection, error: unknown): ModelError {
  if (error instanceof ModelError) return error;
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  const said = cause instanceof Error ? `${(cause as NodeJS.ErrnoException).code ?? ''} ${cause.message}` : String(cause);
  const host = new URL(connection.baseUrl).host;
  return new ModelError('NOT_REACHED', `${connection.name}: ${host} was not reached, ${NETWORK.find(([form]) => form.test(said))?.[1] ?? withoutKeys(said.trim(), connection).slice(0, 200)}`, { provider: connection.provider, again: !/CERT|SELF_SIGNED|ALTNAME|407/i.test(said) });
}

const HELPS: Readonly<Record<Reason, readonly (Help['do'] | 'keys' | 'credit')[]>> = {
  NO_CONNECTION: ['set-up'], CONNECTION_GONE: ['model'], KEY_REFUSED: ['keys', 'edit'], NO_CREDIT: ['credit', 'model'], TOO_FAST: ['again', 'model'], MODEL_GONE: ['model'], NO_TOOLS: ['model'], TOO_LONG: ['new', 'model'], TOO_SMALL: ['model'],
  NOT_REACHED: ['again', 'edit'], WRONG_ADDRESS: ['edit', 'again'], NOT_SERVED_HERE: ['edit', 'model'], PROVIDER_DOWN: ['again', 'model'], ANSWER_BROKEN: ['again', 'model'], NOT_TAKEN: ['again', 'model'], DECLINED: ['new'],
  WENT_ROUND: ['again', 'new'], RESTARTED: ['again']
};
/** What a person can do now, with the page of the provider where one is known. */
export function helpsFor(reason: Reason, providerId?: string): Help[] {
  const whose = provider(providerId);
  return HELPS[reason].flatMap((help): Help[] => {
    if (help !== 'keys' && help !== 'credit') return [{ do: help }];
    const href = help === 'credit' ? whose?.creditPage ?? whose?.keyPage : whose?.keyPage;
    return href ? [{ do: 'open', what: help, href }] : [];
  });
}
