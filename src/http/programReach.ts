import { currentPrincipal } from '../core/auth/access.js';
import { authorize, seesProfile, SCOPES } from '../core/auth/policy.js';
import type { RecipeService } from '../ecosystem/recipes/service.js';
import type { AppConfig } from '../types.js';
import type { AccessControl } from './accessControl.js';

/** What a script does with the pages of its person. The settings of Waymark itself are not its business. */
const MAY = SCOPES.filter(scope => scope !== 'admin');

/**
 * How a program that Waymark runs for an automation finds this Waymark: its address, and where access asks for one, a
 * token that ends with the run. The command line and its Python client read both from the environment, so a script needs
 * no settings of its own. Started with a limited token it gets no more than that token has, also where none is asked for:
 * what it does is chosen by the inputs, and those come from whoever starts it.
 */
export function programReach(config: AppConfig, access: AccessControl, port: () => number): NonNullable<RecipeService['reach']> {
  return ({ name, profiles, ttlMs }) => {
    const { host } = config.server, url = `http://${host.includes(':') ? `[${host}]` : host}:${port()}`;
    const caller = currentPrincipal();
    if (!caller || caller.scopes.includes('admin')) return access.mode === 'token' ? { url, ...access.tokens.lend({ name, scopes: MAY, profiles, ttlMs }) } : { url, end: () => undefined };
    return { url, ...access.tokens.lend({
      name, scopes: MAY.filter(scope => authorize(caller, { scope }).ok), ttlMs: Math.min(ttlMs, (caller.expiresAt ?? Infinity) - Date.now()),
      profiles: caller.profiles === '*' ? profiles : profiles === '*' ? [...caller.profiles] : profiles.filter(profile => seesProfile(caller, profile))
    }) };
  };
}
