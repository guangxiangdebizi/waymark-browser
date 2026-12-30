import type { Request, RequestHandler, Response } from 'express';
import { identify, runAs, underItsName, type Actor } from '../audit/Actor.js';
import type { AuditLog } from '../audit/AuditLog.js';
import { withAccess, type AccessContext } from '../core/auth/access.js';
import { ensureMasterToken } from '../core/auth/masterToken.js';
import { actorAuth, authorize, DEFAULT_ACCESS_MODE, LOCAL_PRINCIPAL, MASTER_PRINCIPAL, type AccessMode, type Principal } from '../core/auth/policy.js';
import { routeRule } from '../core/auth/routePolicy.js';
import { hashToken, healthProof, isChallenge, MASTER_ID, sameHash, tokenIdOf, type TokenStore } from '../core/auth/tokenStore.js';
import { refuseWebRequest } from '../core/auth/webOrigin.js';
import type { ErrorCode } from '../errors.js';
import type { AppConfig } from '../types.js';

type TokenProblem = Extract<ErrorCode, 'TOKEN_REQUIRED' | 'TOKEN_INVALID' | 'TOKEN_REVOKED' | 'TOKEN_EXPIRED'>;
type Authentication = { ok: true; principal: Principal } | { ok: false; code: TokenProblem; tokenId?: string };

const PROBLEMS: Record<TokenProblem, string> = {
  TOKEN_REQUIRED: 'This Waymark requires an access token (Authorization: Bearer wmk_…). The waymark command line finds the token of this computer by itself; for another program make one with: waymark tokens create.',
  TOKEN_INVALID: 'Unknown access token.',
  TOKEN_REVOKED: 'This access token was revoked.',
  TOKEN_EXPIRED: 'This access token has expired.'
};
/** One ledger entry per kind of refusal and minute: a page can ask in a loop, and the ledger is not its to fill. */
const REPEAT_MS = 60_000;
const REPEAT_LIMIT = 500;
/** setTimeout counts in 32 bits; a stream does not stay open for weeks anyway. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** The credentials, rights and refusals of every request to the control plane (#112). */
export class AccessControl {
  private readonly masters = new Map<number, string>();
  private readonly reported = new Map<string, { at: number; more: number }>();
  private readonly contexts = new WeakMap<Request, AccessContext>();
  private readonly open = new Map<string, Set<Response>>();

  constructor(private readonly config: AppConfig, private readonly audit: AuditLog, readonly tokens: TokenStore, private readonly env?: NodeJS.ProcessEnv) {
    if (this.mode === 'token' && config.server.port) this.master(config.server.port);
  }

  get mode(): AccessMode { return this.config.access?.mode ?? DEFAULT_ACCESS_MODE; }

  setMode(mode: AccessMode, port: number): void {
    // The file is there before the first request is refused, so the command line never meets a Waymark it cannot enter.
    if (mode === 'token') this.master(port);
    this.config.access = { ...this.config.access, mode };
  }

  /** The token of this Waymark. Only for its own programs: the desktop window, and the file the command line reads. */
  master(port: number): string {
    let token = this.masters.get(port);
    if (!token) this.masters.set(port, token = ensureMasterToken(port, this.env));
    return token;
  }

  private portOf(req: Request): number { return this.config.server.port || req.socket.localPort || 0; }
  private ownHost(req: Request): string {
    const { host } = this.config.server;
    return `${host === '::1' ? '[::1]' : host}:${this.portOf(req)}`;
  }

  private authenticate(req: Request): Authentication {
    const presented = /^Bearer\s+(\S+)$/i.exec(req.get('authorization') ?? '')?.[1];
    // Without tokens a header meant for something else stays without meaning, as it always was.
    if (!presented || (this.mode !== 'token' && !presented.startsWith('wmk_'))) {
      return this.mode === 'token' ? { ok: false, code: presented ? 'TOKEN_INVALID' : 'TOKEN_REQUIRED' } : { ok: true, principal: LOCAL_PRINCIPAL };
    }
    if (tokenIdOf(presented) === MASTER_ID) {
      return sameHash(hashToken(presented), hashToken(this.master(this.portOf(req)))) ? { ok: true, principal: MASTER_PRINCIPAL } : { ok: false, code: 'TOKEN_INVALID' };
    }
    return this.tokens.verify(presented);
  }

  /** Before anything reads the body: web pages out, then the token, then the route. */
  readonly guard: RequestHandler = (req, res, next) => {
    const refusal = refuseWebRequest({
      method: req.method, path: req.path, host: req.get('host'), ownHost: this.ownHost(req), origin: req.get('origin'),
      fetchSite: req.get('sec-fetch-site'), fetchMode: req.get('sec-fetch-mode'), fetchDest: req.get('sec-fetch-dest')
    });
    if (refusal) {
      this.report('web', req, { reason: refusal.kind, origin: req.get('origin')?.slice(0, 200), host: refusal.kind === 'host' ? req.get('host')?.slice(0, 200) : undefined });
      res.status(403).json({ error: refusal.error });
      return;
    }
    const rule = routeRule(req.method, req.path);
    const auth = this.authenticate(req);
    if (!auth.ok) {
      if (rule === 'public') { next(); return; }
      this.refuseToken(req, res, auth);
      return;
    }
    const { principal } = auth;
    if (rule !== 'public') {
      const verdict = authorize(principal, { scope: rule.scope, global: rule.profiles !== 'checked' });
      if (!verdict.ok) {
        this.report('scope', req, { code: 'ACCESS_DENIED', reason: verdict.reason }, principal);
        res.status(403).json({ error: verdict.reason, code: 'ACCESS_DENIED', requiredScope: rule.scope });
        return;
      }
    }
    if (principal.kind !== 'local') this.contexts.set(req, { principal });
    next();
  };

  /** After the body is read, because the parser's callbacks would lose the context: the rest of the request runs with its rights. */
  readonly enter: RequestHandler = (req, res, next) => {
    const context = this.contexts.get(req);
    if (!context) { next(); return; }
    answerRefusals(res, context);
    res.once('finish', () => { if (context.denied) this.report('service', req, { code: 'ACCESS_DENIED', reason: context.denied.message, ...pick(context.denied.data) }, context.principal); });
    this.trackStream(res, context.principal);
    withAccess(context, () => context.principal.kind === 'token' ? runAs(apiActor(context.principal, req), () => next()) : next());
  };

  /** An event stream outlives the check at its start: it ends with the token. */
  private trackStream(res: Response, { tokenId, expiresAt }: Principal): void {
    if (!tokenId) return;
    const open = this.open.get(tokenId) ?? new Set<Response>();
    this.open.set(tokenId, open.add(res));
    const left = expiresAt === undefined ? Infinity : expiresAt - Date.now();
    const timer = left < MAX_TIMER_MS ? setTimeout(() => endStream(res), left) : undefined;
    timer?.unref();
    res.once('close', () => { clearTimeout(timer); open.delete(res); if (!open.size) this.open.delete(tokenId); });
  }

  revoke(id: string) {
    const record = this.tokens.revoke(id);
    if (record) for (const res of this.open.get(id) ?? []) endStream(res);
    return record;
  }

  /** Who is calling, for the MCP sessions the server keeps. */
  principalOf(req: Request): Principal { return this.contexts.get(req)?.principal ?? LOCAL_PRINCIPAL; }

  /** `/health?challenge=…&token=<id>`: proof that this is the Waymark which issued the token (left out: the master token). */
  proof(req: Request): { proof?: string } {
    const { challenge, token } = req.query;
    if (!isChallenge(challenge)) return {};
    const id = typeof token === 'string' ? token : MASTER_ID;
    const hash = id === MASTER_ID ? (this.mode === 'token' ? hashToken(this.master(this.portOf(req))) : undefined) : this.tokens.proofHash(id);
    return hash ? { proof: healthProof(hash, this.ownHost(req), challenge) } : {};
  }

  private refuseToken(req: Request, res: Response, problem: Extract<Authentication, { ok: false }>): void {
    const { code, tokenId } = problem;
    this.report('token', req, { code, ...(tokenId ? { tokenId } : {}) });
    res.status(401).set('WWW-Authenticate', `Bearer realm="waymark"${code === 'TOKEN_REQUIRED' ? '' : ', error="invalid_token"'}`);
    if (req.path === '/mcp' && req.method === 'POST') {
      res.json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: PROBLEMS[code], data: { code } } });
    } else if (req.accepts(['json', 'html']) === 'html') {
      res.type('html').send('<!doctype html><meta charset="utf-8"><title>Waymark</title><p>This Waymark requires an access token, so its console opens only in the Waymark window.</p>');
    } else res.json({ error: PROBLEMS[code], code });
  }

  private report(kind: string, req: Request, detail: Record<string, unknown>, principal?: Principal): void {
    const route = `${req.method} ${req.path}`.slice(0, 200), now = Date.now();
    const key = JSON.stringify([kind, principal?.tokenId, detail.code ?? detail.reason, detail.origin, kind === 'web' ? '' : route]);
    const last = this.reported.get(key);
    if (last && now - last.at < REPEAT_MS) { last.more++; return; }
    if (this.reported.size >= REPEAT_LIMIT) this.reported.clear();
    this.reported.set(key, { at: now, more: 0 });
    this.audit.record({
      ...(principal ? { actor: apiActor(principal, req) } : { actor: { agent: 'unknown', source: 'unknown', transport: 'http-api' } }), action: 'access.denied', status: 'warning',
      detail: { route, ...Object.fromEntries(Object.entries(detail).filter(([, value]) => value !== undefined)), ...(last?.more ? { repeatedBefore: last.more } : {}) }
    });
  }

  close(): void { this.tokens.close(); }
}

const pick = (data: Record<string, unknown>) => ({ ...(data.profile !== undefined ? { profile: data.profile } : {}), ...(data.page !== undefined ? { page: data.page } : {}) });

/** What a token does over the HTTP API is an agent's work in the ledger, under the token's id and the name its caller gives. */
function apiActor(principal: Principal, req: Request): Actor {
  const said = identify({ headers: req.headers });
  return underItsName({ agent: 'unknown', source: 'declared', session: `token:${principal.tokenId}`, sessionSource: 'declared', transport: said.transport === 'cli' ? 'cli' : 'http-api', auth: actorAuth(principal) }, said);
}

function endStream(res: Response): void {
  if (String(res.getHeader('content-type') ?? '').includes('text/event-stream') && res.req.method === 'GET') res.destroy();
}

/** A route that turns any failure into its own 400 or 404 still answers 403 when the failure was a refusal. */
function answerRefusals(res: Response, context: AccessContext): void {
  const status = res.status.bind(res);
  res.status = code => status(code >= 400 && context.denied ? 403 : code);
}
