import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { canonicalSha256 } from '../canonical.js';

/**
 * Company gateway configuration (review r6 §8 G1; decision 6). Question: may this process send a request through the
 * company gateway, to where, as whom, under which mapping and cap? Invariants:
 * - The configuration lives outside the repository (a file named by the run config or an environment variable); the
 *   base URL and the credential are environment variables it names and are read at send time; none of them is ever
 *   written to the run record, a command line, a log or the ledger.
 * - Anything missing or unknown stops before the first request: no file, a file inside the repository, an unknown key,
 *   an unset endpoint or credential variable, a base URL that is not https (a loopback stub only for offline tests),
 *   one that carries a query, credentials or fragment, a host of an official provider API, a path not on the allow
 *   list, no spend cap, no authorization record. There is no default endpoint and no fallback to the official one.
 */

export class GatewayConfigError extends Error {}

export interface GatewayConfig {
  schema: 'wm-gateway-config/1';
  kind: 'company-deepseek-chat';
  route_id: string;
  /** Environment variable holding the gateway base URL (scheme + host [+ path prefix]). */
  endpoint_ref: string;
  /** Environment variable holding the credential (sent as a bearer token). */
  credential_ref: string;
  /** Opaque id of the company billing scope the requests are charged to (not a secret). */
  billing_scope_ref: string;
  model: 'deepseek-flash';
  /** Model names the gateway may report for this route; anything else is a drift (price_unresolved). */
  allowed_reported_models: string[];
  /** Paths the client may call under the base URL. */
  allowed_paths: string[];
  /** Usage mapping version (gateway/mapping.ts) and its digest; another mapping is refused. */
  mapping_version: string;
  mapping_sha: string;
  thinking: 'enabled' | 'disabled';
  timeout_ms: number;
  stream: false;
  /** https for a real gateway; loopback-stub only for offline tests (refused by the run preflight). */
  transport: 'https' | 'loopback-stub';
  /** Response headers that may carry gateway ids (names only; values kept, nothing else of the headers). */
  id_headers: string[];
  /** Fixed reference rates (USD per 1M tokens, DeepSeek off-peak by review r6 §8 G2) and the cap in that reference. */
  fixed_reference: { currency: 'USD'; input_cache_hit: number; input_plain: number; output: number };
  /**
   * Spend cap and the reservation each request takes, nano USD at the fixed reference. Review r8 §4.1: a request is
   * sent only when its worst-case quote (request_bound) fits the reservation, so the reservation is an upper bound of
   * what one request can cost, not a guess.
   */
  spend_cap: { reference_nano: string; reserve_per_request_nano: string };
  /**
   * Review r8 §4.1 (预留不一定覆盖单次费用): what one request may cost at most, proven from the request itself before it is
   * sent. Input tokens are bounded by the UTF-8 bytes of the request body (a token of a byte-level tokenizer covers at
   * least one byte) plus the template and tool rendering the route adds (overhead_tokens_base + overhead_tokens_per_item
   * per message and per tool); output by max_tokens, which every request carries (max_output_tokens; a run's sampling
   * may lower it, never raise it). With thinking enabled the billed output can exceed max_tokens, so the authorised route
   * must state its own ceiling (billable_output_tokens); without it nothing is sent. Rates are the highest the route may
   * bill (worst_rates, e.g. the peak window), at least the fixed reference. After the reply, usage above either bound or
   * a cost above the reservation is a violation that halts the route.
   */
  request_bound: {
    max_output_tokens: number;
    billable_output_tokens: number | null;
    overhead_tokens_base: number;
    overhead_tokens_per_item: number;
    worst_rates: { currency: 'USD'; input: number; output: number };
  };
  /**
   * Review r8 §6.5 (计量不明停批): a reply whose cost cannot be settled (no or invalid usage, a send that may have
   * left without a reply) halts the route when true. Model drift, a bound violation and a changed route always halt.
   */
  stop_on_unknown_cost: boolean;
  /**
   * Review r7 §5 row 2: the directory (absolute, outside the repository) of this route's spend ledger, shared by every
   * process that uses the route, so the cap holds across processes and runs (providers/gateway.SpendGuard).
   */
  spend_ledger: string;
  /** Who authorised real calls, when, for what; null means no real call may be sent. */
  authorization: { by: string; at: string; scope: string } | null;
}

const KEYS = ['schema', 'kind', 'route_id', 'endpoint_ref', 'credential_ref', 'billing_scope_ref', 'model', 'allowed_reported_models', 'allowed_paths', 'mapping_version', 'mapping_sha', 'thinking', 'timeout_ms', 'stream', 'transport', 'id_headers', 'fixed_reference', 'spend_cap', 'request_bound', 'stop_on_unknown_cost', 'spend_ledger', 'authorization'];
const BOUND_KEYS = ['max_output_tokens', 'billable_output_tokens', 'overhead_tokens_base', 'overhead_tokens_per_item', 'worst_rates'];
/** Hosts of official provider APIs: a gateway route must never point there (decision 6). */
export const OFFICIAL_HOSTS = [/(^|\.)deepseek\.com$/i, /(^|\.)openai\.com$/i, /(^|\.)anthropic\.com$/i];
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

export function gatewayConfigProblems(raw: unknown): string[] {
  const p: string[] = [];
  if (!isObj(raw)) return ['the gateway config is not a JSON object'];
  for (const k of Object.keys(raw)) if (!KEYS.includes(k)) p.push(`unknown key ${k}`);
  for (const k of KEYS) if (!(k in raw)) p.push(`missing ${k}`);
  if (raw.schema !== 'wm-gateway-config/1') p.push('schema');
  if (raw.kind !== 'company-deepseek-chat') p.push('kind');
  if (raw.model !== 'deepseek-flash') p.push('model must be deepseek-flash (review r6 §8: Flash smoke only)');
  for (const k of ['endpoint_ref', 'credential_ref'] as const) if (typeof raw[k] !== 'string' || !ENV_NAME.test(raw[k] as string)) p.push(`${k} must name an environment variable`);
  for (const k of ['route_id', 'billing_scope_ref', 'mapping_version', 'mapping_sha'] as const) if (typeof raw[k] !== 'string' || !(raw[k] as string).length) p.push(`${k}`);
  if (!Array.isArray(raw.allowed_reported_models) || !raw.allowed_reported_models.length) p.push('allowed_reported_models');
  if (!Array.isArray(raw.allowed_paths) || !raw.allowed_paths.length || raw.allowed_paths.some(x => typeof x !== 'string' || !/^\/[A-Za-z0-9/_.-]*$/.test(x))) p.push('allowed_paths');
  if (raw.thinking !== 'enabled' && raw.thinking !== 'disabled') p.push('thinking must be set explicitly');
  if (!Number.isInteger(raw.timeout_ms) || (raw.timeout_ms as number) < 1000 || (raw.timeout_ms as number) > 600_000) p.push('timeout_ms');
  if (raw.stream !== false) p.push('stream must be false (first version is non-streaming)');
  if (raw.transport !== 'https' && raw.transport !== 'loopback-stub') p.push('transport');
  if (!Array.isArray(raw.id_headers) || raw.id_headers.some(h => typeof h !== 'string' || !/^[a-z0-9-]+$/.test(h))) p.push('id_headers');
  const f = raw.fixed_reference;
  if (!isObj(f) || f.currency !== 'USD' || !['input_cache_hit', 'input_plain', 'output'].every(k => typeof f[k] === 'number' && (f[k] as number) >= 0)) p.push('fixed_reference');
  const cap = raw.spend_cap;
  if (!isObj(cap) || typeof cap.reference_nano !== 'string' || !/^\d+$/.test(cap.reference_nano) || typeof cap.reserve_per_request_nano !== 'string' || !/^[1-9]\d*$/.test(cap.reserve_per_request_nano)) p.push('spend_cap (a cap and a positive reservation per request, nano USD as decimal strings)');
  const b = raw.request_bound, whole = (v: unknown, min: number) => Number.isSafeInteger(v) && (v as number) >= min;
  if (!isObj(b) || Object.keys(b).some(k => !BOUND_KEYS.includes(k)) || BOUND_KEYS.some(k => !(k in b))) p.push(`request_bound needs exactly ${BOUND_KEYS.join(', ')}`);
  else {
    if (!whole(b.max_output_tokens, 1)) p.push('request_bound.max_output_tokens (a whole number >= 1: sent as max_tokens with every request)');
    if (b.billable_output_tokens !== null && !(whole(b.billable_output_tokens, 1) && (b.billable_output_tokens as number) >= (b.max_output_tokens as number))) p.push('request_bound.billable_output_tokens (null, or a whole number >= max_output_tokens)');
    if (raw.thinking === 'enabled' && b.billable_output_tokens === null) p.push('request_bound.billable_output_tokens: with thinking enabled the billed output can exceed max_tokens; the authorised route must state its ceiling (review r8 §4.1)');
    if (!whole(b.overhead_tokens_base, 0) || !whole(b.overhead_tokens_per_item, 0)) p.push('request_bound overheads (whole numbers >= 0)');
    const w = b.worst_rates;
    if (!isObj(w) || w.currency !== 'USD' || typeof w.input !== 'number' || typeof w.output !== 'number') p.push('request_bound.worst_rates { currency: "USD", input, output }');
    else if (isObj(f) && typeof f.input_plain === 'number' && typeof f.input_cache_hit === 'number' && typeof f.output === 'number' && (w.input < Math.max(f.input_plain, f.input_cache_hit) || w.output < f.output)) p.push('request_bound.worst_rates must be at least the fixed reference rates');
  }
  if (typeof raw.stop_on_unknown_cost !== 'boolean') p.push('stop_on_unknown_cost must be true or false');
  if (typeof raw.spend_ledger !== 'string' || !isAbsolute(raw.spend_ledger)) p.push('spend_ledger (an absolute directory outside the repository: the route\'s spend cap ledger, shared across processes)');
  const auth = raw.authorization;
  if (auth !== null && !(isObj(auth) && ['by', 'at', 'scope'].every(k => typeof auth[k] === 'string' && (auth[k] as string).length))) p.push('authorization');
  return p;
}

/** Reads and checks the gateway config. `ref` comes from the run config: a file path, or an environment variable naming one. */
export function loadGatewayConfig(ref: { config_file?: string; config_env?: string }, repoRoot: string, env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const path = ref.config_file ?? (ref.config_env ? env[ref.config_env] : undefined);
  if (!path) throw new GatewayConfigError(`no gateway configuration (${ref.config_env ? `${ref.config_env} is not set` : 'no config_file'}); nothing is sent and there is no fallback to the official endpoint`);
  if (!isAbsolute(path)) throw new GatewayConfigError('the gateway config path must be absolute');
  const rel = relative(resolve(repoRoot), resolve(path));
  if (!rel.startsWith('..') && !isAbsolute(rel)) throw new GatewayConfigError('the gateway config must live outside the repository');
  if (!existsSync(path)) throw new GatewayConfigError('the gateway config file does not exist; nothing is sent');
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, 'utf8')); } catch { throw new GatewayConfigError('the gateway config is not JSON'); }
  const problems = gatewayConfigProblems(raw);
  if (problems.length) throw new GatewayConfigError(`gateway config refused: ${problems.join('; ')}`);
  const ledger = relative(resolve(repoRoot), resolve((raw as GatewayConfig).spend_ledger));
  if (!ledger.startsWith('..') && !isAbsolute(ledger)) throw new GatewayConfigError('the spend ledger must live outside the repository');
  return raw as GatewayConfig;
}

/** The send-time endpoint: base URL from the environment, one allowed path; every rule of the header checked. */
export function resolveEndpoint(config: GatewayConfig, path: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!config.allowed_paths.includes(path)) throw new GatewayConfigError(`path ${path} is not allowed for route ${config.route_id}`);
  const base = env[config.endpoint_ref];
  if (!base) throw new GatewayConfigError(`${config.endpoint_ref} is not set; nothing is sent and there is no fallback to the official endpoint`);
  let url: URL;
  try { url = new URL(base); } catch { throw new GatewayConfigError(`${config.endpoint_ref} is not a URL`); }
  if (url.search || url.hash || url.username || url.password) throw new GatewayConfigError(`${config.endpoint_ref} must not carry a query, fragment or credentials`);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (config.transport === 'https' && url.protocol !== 'https:') throw new GatewayConfigError('a real gateway route must be https');
  if (config.transport === 'loopback-stub' && !(url.protocol === 'http:' && loopback)) throw new GatewayConfigError('a loopback stub must be http on a loopback address');
  if (OFFICIAL_HOSTS.some(re => re.test(url.hostname))) throw new GatewayConfigError(`${url.hostname} is an official provider API, not the company gateway; refused (decision 6)`);
  return `${url.origin}${url.pathname.replace(/\/$/, '')}${path}`;
}

/** The non-secret digest of the authorization record (who, when, scope); null without one. */
export const authorizationSha = (config: GatewayConfig) => (config.authorization ? canonicalSha256(config.authorization) : null);

/**
 * Review r8 §4.1 (外置文件仍随 provider 构造重读 … 冻结，逐发送验证): the sealed route. Everything a send depends on
 * — route, billing scope, model and reported-model whitelist, paths, mapping, thinking mode, id headers, prices, cap,
 * request bound, stop policy, spend ledger, transport and the variable names — and the authorization by its digest only.
 * The first session freezes it in the run record (config.describeProviders); every later session must show the same,
 * and every send re-reads the configuration and refuses when its seal differs.
 */
export function routeSeal(config: GatewayConfig): { seal: Record<string, unknown>; sha256: string } {
  const { authorization: _authorization, ...rest } = config;
  const seal = { ...rest, authorization_sha256: authorizationSha(config) };
  return { seal, sha256: canonicalSha256(seal) };
}
