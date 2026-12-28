import type { InputPace, InputPlan, InputPolicy, InputSignals, InputTier } from '../../core/inputPolicyTypes.js';
import type { SafetyManifest } from '../../core/safetyTypes.js';

const PACE: Readonly<Record<InputTier, InputPace>> = { local_fixture: 'brisk', standard_web: 'human', high_risk: 'careful' };

const parsed = (url: string): URL | undefined => { try { return new URL(url); } catch { return undefined; } };

/**
 * A page that cannot be anybody else's: a loopback address, a name reserved for tests and this machine (RFC 6761), an
 * empty or a local document. An address in the own network is not one: a router or a shop's till is there too.
 */
function isLocalPage(url: string): boolean {
  const at = parsed(url);
  if (!at) return false;
  if (at.protocol === 'about:' || at.protocol === 'file:' || at.protocol === 'data:') return true;
  if (at.protocol !== 'http:' && at.protocol !== 'https:') return false;
  const host = at.hostname.replace(/\.$/, '');
  return host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host) || /(^|\.)(localhost|test)$/.test(host);
}

/** The owner's rule for the origin; one for "*" counts when no other does, and cannot make every site brisk. */
function declared({ url, rules = [] }: InputSignals): InputTier | undefined {
  const origin = parsed(url)?.origin;
  // The settings of the console come last and win, as they do elsewhere.
  const latest = [...rules].reverse(), own = latest.find(rule => rule.origin !== '*' && parsed(rule.origin)?.origin === origin && origin !== 'null');
  const all = latest.find(rule => rule.origin === '*' && rule.tier !== 'local_fixture');
  return (own ?? all)?.tier;
}

const SECRET = /\b(?:cc-(?:number|csc|exp)|(?:current|new)-password|one-time-code)\b/i;

/** Asked in this order; the first that knows decides, and what no rule knows is an ordinary site. */
const RULES: ReadonlyArray<{ reason: string; tier: (signals: InputSignals) => InputTier | false | undefined }> = [
  { reason: 'browser.inputRules names this origin', tier: declared },
  { reason: 'a challenge is open on the tab', tier: signals => signals.challengeOpen && 'high_risk' },
  { reason: 'the page is on this machine', tier: signals => isLocalPage(signals.url) && 'local_fixture' },
  { reason: 'the site has pushed back on this profile lately', tier: signals => signals.speedFactor !== undefined && signals.speedFactor < 1 && 'high_risk' },
  { reason: 'a sign-in, payment or one-time-code form', tier: ({ target }) => Boolean(target && (target.protectedLogin || target.formHasSensitiveField || target.inputType === 'password' || SECRET.test(target.autocomplete ?? ''))) && 'high_risk' },
  { reason: 'a payment or an authorisation', tier: ({ safety = [] }) => safety.some(signal => signal === 'struct:payment_host' || signal === 'struct:oauth_flow') && 'high_risk' },
  { reason: 'an ordinary site', tier: () => 'standard_web' }
];

export class InputPolicyBaseline implements InputPolicy {
  readonly manifest: SafetyManifest = {
    id: 'policy.input.structural', version: '1.0.0', kind: 'policy', runtime: 'node', dataEgress: 'local-only',
    description: 'How careful input is: brisk on pages of this machine, human everywhere else, careful at sign-ins, payments and challenges'
  };

  planInput(signals: InputSignals): InputPlan {
    for (const { reason, tier } of RULES) {
      const found = tier(signals);
      if (found) return { tier: found, pace: PACE[found], reason };
    }
    return { tier: 'standard_web', pace: 'human', reason: 'an ordinary site' };
  }

  async invoke(signals: InputSignals): Promise<InputPlan> { return this.planInput(signals); }
}
