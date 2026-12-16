import type { AppConfig, TypingCadenceOptions, TypingSpeedTier } from '../../core/options.js';
import { isTypingSpeedTier } from '../../capabilities/providers/typingCadence.js';
import { DEFAULT_PROFILE } from '../../profiles.js';
import { matchesSite } from '../runtimeHelpers.js';

export interface ResolvedActionTyping {
  speed?: TypingSpeedTier;
  typing?: Partial<TypingCadenceOptions>;
  preferFastProvider: boolean;
  effectiveTier: TypingSpeedTier;
}

/**
 * Resolve effective typing tier and cadence overrides for one `type` or `fill` action (#14).
 * Precedence: action `{speed, typing}` > `browser.typing.siteRules` > `browser.fastInputSites` > `profiles[profile].typing` > `browser.typing`.
 */
export function resolveActionTyping(
  config: AppConfig,
  profile: string | undefined,
  url: string,
  actionSpeed?: TypingSpeedTier,
  actionTyping?: Partial<TypingCadenceOptions>
): ResolvedActionTyping {
  const globalTyping = config.browser.typing;
  const profileRaw = profile && profile !== DEFAULT_PROFILE ? config.profiles?.[profile]?.typing : undefined;
  const profileSpeed = isTypingSpeedTier(profileRaw) ? profileRaw : profileRaw?.tier;
  const profileOpts = typeof profileRaw === 'object' && profileRaw !== null ? profileRaw : undefined;

  const siteRule = (globalTyping?.siteRules ?? []).find(rule => Boolean(rule?.site) && matchesSite(url, [rule.site]));
  const siteSpeed = siteRule?.speed ?? siteRule?.typing?.tier;
  const siteOpts = siteRule?.typing;
  const legacyFastSite = !actionSpeed && !actionTyping && !siteRule && matchesSite(url, config.browser.fastInputSites);

  const speed = actionSpeed ?? actionTyping?.tier ?? siteSpeed ?? profileSpeed ?? globalTyping?.tier;
  let merged: Partial<TypingCadenceOptions> | undefined;
  if (actionSpeed || actionTyping?.tier) {
    merged = actionTyping ? { ...actionTyping } : undefined;
  } else if (siteSpeed) {
    merged = siteOpts || actionTyping ? { ...siteOpts, ...actionTyping } : undefined;
  } else if (profileSpeed) {
    merged = profileOpts || siteOpts || actionTyping ? { ...profileOpts, ...siteOpts, ...actionTyping } : undefined;
  } else if (profileOpts || siteOpts || actionTyping) {
    merged = { ...profileOpts, ...siteOpts, ...actionTyping };
  }

  const effectiveTier: TypingSpeedTier = speed ?? (legacyFastSite ? 'fast' : 'slow');
  return {
    speed,
    typing: merged,
    preferFastProvider: Boolean(legacyFastSite),
    effectiveTier
  };
}
