/**
 * Who may do what on the local control plane (#112). Pure data and pure functions: no request, store or clock.
 *
 * A principal is what the server made of a request's credentials, never what the caller says about itself
 * (src/audit/Actor.ts has that). A call needs a scope and, when it touches a profile, that profile; whatever a rule does
 * not list is refused.
 */
export const SCOPES = ['read', 'act', 'cookies', 'evaluate', 'profiles', 'admin'] as const;
export type Scope = typeof SCOPES[number];
export const isScope = (value: unknown): value is Scope => typeof value === 'string' && (SCOPES as readonly string[]).includes(value);

/**
 * `local`: a program on this computer that sent no token, while the mode is legacy-loopback.
 * `master`: the token of this Waymark, which the CLI and the desktop window read from a private file.
 * `token`: a token the owner made, with its scopes and profiles.
 */
export type PrincipalKind = 'local' | 'master' | 'token';
export interface Principal {
  kind: PrincipalKind;
  tokenId?: string;
  name?: string;
  scopes: readonly Scope[];
  /** Profile names, or '*' for every profile, those added later included. */
  profiles: readonly string[] | '*';
  /** Milliseconds since 1970. */
  expiresAt?: number;
}

export const ACCESS_MODES = ['legacy-loopback', 'token'] as const;
export type AccessMode = typeof ACCESS_MODES[number];
export const isAccessMode = (value: unknown): value is AccessMode => (ACCESS_MODES as readonly unknown[]).includes(value);
/** The `access` group of the configuration. */
export interface AccessOptions { mode?: AccessMode }
/** An upgrade must not lock out a client that never heard of tokens, so requiring them is the owner's choice. */
export const DEFAULT_ACCESS_MODE: AccessMode = 'legacy-loopback';

const everything = (kind: PrincipalKind): Principal => ({ kind, scopes: SCOPES, profiles: '*' });
export const LOCAL_PRINCIPAL = everything('local');
export const MASTER_PRINCIPAL = everything('master');

/** What one call needs. `global`: it shows or changes something that belongs to no single profile. */
export interface AccessNeed { scope?: Scope; profile?: string; global?: boolean }
export type Verdict = { ok: true } | { ok: false; reason: string; need: AccessNeed };

export const isRestricted = (principal: Principal): boolean => principal.profiles !== '*';
export const seesProfile = (principal: Principal, profile: string): boolean => principal.profiles === '*' || principal.profiles.includes(profile);

export function authorize(principal: Principal, need: AccessNeed): Verdict {
  const refuse = (reason: string): Verdict => ({ ok: false, reason, need });
  if (need.scope && !principal.scopes.includes('admin') && !principal.scopes.includes(need.scope)) return refuse(`This token does not have the "${need.scope}" scope.`);
  if (need.profile !== undefined && !seesProfile(principal, need.profile)) return refuse(`This token is not allowed to use profile "${need.profile}".`);
  if (need.global && isRestricted(principal)) return refuse('This covers every profile, and this token is limited to some.');
  return { ok: true };
}

/** What the ledger keeps of a principal; the program without a token stays as unmarked as it was before. */
export type ActorAuth = Pick<Principal, 'kind' | 'tokenId' | 'name' | 'scopes' | 'profiles'>;
export function actorAuth(principal: Principal | undefined): ActorAuth | undefined {
  if (!principal || principal.kind === 'local') return undefined;
  const { kind, tokenId, name, scopes, profiles } = principal;
  return { kind, ...(tokenId ? { tokenId } : {}), ...(name ? { name } : {}), scopes, profiles };
}
